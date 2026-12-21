import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const USER_A = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
const USER_B = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
const PORT = "55440";
const migration = readFileSync(
    new URL("../database/order-number-sequence.sql", import.meta.url),
    "utf8",
);
const asOwner = (sql, owner = USER_A) =>
    `set role authenticated; set request.jwt.claim.sub = '${owner}'; ${sql}`;
const insertOrder = (owner = USER_A, orderNumber = null) =>
    `insert into public.work_orders (user_id, order_number, nombre)
     values ('${owner}', ${orderNumber ?? "null"}, 'Cliente') returning order_number;`;

test("database assigns unique per-owner order numbers", { timeout: 60000 }, async (t) => {
    for (const binary of ["initdb", "pg_ctl", "psql"]) {
        try {
            execFileSync(binary, ["--version"], { stdio: "pipe" });
        } catch {
            t.skip(`${binary} unavailable; real PostgreSQL verification is blocked`);
            return;
        }
    }

    const directory = mkdtempSync(join(tmpdir(), "taller-ot-order-number-"));
    const dataDirectory = join(directory, "data");
    const env = Object.fromEntries(
        Object.entries(process.env).filter(
            ([key]) => !key.startsWith("PG") && key !== "DATABASE_URL",
        ),
    );
    Object.assign(env, { PGPASSFILE: "/dev/null", PGCONNECT_TIMEOUT: "5" });
    const args = ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1",
        "-h", directory, "-p", PORT, "-U", "postgres", "-d", "postgres"];
    const sql = (input) =>
        execFileSync("psql", args, {
            input, encoding: "utf8", env, stdio: ["pipe", "pipe", "pipe"],
        }).trim();
    const asyncSQL = (input, ready) => {
        const child = spawn("psql", args, { env, stdio: ["pipe", "pipe", "pipe"] });
        let output = "";
        let errors = "";
        let announced = false;
        child.stdout.on("data", (chunk) => {
            output += chunk;
            if (!announced && output.includes("LOCK_HELD")) {
                announced = true;
                ready?.();
            }
        });
        child.stderr.on("data", (chunk) => { errors += chunk; });
        child.stdin.end(input);
        return new Promise((resolve, reject) => {
            child.on("error", reject);
            child.on("exit", (code) =>
                code === 0 ? resolve(output.trim()) : reject(new Error(errors)));
        });
    };
    let started = false;

    try {
        execFileSync("initdb", ["-D", dataDirectory, "-U", "postgres", "-A", "trust",
            "--no-locale", "-E", "UTF8"], { stdio: "pipe", env });
        execFileSync("pg_ctl", ["-D", dataDirectory, "-l", join(directory, "postgres.log"),
            "-o", `-F -k '${directory}' -p ${PORT} -c listen_addresses='' -c unix_socket_permissions=0700`,
            "-w", "start"], { stdio: "pipe", env });
        started = true;

        await t.test("migration refuses to run without the table", () => {
            assert.throws(() => sql(migration), /Existing public.work_orders/);
        });

        sql(`
            create role authenticated nologin;
            create schema auth;
            create function auth.uid() returns uuid language sql stable as
            $$select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid$$;
            grant usage on schema auth to authenticated;
            create table public.work_orders (
                id uuid primary key default gen_random_uuid(),
                user_id uuid not null,
                order_number integer not null check (order_number > 0),
                nombre text not null
            );
            alter table public.work_orders enable row level security;
            create policy owner_access on public.work_orders to authenticated
                using (user_id = auth.uid()) with check (user_id = auth.uid());
            grant select, insert, update, delete on public.work_orders to authenticated;
            insert into public.work_orders (user_id, order_number, nombre) values
                ('${USER_A}', 5, 'a'), ('${USER_A}', 5, 'b');
        `);

        await t.test("migration refuses existing duplicates and names them", () => {
            assert.throws(() => sql(migration), /Repeated order numbers.*#5 \(x2\)/);
            assert.equal(sql(`select count(*) from pg_trigger
                where tgname = 'work_orders_assign_order_number';`), "0");
        });

        sql(`update public.work_orders set order_number = 6 where nombre = 'b';`);

        await t.test("migration is idempotent", () => {
            sql(migration);
            sql(migration);
            assert.equal(sql(`select count(*) from pg_constraint
                where conname = 'work_orders_user_order_number_key';`), "1");
        });

        await t.test("omitted number continues the owner's sequence; owners are independent", () => {
            assert.equal(sql(asOwner(insertOrder())), "7");
            assert.equal(sql(asOwner(insertOrder())), "8");
            assert.equal(sql(asOwner(insertOrder(USER_B), USER_B)), "1");
            assert.equal(sql(asOwner(insertOrder())), "9");
        });

        await t.test("explicit numbers are kept and a repeated one is rejected", () => {
            assert.equal(sql(asOwner(insertOrder(USER_A, 50))), "50");
            assert.equal(sql(asOwner(insertOrder())), "51");
            assert.throws(() => sql(asOwner(insertOrder(USER_A, 50))),
                /work_orders_user_order_number_key/);
        });

        await t.test("deferred constraint lets a transaction swap numbers", () => {
            sql(asOwner(`begin;
                update public.work_orders set order_number = 999 where order_number = 7;
                update public.work_orders set order_number = 7 where order_number = 8;
                update public.work_orders set order_number = 8 where order_number = 999;
                commit;`));
        });

        await t.test("two concurrent saves of one owner get different numbers", async () => {
            let announce;
            const locked = new Promise((resolve) => { announce = resolve; });
            const first = asyncSQL(
                `begin; ${asOwner(insertOrder())}
                \\echo LOCK_HELD
                select pg_sleep(0.3); commit;`,
                announce,
            );
            await Promise.race([
                locked,
                first.then(() => { throw new Error("Lock marker missing"); }),
            ]);
            const second = asyncSQL(asOwner(insertOrder()));
            const [firstOut, secondOut] = await Promise.all([first, second]);
            const numbers = [firstOut.split("\n")[0], secondOut].map(Number).sort();
            assert.deepEqual(numbers, [52, 53]);
            assert.equal(sql(`select count(*) from public.work_orders
                where user_id = '${USER_A}'
                group by order_number having count(*) > 1;`), "");
        });
    } finally {
        if (started) {
            execFileSync("pg_ctl", ["-D", dataDirectory, "-m", "immediate", "-w", "stop"],
                { stdio: "pipe", env });
        }
        rmSync(directory, { recursive: true, force: true });
    }
});
