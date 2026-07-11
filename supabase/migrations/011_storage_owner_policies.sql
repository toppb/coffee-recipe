-- Reconcile coffee-bags storage RLS with production (idempotent).
--
-- The owner-scoped INSERT/UPDATE policies were originally introduced in
-- 007_storage_user_scope.sql, but that migration is not safely re-runnable (its
-- CREATE POLICY statements error if the policy already exists). They were
-- applied to the production project manually on 2026-07-10 and verified live via
--   select policyname, cmd, roles from pg_policies
--   where schemaname = 'storage' and tablename = 'objects';
-- This migration restates them idempotently so the repo can reproduce prod.
--
-- Context: image uploads currently run server-side with the service-role key
-- (api/upload-bag.js), which bypasses RLS, because the project's Storage service
-- stopped validating authenticated user JWTs after the JWT signing-key rotation
-- (REST/GoTrue still validate the same tokens). These policies remain the
-- intended access model and govern any future client-side writes.

drop policy if exists "Authenticated upload coffee bags" on storage.objects;
drop policy if exists "Authenticated update coffee bags" on storage.objects;
drop policy if exists "Owner upload coffee bags" on storage.objects;
drop policy if exists "Owner update coffee bags" on storage.objects;

-- Owner can upload to their own folder: {auth.uid()}/coffee-bag-<n>.webp
create policy "Owner upload coffee bags" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'coffee-bags'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

-- Owner can replace their own images (needed for upsert on re-upload).
create policy "Owner update coffee bags" on storage.objects
  for update to authenticated
  using (
    bucket_id = 'coffee-bags'
    and (storage.foldername(name))[1] = auth.uid()::text
  );
