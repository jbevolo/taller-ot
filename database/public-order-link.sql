-- Public read-only access to ONE work order for the client link (?id=<uuid>).
-- Apply manually after reviewing database/README.md ("Enlace público para clientes").
--
-- RLS on public.work_orders stays owner-only: anon gets NO table privileges and
-- NO policy. Instead it may call get_public_work_order(uuid), which returns a
-- fixed subset of a single row looked up by its exact UUID. It cannot list,
-- search, or enumerate orders, and it never returns user_id or telefono.
begin;

do $preflight$
begin
    if to_regclass('public.work_orders') is null then
        raise exception 'Existing public.work_orders table required; inspect the deployed schema first';
    end if;
    if to_regrole('anon') is null or to_regrole('authenticated') is null then
        raise exception 'Supabase anon and authenticated roles are required';
    end if;
    if not exists (
        select 1 from pg_catalog.pg_attribute
        where attrelid = 'public.work_orders'::regclass and attname = 'id'
          and atttypid = 'uuid'::regtype and not attisdropped
    ) then
        raise exception 'public.work_orders.id must be a UUID column';
    end if;
    -- The SECURITY DEFINER function runs as the role applying this file, so that
    -- role must be able to read past owner-scoped RLS (table owner or BYPASSRLS).
    if not exists (
        select 1 from pg_catalog.pg_roles where rolname = current_user and (rolsuper or rolbypassrls)
    ) and not exists (
        select 1 from pg_catalog.pg_class
        where oid = 'public.work_orders'::regclass
          and relowner = (select oid from pg_catalog.pg_roles where rolname = current_user)
          and not relforcerowsecurity
    ) then
        raise exception 'Apply as the table owner (e.g. postgres in the Supabase SQL editor)';
    end if;
end;
$preflight$;

create or replace function public.get_public_work_order(p_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $function$
    -- to_jsonb(row) keeps this working whether or not the verification columns
    -- from safe-order-operations.sql exist yet (missing keys become null).
    select pg_catalog.jsonb_build_object(
        'id', r -> 'id',
        'order_number', r -> 'order_number',
        'fecha', r -> 'fecha',
        'nombre', r -> 'nombre',
        'vehiculo', r -> 'vehiculo',
        'dominio', r -> 'dominio',
        'novedades', r -> 'novedades',
        'garantia', r -> 'garantia',
        'oblea', r -> 'oblea',
        'ph', r -> 'ph',
        'nv', r -> 'nv',
        'retencion', r -> 'retencion',
        'mangueras', r -> 'mangueras',
        'fotos', r -> 'fotos',
        'status', r -> 'status',
        'monto_cobrado', r -> 'monto_cobrado',
        'forma_pago', r -> 'forma_pago',
        'notas_extra', r -> 'notas_extra',
        'verification_checklist', r -> 'verification_checklist',
        'verification_files', r -> 'verification_files'
    )
    from (
        select pg_catalog.to_jsonb(w) as r
        from public.work_orders w
        where w.id = p_id
    ) found;
$function$;

comment on function public.get_public_work_order(uuid) is
    'Client share link: returns public fields of exactly one order by UUID. No user_id/telefono.';

revoke all on function public.get_public_work_order(uuid) from public, anon, authenticated;
grant execute on function public.get_public_work_order(uuid) to anon, authenticated;
notify pgrst, 'reload schema';
commit;
