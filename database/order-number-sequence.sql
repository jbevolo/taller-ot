-- Apply manually only after completing the checks in database/README.md.
-- Moves order_number assignment from the browser to the database so two
-- devices saving at the same time can no longer get the same number.
--
-- What it does:
--   * Adds a BEFORE INSERT trigger that fills order_number with the owner's
--     current maximum + 1 when the insert leaves it empty. A per-owner
--     transaction advisory lock serialises concurrent inserts of one owner.
--   * Adds a DEFERRABLE INITIALLY DEFERRED unique constraint on
--     (user_id, order_number) as the final guarantee. Deferred so the restore
--     RPC can renumber rows inside one transaction.
--
-- Numbering stays per owner (each workshop account keeps its own 1, 2, 3...).
-- Explicit order_number values (restore, imports) are kept as given.
-- It creates no tables, changes no RLS policies, and grants no table access.
begin;

do $preflight$
declare
    duplicates text;
begin
    if to_regclass('public.work_orders') is null then
        raise exception 'Existing public.work_orders table required; inspect the deployed schema first';
    end if;
    if (select pg_catalog.count(*) from pg_catalog.pg_attribute
        where attrelid = 'public.work_orders'::regclass and attnum > 0 and not attisdropped
          and ((attname = 'user_id' and atttypid = 'uuid'::regtype)
            or (attname = 'order_number' and atttypid in ('integer'::regtype, 'bigint'::regtype)
                and attgenerated = '' and attidentity = ''))) <> 2 then
        raise exception 'work_orders needs user_id uuid and a plain integer or bigint order_number';
    end if;

    select pg_catalog.string_agg(
        pg_catalog.format('user %s: #%s (x%s)', d.user_id, d.order_number, d.total), '; '
        order by d.user_id, d.order_number)
    into duplicates
    from (
        select user_id, order_number, pg_catalog.count(*) as total
        from public.work_orders
        group by user_id, order_number
        having pg_catalog.count(*) > 1
    ) d;
    if duplicates is not null then
        raise exception 'Repeated order numbers must be renumbered before applying: %', duplicates;
    end if;
end
$preflight$;

create or replace function public.assign_work_order_number()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $function$
begin
    if new.order_number is not null then
        return new;
    end if;
    if new.user_id is null then
        raise exception 'user_id is required to assign an order number'
            using errcode = 'not_null_violation';
    end if;

    -- One lock per owner, released at commit: concurrent saves of the same
    -- owner wait for each other and then see the committed maximum.
    perform pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('public.work_orders.order_number:' || new.user_id::text, 0));

    select coalesce(pg_catalog.max(w.order_number), 0) + 1
    into new.order_number
    from public.work_orders w
    where w.user_id = new.user_id;

    return new;
end
$function$;

revoke all on function public.assign_work_order_number() from public;

drop trigger if exists work_orders_assign_order_number on public.work_orders;
create trigger work_orders_assign_order_number
    before insert on public.work_orders
    for each row execute function public.assign_work_order_number();

do $constraint$
begin
    if not exists (
        select 1 from pg_catalog.pg_constraint
        where conrelid = 'public.work_orders'::regclass
          and conname = 'work_orders_user_order_number_key'
    ) then
        alter table public.work_orders
            add constraint work_orders_user_order_number_key
            unique (user_id, order_number) deferrable initially deferred;
    end if;
end
$constraint$;

commit;
