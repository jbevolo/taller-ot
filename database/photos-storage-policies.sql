-- Closes public listing of the `photos` bucket. Apply manually (see database/README.md).
--
-- Before: anyone with the publishable key could LIST every file, and any signed-in
-- account could upload into any folder. After: each account lists and uploads
-- only inside its own folder ({user_id}/...).
--
-- The bucket stays public, so photo URLs already saved in orders keep opening in the
-- app and in the client link: serving /object/public/ does not check these policies.
-- No file and no order is modified. As before, no policy allows deleting or replacing files.
begin;

drop policy if exists "Permitir ver fotos" on storage.objects;
drop policy if exists "Permitir subida de fotos" on storage.objects;

drop policy if exists photos_select_own on storage.objects;
create policy photos_select_own on storage.objects
    for select to authenticated
    using (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists photos_insert_own on storage.objects;
create policy photos_insert_own on storage.objects
    for insert to authenticated
    with check (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text);

commit;
