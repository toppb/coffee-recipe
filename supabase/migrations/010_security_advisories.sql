-- Address Supabase security advisories.

-- 1. public_bucket_allows_listing: the broad SELECT policy lets clients list
-- every file in the public coffee-bags bucket. Public object URLs
-- (getPublicUrl) don't need this policy, and the app never calls .list(),
-- so drop it to stop enumeration.
drop policy if exists "Public read coffee bags" on storage.objects;

-- 2/3. increment_bg_usage is SECURITY DEFINER and only ever called by the
-- service-role proxy (api/remove-bg.js). Supabase grants EXECUTE to anon and
-- authenticated by default, separately from PUBLIC, so revoke explicitly.
-- Service role bypasses these grants.
revoke execute on function public.increment_bg_usage(uuid, text, text) from anon, authenticated;
