-- Reviewed installation only. Kept outside the Supabase migration chain.
begin;
create schema mars_media;
revoke all on schema mars_media from public, anon, authenticated;
create role mars_media_snapshot nologin;
create role mars_media_worker nologin;
create role mars_media_publisher nologin;
create role mars_media_delivery nologin;

create sequence mars_media.epoch;
alter table public.mars_ad_creatives add column media_epoch bigint,
  add column media_capture boolean, add column media_suspension text;
alter table public.mars_pixel_allocations add column media_epoch bigint;
alter table public.mars_advertisers add column media_epoch bigint;

create function mars_media.bump_epoch() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  new.media_epoch := nextval('mars_media.epoch');
  return new;
end $$;

create function mars_media.capture_creative() returns trigger
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  if tg_op='INSERT' then
    new.media_epoch := null;
    new.media_suspension := null;
    new.media_capture := new.status='under_review' and new.image_url is not null;
  else
    new.media_epoch := old.media_epoch;
    new.media_suspension := old.media_suspension;
    new.media_capture := old.media_capture;
    if old.image_url is distinct from new.image_url then
      new.media_capture := new.status in ('under_review','active') and new.image_url is not null;
      new.media_suspension := null;
    end if;
    if new.status='suspended' and old.status is distinct from new.status then
      new.media_suspension := case
        when old.status='under_review' then 'rejected'
        when old.status='active' and exists (
          select 1 from mars_media.revisions r join mars_media.approvals a using (revision)
          where r.creative_id=old.id and r.creative_epoch=coalesce(old.media_epoch,0)
        ) then 'previously_approved_hidden'
        else 'ambiguous'
      end;
      new.media_capture := false;
    elsif old.status='suspended' and new.status='active' and old.media_suspension is null then
      new.media_suspension := 'ambiguous';
      new.media_capture := false;
    end if;
  end if;
  return new;
end $$;
create trigger media_capture_insert before insert on public.mars_ad_creatives
for each row execute function mars_media.capture_creative();
create trigger media_capture_edit before update on public.mars_ad_creatives
for each row
execute function mars_media.capture_creative();

create trigger media_creative_epoch before update on public.mars_ad_creatives
for each row when (old.image_url is distinct from new.image_url
  or old.allocation_id is distinct from new.allocation_id
  or (old.status is distinct from new.status
      and not (old.status = 'under_review' and new.status = 'active')))
execute function mars_media.bump_epoch();
create function mars_media.guard_epoch() returns trigger
language plpgsql set search_path=pg_catalog,pg_temp as $$
begin
  new.media_epoch := case when tg_op='UPDATE' then old.media_epoch end;
  return new;
end $$;
create trigger media_00_epoch_guard before insert or update on public.mars_pixel_allocations
for each row execute function mars_media.guard_epoch();
create trigger media_00_epoch_guard before insert or update on public.mars_advertisers
for each row execute function mars_media.guard_epoch();
create trigger media_allocation_epoch before update on public.mars_pixel_allocations
for each row when (old.allocation_status is distinct from new.allocation_status
  or old.advertiser_id is distinct from new.advertiser_id)
execute function mars_media.bump_epoch();
create trigger media_advertiser_epoch before update on public.mars_advertisers
for each row when (old.owner_builder_id is distinct from new.owner_builder_id
  or (old.status is distinct from new.status
      and not (old.status = 'under_review' and new.status = 'active')))
execute function mars_media.bump_epoch();

create table mars_media.revisions (
  revision bigint generated always as identity primary key,
  creative_id uuid not null,
  allocation_id uuid not null,
  advertiser_id uuid not null,
  creative_epoch bigint not null,
  allocation_epoch bigint not null,
  advertiser_epoch bigint not null,
  source_path text not null,
  source_sha text not null check (source_sha ~ '^[a-f0-9]{64}$'),
  source_bytes integer not null check (source_bytes between 1 and 5242880),
  width integer not null check (width between 1 and 256),
  height integer not null check (height between 1 and 256),
  unique (creative_id, creative_epoch, allocation_epoch, advertiser_epoch)
);
create table mars_media.approvals (
  revision bigint primary key references mars_media.revisions,
  moderator uuid not null,
  approved_at timestamptz not null default clock_timestamp()
);
create table mars_media.jobs (
  revision bigint primary key references mars_media.approvals,
  state text not null default 'queued'
    check (state in ('queued','leased','encoded','published','failed')),
  attempts integer not null default 0 check (attempts between 0 and 4),
  ready_at timestamptz not null default clock_timestamp(),
  lease_until timestamptz,
  claim uuid,
  failure text,
  output_sha text check (output_sha ~ '^[a-f0-9]{64}$')
);
create index media_jobs_ready on mars_media.jobs (ready_at, revision)
where state in ('queued','leased','encoded');
create table mars_media.revocations (
  revision bigint primary key references mars_media.revisions,
  revoked_at timestamptz not null default clock_timestamp()
);
alter table mars_media.revisions enable row level security;
alter table mars_media.approvals enable row level security;
alter table mars_media.jobs enable row level security;
alter table mars_media.revocations enable row level security;

