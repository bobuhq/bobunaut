-- Isolated integration fixtures for the effective production RPC definitions.
create role anon nologin;
create role authenticated nologin;
create role service_role nologin;
create schema auth;
create schema storage;
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid
$$;
create function public.is_admin() returns boolean language sql stable as $$
  select auth.uid()='00000000-0000-0000-0000-000000000099'::uuid
$$;
create table storage.objects (bucket_id text, name text, owner_id text, primary key (bucket_id,name));
create table public.mars_advertisers (
  id uuid primary key, owner_builder_id uuid, status text, display_name text, updated_at timestamptz default now()
);
create table public.mars_pixel_allocations (
  id uuid primary key, advertiser_id uuid references public.mars_advertisers, allocation_status text,
  x_start integer default 0, y_start integer default 0, width integer default 10, height integer default 10,
  color_key text, released_at timestamptz
);
create table public.mars_ad_creatives (
  id uuid primary key default gen_random_uuid(), allocation_id uuid references public.mars_pixel_allocations,
  title text, image_url text, destination_url text, description text, links jsonb, cta_label text, status text,
  created_at timestamptz default now(), updated_at timestamptz default now()
);
create table public.mars_pixel_allocation_events (
  allocation_id uuid, event_type text, actor_user_id uuid, event_data jsonb
);
create table public.admin_audit_logs (
  actor_user_id uuid, action text, target_type text, target_id text, severity text, metadata jsonb
);
create function public.get_mars_pixel_content_tier_v1(integer) returns table (
  tier_key text, territory_name_max_chars integer, description_max_chars integer, image_allowed boolean,
  cta_allowed boolean, max_links integer, socials_allowed boolean
) language sql as $$ select 'fixture',100,500,true,true,10,true $$;
insert into public.mars_advertisers (id,owner_builder_id,status,display_name)
values ('00000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000001','under_review','Fixture');
insert into public.mars_pixel_allocations (id,advertiser_id,allocation_status)
values ('00000000-0000-0000-0000-000000000003','00000000-0000-0000-0000-000000000002','owned');

create function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims',true),'')::jsonb,'{}')
$$;
create table storage.buckets (id text primary key, name text, public boolean, file_size_limit integer);
alter table storage.objects enable row level security;
grant usage on schema storage,auth to authenticated,anon;
grant select,insert,update,delete on storage.objects to authenticated;
grant select on storage.objects to anon;
-- Deliberately broad pre-existing permissive policies exercise the guards.
create policy fixture_existing_select on storage.objects for select using (true);
create policy fixture_existing_insert on storage.objects for insert with check (true);
create policy fixture_existing_update on storage.objects for update using (true);
create policy fixture_existing_delete on storage.objects for delete using (true);
