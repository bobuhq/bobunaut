-- Review existing storage.objects policies before applying. PostgreSQL combines
-- permissive policies with OR. These restrictive guards constrain broad policies
-- already on the project for the three new buckets.
begin;
-- Create the buckets via the Storage management API before installing policies.
do $$
begin
  if (select count(*) from storage.buckets
    where not public and ((id='mars-creative-snapshots' and file_size_limit=5242880)
      or (id in ('mars-creative-candidates','mars-creative-variants') and file_size_limit=524288))) <> 3 then
    raise exception 'MARS_MEDIA_PRIVATE_BUCKETS_REQUIRED';
  end if;
end $$;

create policy trusted_media_private_read_guard on storage.objects as restrictive for select to public
using (
  bucket_id not in ('mars-creative-snapshots','mars-creative-candidates','mars-creative-variants')
  or case auth.jwt()->'app_metadata'->>'mars_media_role'
    when 'snapshot' then bucket_id='mars-creative-snapshots'
    when 'review' then bucket_id='mars-creative-snapshots'
    when 'worker' then bucket_id in ('mars-creative-snapshots','mars-creative-candidates')
    when 'publisher' then bucket_id in ('mars-creative-snapshots','mars-creative-candidates','mars-creative-variants')
    when 'delivery' then bucket_id='mars-creative-variants'
    else false end
);
create policy trusted_media_private_read on storage.objects for select to authenticated
using (
  (bucket_id in ('mars-creative-snapshots','mars-creative-candidates','mars-creative-variants')
   and auth.jwt()->'app_metadata'->>'mars_media_role' in ('snapshot','review','worker','publisher','delivery'))
  or (bucket_id='mars-pixel-creatives' and auth.jwt()->'app_metadata'->>'mars_media_role'='snapshot')
);
create policy trusted_media_insert_guard on storage.objects as restrictive for insert to public
with check (
  bucket_id not in ('mars-creative-snapshots','mars-creative-candidates','mars-creative-variants')
  or case auth.jwt()->'app_metadata'->>'mars_media_role'
    when 'snapshot' then bucket_id='mars-creative-snapshots' and name ~ '^sources/[a-f0-9]{64}$'
    when 'worker' then bucket_id='mars-creative-candidates' and name ~ '^variants/[1-9][0-9]*/[a-f0-9-]{36}/[a-f0-9]{64}[.]webp$'
    when 'publisher' then bucket_id='mars-creative-variants' and name ~ '^published/[1-9][0-9]*/[a-f0-9]{64}[.]webp$'
    else false end
);
create policy trusted_media_create on storage.objects for insert to authenticated
with check (
  bucket_id in ('mars-creative-snapshots','mars-creative-candidates','mars-creative-variants')
  and auth.jwt()->'app_metadata'->>'mars_media_role' in ('snapshot','worker','publisher')
);
create policy trusted_media_no_update on storage.objects as restrictive for update to public
using (bucket_id not in ('mars-creative-snapshots','mars-creative-candidates','mars-creative-variants'))
with check (bucket_id not in ('mars-creative-snapshots','mars-creative-candidates','mars-creative-variants'));
create policy trusted_media_no_delete on storage.objects as restrictive for delete to public
using (bucket_id not in ('mars-creative-snapshots','mars-creative-candidates','mars-creative-variants'));
commit;