-- The trusted origin is installation configuration owned by the database operator.
-- The source path must also match a real registered object and its allocation/owner.
create table mars_media.settings (
  singleton boolean primary key default true check (singleton),
  source_prefix text not null check (source_prefix ~ '^https://[a-zA-Z0-9.-]+/storage/v1/object/public/mars-pixel-creatives/$')
);
alter table mars_media.settings enable row level security;

create view mars_media.sources as
select c.id as creative_id, a.id as allocation_id, d.id as advertiser_id,
       d.owner_builder_id as owner_id,
       coalesce(c.media_epoch,0) as creative_epoch,
       coalesce(a.media_epoch,0) as allocation_epoch,
       coalesce(d.media_epoch,0) as advertiser_epoch,
       substr(c.image_url,length(s.source_prefix)+1) as source_path
from public.mars_ad_creatives c
join public.mars_pixel_allocations a on a.id=c.allocation_id
join public.mars_advertisers d on d.id=a.advertiser_id
cross join mars_media.settings s
join storage.objects o on o.bucket_id='mars-pixel-creatives'
  and c.image_url=s.source_prefix || o.name
  and o.owner_id=d.owner_builder_id::text
where a.allocation_status='owned' and c.status in ('under_review','active')
  and d.status in ('under_review','active')
  and coalesce(c.media_suspension,'') not in ('rejected','ambiguous')
  and o.name ~ ('^' || d.owner_builder_id || '/' || a.id || '/[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,200}$');

