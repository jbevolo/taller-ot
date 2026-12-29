# Deploy transactional backup restore

`safe-order-operations.sql` must be reviewed and applied manually by an authorized database operator before the updated restore UI is used. This repository change does **not** mean the migration is deployed.

## Deployment checklist

1. Back up the database and test recovery outside production.
2. Inspect `public.work_orders`, its constraints, triggers, grants, foreign keys, and all RLS policies.
3. Run `node --test tests/*.test.mjs` locally. The database test creates an isolated PostgreSQL cluster and never reads Supabase credentials.
4. Apply `safe-order-operations.sql` to a staging copy, test with two authenticated owners, then apply it during a production maintenance window.
5. Deploy `index.html` only after the RPC is available. If the RPC is absent, restore fails closed and leaves current rows untouched.

The migration is transactional and idempotent. It refuses to install unless the expected writable columns, UUID identity columns, ID uniqueness, authenticated table privileges, enabled RLS, and applicable authenticated policies exist. It creates only `restore_work_orders(jsonb, uuid)`, uses `SECURITY INVOKER`, grants execution only to `authenticated`, and does not create tables, alter policies, or grant table privileges.

## Restore contract

- The browser accepts the current snake_case export and the documented legacy `orderNumber` / `createdAt` aliases.
- Current valid UUIDs are preserved. The bundled legacy sample's placeholder ID is replaced with a UUID because it never represented a valid share identity.
- Unknown fields, foreign owners, duplicate or invalid current UUIDs, invalid dates, invalid photo arrays/URLs, malformed rows, empty backups, more than 10,000 rows, and payloads over 20 MiB are rejected before mutation.
- The RPC validates every normalized row, upserts supplied IDs, and deletes only omitted rows owned by `auth.uid()` in one PostgreSQL transaction. Validation, casts, RLS, constraints, triggers, insertion, deletion, or invocation failures roll back every database write.
- Database rollback cannot undo external effects from custom triggers or webhooks. Review those before deployment. Backups contain photo URLs, not Storage objects.

## Rollback boundary

To disable the capability, an authorized operator can drop exactly:

```sql
drop function if exists public.restore_work_orders(jsonb, uuid);
```

The frontend will then report that safe restore is unavailable. Do not restore the previous browser-side DELETE-then-INSERT implementation.

# Deploy server-side order numbers

`order-number-sequence.sql` moves `order_number` assignment from the browser (max + 1 computed on each device) to PostgreSQL, so two devices saving at the same time can no longer produce the same number.

- A `BEFORE INSERT` trigger fills `order_number` with the owner's maximum + 1 when the insert leaves it empty. A per-owner transaction advisory lock makes concurrent inserts of the same account wait for each other.
- Numbering stays per owner (`user_id`). Explicit numbers, such as those sent by `restore_work_orders`, are kept as given.
- A `DEFERRABLE INITIALLY DEFERRED` unique constraint on `(user_id, order_number)` is the final guarantee; being deferred, a restore can renumber rows inside one transaction.

## Deployment checklist

