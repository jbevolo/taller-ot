import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const A = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
const migration = readFileSync(new URL('../database/photos-storage-policies.sql', import.meta.url), 'utf8');

test('photos bucket is limited to each account folder', { timeout: 60000 }, t => {
    for (const binary of ['initdb', 'pg_ctl', 'psql']) {
        try { execFileSync(binary, ['--version'], { stdio: 'pipe' }); } catch {
            t.skip(`${binary} unavailable; real PostgreSQL verification is blocked`);
            return;
        }
    }
    const directory = mkdtempSync(join(tmpdir(), 'taller-ot-storage-'));
    const data = join(directory, 'data');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PG')));
    const sql = input => execFileSync('psql', ['-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1',
        '-h', directory, '-p', '55441', '-U', 'postgres', '-d', 'postgres'],
    { input, encoding: 'utf8', env, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
    const as = (role, id, query) => sql(`set role ${role}; set request.jwt.claim.sub = '${id}'; ${query}`);
    const count = 'select count(*) from storage.objects;';
    const upload = (path, bucket = 'photos') =>
        `insert into storage.objects (bucket_id, name) values ('${bucket}', '${path}');`;
    let started = false;
    try {
        execFileSync('initdb', ['-D', data, '-U', 'postgres', '-A', 'trust', '--no-locale', '-E', 'UTF8'], { stdio: 'pipe', env });
        execFileSync('pg_ctl', ['-D', data, '-l', join(directory, 'log'), '-o',
            `-F -k '${directory}' -p 55441 -c listen_addresses=''`, '-w', 'start'], { stdio: 'pipe', env });
        started = true;
        // Mirrors the policies found in production on 2026-12-29.
        sql(`create role anon; create role authenticated; create schema auth; create schema storage;
            create function auth.uid() returns uuid language sql stable as
                $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
            create function auth.role() returns text language sql stable as $$ select current_user::text $$;
            create function storage.foldername(name text) returns text[] language sql immutable as
                $$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
            create table storage.objects (bucket_id text, name text);
            alter table storage.objects enable row level security;
            grant usage on schema auth, storage to anon, authenticated;
            grant select, insert, update, delete on storage.objects to anon, authenticated;
            create policy "Permitir ver fotos" on storage.objects for select using (bucket_id = 'photos');
            create policy "Permitir subida de fotos" on storage.objects for insert
                with check (bucket_id = 'photos' and auth.role() = 'authenticated');
            insert into storage.objects values ('photos', '${A}/1.jpg'), ('photos', '${A}/verification/2.pdf'), ('photos', '${B}/3.jpg');`);
        assert.equal(as('anon', '', count), '3', 'reproduces the public listing');
        sql(migration);
        sql(migration);
        assert.equal(as('anon', '', count), '0');
        assert.equal(as('authenticated', A, count), '2');
        assert.equal(as('authenticated', B, count), '1');
        assert.throws(() => as('anon', '', upload(`${A}/x.jpg`)), /row-level security/);
        assert.throws(() => as('authenticated', B, upload(`${A}/x.jpg`)), /row-level security/);
        assert.throws(() => as('authenticated', A, upload('x.jpg')), /row-level security/);
        assert.throws(() => as('authenticated', A, upload(`${A}/x.jpg`, 'other')), /row-level security/);
        as('authenticated', A, upload(`${A}/verification/x.pdf`));
        as('authenticated', B, `delete from storage.objects where name like '${A}/%';`);
        assert.equal(as('authenticated', A, count), '3', 'another account cannot delete');
    } finally {
        if (started) execFileSync('pg_ctl', ['-D', data, '-m', 'immediate', '-w', 'stop'], { stdio: 'pipe', env });
        rmSync(directory, { recursive: true, force: true });
    }
});