create function mars_media.source_for(target uuid, actor uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select to_jsonb(s) from mars_media.sources s
  where s.creative_id=target and s.owner_id=actor
$$;

create table mars_media.capture_failures (
  creative_id uuid not null, creative_epoch bigint not null,
  allocation_epoch bigint not null, advertiser_epoch bigint not null,
  attempts integer not null, retry_at timestamptz not null,
  primary key (creative_id,creative_epoch,allocation_epoch,advertiser_epoch)
);
alter table mars_media.capture_failures enable row level security;

create function mars_media.next_source() returns jsonb
language sql security definer set search_path=pg_catalog,pg_temp as $$
  select to_jsonb(s) from mars_media.sources s
  join public.mars_ad_creatives c on c.id=s.creative_id
  left join mars_media.revisions r using (creative_id,creative_epoch,allocation_epoch,advertiser_epoch)
  left join mars_media.capture_failures f using (creative_id,creative_epoch,allocation_epoch,advertiser_epoch)
  where c.media_capture and r.revision is null
    and (f.attempts is null or (f.attempts<4 and f.retry_at<=clock_timestamp()))
  order by c.created_at,c.id limit 1
$$;
create function mars_media.fail_capture(source jsonb) returns boolean
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  insert into mars_media.capture_failures as f
    (creative_id,creative_epoch,allocation_epoch,advertiser_epoch,attempts,retry_at)
  select creative_id,creative_epoch,allocation_epoch,advertiser_epoch,1,clock_timestamp()+interval '10 seconds'
  from mars_media.sources s where creative_id=(source->>'creative_id')::uuid and to_jsonb(s)=source
  on conflict (creative_id,creative_epoch,allocation_epoch,advertiser_epoch) do update
    set attempts=f.attempts+1,retry_at=clock_timestamp()+make_interval(secs=>power(2,f.attempts+1)*5)
    where f.attempts<4;
  return found;
end $$;

create function mars_media.register_snapshot(source jsonb, sha text, size integer, w integer, h integer)
returns text language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare result bigint;
begin
  -- Match the entire record after download so a concurrent edit cannot adopt these bytes.
  insert into mars_media.revisions
    (creative_id,allocation_id,advertiser_id,creative_epoch,allocation_epoch,advertiser_epoch,
     source_path,source_sha,source_bytes,width,height)
  select s.creative_id,s.allocation_id,s.advertiser_id,s.creative_epoch,s.allocation_epoch,s.advertiser_epoch,
         s.source_path,sha,size,w,h
  from mars_media.sources s where s.creative_id=(source->>'creative_id')::uuid and to_jsonb(s)=source
  on conflict (creative_id,creative_epoch,allocation_epoch,advertiser_epoch) do nothing
  returning revision into result;
  if result is null then
    select r.revision into result from mars_media.revisions r join mars_media.sources s
      on (r.creative_id,r.creative_epoch,r.allocation_epoch,r.advertiser_epoch)=
         (s.creative_id,s.creative_epoch,s.allocation_epoch,s.advertiser_epoch)
    where s.creative_id=(source->>'creative_id')::uuid and to_jsonb(s)=source and r.source_sha=sha;
  end if;
  return result::text;
end $$;

create view mars_media.current_revisions as
select r.*, c.status as creative_status, d.status as advertiser_status from mars_media.revisions r
join public.mars_ad_creatives c on c.id=r.creative_id and c.allocation_id=r.allocation_id
join public.mars_pixel_allocations a on a.id=r.allocation_id and a.advertiser_id=r.advertiser_id
join public.mars_advertisers d on d.id=r.advertiser_id
where c.status in ('under_review','active') and a.allocation_status='owned'
  and d.status in ('under_review','active')
  and (r.creative_epoch,r.allocation_epoch,r.advertiser_epoch)=
      (coalesce(c.media_epoch,0),coalesce(a.media_epoch,0),coalesce(d.media_epoch,0))
  and not exists (select 1 from mars_media.revocations x where x.revision=r.revision)
  and (c.status='under_review' or not exists (
    select 1 from public.mars_ad_creatives candidate
    where candidate.allocation_id=a.id and candidate.status='active'
      and candidate.id<>c.id and candidate.created_at>=c.created_at));
create view mars_media.eligible as
select * from mars_media.current_revisions where creative_status='active' and advertiser_status='active';

-- Approval is explicitly bound to reviewed bytes. The existing approval RPC and
-- admin edit workflow retain their legacy semantics.
create function public.get_mars_creative_media_review(p_creative_id uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog,pg_temp as $$
begin
  if auth.uid() is null or not public.is_admin() then
    raise exception 'ADMIN_ACCESS_REQUIRED' using errcode='42501';
  end if;
  return (select jsonb_build_object('revision',revision::text,'sourceSha256',source_sha,
    'sourceBytes',source_bytes,'width',width,'height',height,'creativeStatus',creative_status)
  from mars_media.current_revisions where creative_id=p_creative_id);
end $$;

create function mars_media.lock_revision(target bigint) returns void
language plpgsql set search_path=pg_catalog,pg_temp as $$
begin
  -- Lock the current creative, allocation, advertiser, then revision and job.
  perform 1 from public.mars_ad_creatives c join mars_media.revisions r on r.creative_id=c.id
    where r.revision=target for share of c nowait;
  perform 1 from public.mars_pixel_allocations a join mars_media.revisions r on r.allocation_id=a.id
    where r.revision=target for share of a nowait;
  perform 1 from public.mars_advertisers d join mars_media.revisions r on r.advertiser_id=d.id
    where r.revision=target for share of d nowait;
  perform 1 from mars_media.revisions where revision=target for update;
end $$;

create function public.approve_mars_creative_media(p_revision bigint, p_source_sha text)
returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if auth.uid() is null or not public.is_admin() then
    raise exception 'ADMIN_ACCESS_REQUIRED' using errcode='42501';
  end if;
  perform mars_media.lock_revision(p_revision);
  if not exists (select 1 from mars_media.current_revisions where revision=p_revision and source_sha=p_source_sha) then
    return false;
  end if;
  insert into mars_media.approvals (revision,moderator) values (p_revision,auth.uid()) on conflict do nothing;
  insert into mars_media.jobs (revision) values (p_revision) on conflict do nothing;
  return true;
end $$;

create function public.revoke_mars_creative_media(p_revision bigint)
returns void language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if auth.uid() is null or not public.is_admin() then
    raise exception 'ADMIN_ACCESS_REQUIRED' using errcode='42501';
  end if;
  -- Serialize explicit revocation with publication. The revocation record also
  -- covers revisions for which no job has been created yet.
  perform 1 from mars_media.revisions where revision=p_revision for update;
  insert into mars_media.revocations (revision) values (p_revision) on conflict do nothing;
end $$;

create function mars_media.claim_job() returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare job mars_media.jobs;
begin
  with expired as (
    select revision from mars_media.jobs where state in ('leased','encoded')
      and lease_until<=clock_timestamp() order by lease_until limit 32 for update skip locked
  )
  update mars_media.jobs j
  set state=case when attempts=4 then 'failed' else 'queued' end,
      ready_at=clock_timestamp()+make_interval(secs=>power(2,attempts)*5),
      failure='LEASE_EXPIRED', claim=null, lease_until=null, output_sha=null
  from expired where j.revision=expired.revision;

  with next_job as (
    select j.revision from mars_media.jobs j join mars_media.eligible e using (revision)
    where j.state='queued' and j.ready_at<=clock_timestamp()
    order by j.ready_at,j.revision limit 1 for update of j skip locked
  )
  update mars_media.jobs j set state='leased', attempts=attempts+1, claim=gen_random_uuid(),
    lease_until=clock_timestamp()+interval '90 seconds'
  from next_job where j.revision=next_job.revision returning j.* into job;
  return (select jsonb_build_object('revision',r.revision::text,'source_sha',r.source_sha,
    'source_bytes',r.source_bytes,'width',r.width,'height',r.height,'claim',job.claim)
    from mars_media.revisions r where r.revision=job.revision);
end $$;

create function mars_media.finish_job(target bigint, token uuid, sha text) returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  update mars_media.jobs j set
    state=case when sha is not null then 'encoded' when attempts=4 then 'failed' else 'queued' end,
    output_sha=sha, failure=case when sha is null then 'ENCODE_FAILED' end,
    claim=case when sha is not null then claim end,
    lease_until=case when sha is not null then lease_until end,
    ready_at=clock_timestamp()+make_interval(secs=>power(2,attempts)*5)
  where revision=target and claim=token and state='leased' and lease_until>clock_timestamp()
    and exists (select 1 from mars_media.eligible where revision=target);
  return found;
end $$;

create function mars_media.publication_candidate() returns jsonb
language sql security definer set search_path = pg_catalog, pg_temp as $$
  select jsonb_build_object('revision',e.revision::text,'source_sha',e.source_sha,
    'source_bytes',e.source_bytes,'width',e.width,'height',e.height,
    'claim',j.claim,'output_sha',j.output_sha)
  from mars_media.jobs j join mars_media.eligible e using (revision)
  where j.state='encoded' and j.lease_until>clock_timestamp()
  order by j.lease_until,j.revision limit 1
$$;

create function mars_media.publish_job(target bigint, token uuid, sha text) returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform mars_media.lock_revision(target);
  update mars_media.jobs set state='published',claim=null,lease_until=null
  where revision=target and state='encoded' and claim=token and output_sha=sha
    and lease_until>clock_timestamp() and exists (select 1 from mars_media.eligible where revision=target);
  return found;
end $$;

create function mars_media.delivery_records(ids uuid[], target bigint default null)
returns jsonb language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object('revision',e.revision::text,
    'allocationId',e.allocation_id,'creativeId',e.creative_id,'sourceSha256',e.source_sha,
    'outputSha256',j.output_sha,'width',e.width,'height',e.height)), '[]'::jsonb)
  from mars_media.eligible e join mars_media.jobs j using (revision)
  where j.state='published' and
    ((target is not null and e.revision=target) or
     (target is null and cardinality(ids)<=100 and e.allocation_id=any(ids)))
$$;

revoke all on all functions in schema mars_media from public,anon,authenticated,service_role;
revoke all on all tables in schema mars_media from public,anon,authenticated,service_role;
revoke all on function public.get_mars_creative_media_review(uuid), public.approve_mars_creative_media(bigint,text),
  public.revoke_mars_creative_media(bigint) from public,anon,authenticated,service_role;
grant execute on function public.get_mars_creative_media_review(uuid), public.approve_mars_creative_media(bigint,text),
  public.revoke_mars_creative_media(bigint) to authenticated;
grant usage on schema mars_media to mars_media_snapshot,mars_media_worker,mars_media_publisher,mars_media_delivery;
grant execute on function mars_media.source_for(uuid,uuid), mars_media.next_source(),
  mars_media.fail_capture(jsonb),
  mars_media.register_snapshot(jsonb,text,integer,integer,integer) to mars_media_snapshot;
grant execute on function mars_media.claim_job(),mars_media.finish_job(bigint,uuid,text) to mars_media_worker;
grant execute on function mars_media.publication_candidate(),mars_media.publish_job(bigint,uuid,text) to mars_media_publisher;
grant execute on function mars_media.delivery_records(uuid[],bigint) to mars_media_delivery;
commit;