1. Back up the database. Look for existing duplicates; the migration refuses to install while any exist and lists them:
   ```sql
   select user_id, order_number, count(*) from public.work_orders
   group by 1, 2 having count(*) > 1;
   ```
   Renumber each duplicate (for example, to the owner's maximum + 1) before continuing.
2. Run `node --test tests/*.test.mjs`. `tests/order-number.test.mjs` starts an isolated PostgreSQL cluster and proves concurrent inserts get distinct numbers.
3. Apply `order-number-sequence.sql` (it is transactional and idempotent).
4. Deploy `index.html` **after** the migration. The new page no longer sends `order_number`; without the trigger the insert fails on the `NOT NULL` column and nothing is saved.

## Rollback boundary

```sql
drop trigger if exists work_orders_assign_order_number on public.work_orders;
drop function if exists public.assign_work_order_number();
alter table public.work_orders drop constraint if exists work_orders_user_order_number_key;
```

Roll back `index.html` together with the trigger: the page relies on the database to assign the number.

---

---

# Cómo aplicar las migraciones en Supabase (paso a paso)

Hay dos archivos y se aplican **en este orden**, una sola vez cada uno (los dos son idempotentes: volver a correrlos no rompe nada):

1. `safe-order-operations.sql`: agrega las columnas `verification_checklist` / `verification_files` y los RPC `restore_work_orders` y `change_order_photos`. Sin esto, la planilla de verificación, las fotos y la restauración de backups fallan.
2. `public-order-link.sql`: crea el RPC `get_public_work_order` para que funcione el enlace del cliente (`?id=<uuid>`).

Pasos:

1. Entrá a [supabase.com/dashboard](https://supabase.com/dashboard) y abrí el proyecto del taller.
2. **Backup primero**: *Database → Backups* (o exportá desde la app con el botón "Backup").
3. Abrí *SQL Editor → New query*. El editor corre como el rol `postgres`, que es el dueño de la tabla: es lo que necesitan las migraciones.
4. Pegá el contenido completo de `safe-order-operations.sql` y tocá **Run**. Debe terminar con "Success. No rows returned". Si aparece un error que empieza con `Missing...`, `An applicable authenticated RLS policy...`, etc., **no se aplicó nada** (todo corre en una transacción): leé el mensaje, corregí el esquema o las políticas y volvé a correrlo.
5. En una query nueva, pegá `public-order-link.sql` y tocá **Run**.
6. Verificá en una query nueva:

   ```sql
   select proname, prosecdef
   from pg_proc
   where proname in ('restore_work_orders', 'change_order_photos', 'get_public_work_order');
   ```

   Deben aparecer las tres funciones (`prosecdef` = `true` solo en `get_public_work_order`).
7. Publicá el `index.html` nuevo y abrí un enlace `index.html?id=<uuid>` en una ventana privada (sin sesión). Debe mostrar la orden. Si el navegador muestra la versión vieja, recargá: el Service Worker cambió de versión (`taller-ot-v6`).

Si preferís la CLI: `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/safe-order-operations.sql` y luego lo mismo con `public-order-link.sql`, usando la cadena de conexión del rol `postgres` (*Project Settings → Database*).

## Enlace público para clientes (`public-order-link.sql`)

Por qué un RPC y no una política RLS para `anon`: una política `SELECT ... to anon using (true)` dejaría que cualquiera con la clave anon (que está en el `index.html`) liste **todas** las órdenes de todos los usuarios. El RPC, en cambio:

- Es `SECURITY DEFINER` con `search_path = ''`, así que lee la fila aunque RLS siga siendo solo-dueño, pero **solo** la fila con el UUID exacto que se le pasa. No acepta filtros, no lista, no busca.
- Devuelve un conjunto fijo de campos para mostrar al cliente. **No** devuelve `user_id`, `telefono` ni `created_at`.
- `anon` no recibe ningún privilegio sobre la tabla; solo `EXECUTE` sobre esta función (también `authenticated`, para que el enlace funcione si quien lo abre tiene sesión en otra cuenta).
- La seguridad depende de que el UUID sea imposible de adivinar (UUID v4, 122 bits aleatorios). Quien tenga el enlace ve la orden; si un enlace se filtra, la única forma de revocarlo hoy es borrar la orden.
- El frontend valida que `?id=` tenga formato UUID antes de llamar al RPC.

Rollback (deja el enlace público sin funcionar, no toca datos):

```sql
drop function if exists public.get_public_work_order(uuid);
```

## Permisos de las fotos (`photos-storage-policies.sql`)

Quita las dos politicas abiertas del bucket `photos` y deja que cada cuenta liste y suba solo en su carpeta. Como antes, ninguna politica permite borrar archivos desde la app. No modifica archivos ni ordenes. Los enlaces de fotos ya guardados siguen abriendo porque el bucket continua siendo publico.

Se aplica igual que las otras migraciones y es idempotente. Rollback, que **vuelve a exponer la lista de fotos**:

```sql
drop policy if exists photos_select_own on storage.objects;
drop policy if exists photos_insert_own on storage.objects;
create policy "Permitir ver fotos" on storage.objects for select using (bucket_id = 'photos');
create policy "Permitir subida de fotos" on storage.objects for insert
    with check (bucket_id = 'photos' and auth.role() = 'authenticated');
```
