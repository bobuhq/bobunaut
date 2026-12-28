-- Run only in a new disposable local PostgreSQL cluster using psql -X.
\set ON_ERROR_STOP on
create role anon;
create role authenticated;
create role service_role bypassrls;
create role public_probe;
alter default privileges grant execute on functions to anon, authenticated, service_role;
alter default privileges grant all on schemas to anon, authenticated, service_role;
create schema auth;
create function auth.uid() returns uuid language sql stable as
$$select nullif(current_setting('test.uid',true),'')::uuid$$;
create table public.builder_profiles (
  builder_id uuid primary key, display_name text, username text, gp int, xp int,
  reputation int, referral int, wallet text, genesis boolean, ares text, email text
);
insert into public.builder_profiles values
 ('00000000-0000-0000-0000-000000000001','Legacy Compound Name','handle',11,22,33,44,'wallet',true,'owner','a@example.test'),
 ('00000000-0000-0000-0000-000000000002','Other','other',1,2,3,4,'w',false,'b','b@example.test');
alter table public.builder_profiles enable row level security;
create policy own_read on public.builder_profiles for select to authenticated using (builder_id = auth.uid());
create temp table before_update as select * from public.builder_profiles;
\ir ../../supabase/migrations/20261228214500_bobu_profile_r1.sql
set plpgsql.check_asserts = on;
do $$
declare
  rpc oid := 'public.update_my_profile_name(text,text)'::regprocedure;
  helper oid := 'bobu_profile_private.update_my_profile_name(text,text)'::regprocedure;
  client text;
begin
  assert (select not prosecdef from pg_proc where oid=rpc);
  assert (select prosecdef from pg_proc where oid=helper);
  assert (select count(*)=2 from pg_proc where oid in (rpc,helper)
          and proconfig @> array['search_path=pg_catalog, pg_temp']);
  foreach client in array array['anon','service_role','public_probe','authenticated'] loop
    assert not has_schema_privilege(client,'bobu_profile_private','USAGE,CREATE');
    assert has_function_privilege(client,rpc,'EXECUTE') = (client='authenticated');
    assert has_function_privilege(client,helper,'EXECUTE') = (client='authenticated');
  end loop;
  assert not has_any_column_privilege('authenticated','public.builder_profiles','UPDATE');
  assert (select relrowsecurity from pg_class where oid='public.builder_profiles'::regclass);
  assert exists(select from pg_policy where polrelid='public.builder_profiles'::regclass and polname='own_read');
  assert not exists(select from public.builder_profiles p full join before_update b using(builder_id)
    where (to_jsonb(p)-'first_name'-'last_name') is distinct from to_jsonb(b));
  assert not exists(select from public.builder_profiles where first_name is not null or last_name is not null);
  assert not has_table_privilege('authenticated','public.builder_profiles','UPDATE');
  assert not has_function_privilege('anon','public.update_my_profile_name(text,text)','EXECUTE');
  assert to_regprocedure('public.update_my_profile_name(uuid,text,text)') is null;
end$$;
set test.uid='00000000-0000-0000-0000-000000000001';
set role service_role;
do $$begin
  perform public.update_my_profile_name('Jane','Doe');
  raise exception 'service role write';
exception when insufficient_privilege then null;
end$$;
set role anon;
do $$begin
  perform public.update_my_profile_name('Jane','Doe');
  raise exception 'anonymous write';
exception when insufficient_privilege then null;
end$$;
set role authenticated;
do $$begin
  perform bobu_profile_private.update_my_profile_name('Jane','Doe');
  raise exception 'private schema accessible';
exception when insufficient_privilege then null;
end$$;
reset test.uid;
do $$begin
  perform public.update_my_profile_name('Jane','Doe');
  raise exception 'missing uid accepted';
exception when insufficient_privilege then null;
end$$;
set test.uid='00000000-0000-0000-0000-000000000001';
do $$declare n text; begin
  foreach n in array array[null,'',' ','1','<x>',E'A\n',' A','A ',U&'A\202E',repeat('𠮷',65),repeat('李',65)] loop
    begin
      perform public.update_my_profile_name(n,'Doe');
      raise exception 'invalid first name accepted';
    exception when invalid_parameter_value then null; end;
    begin
      perform public.update_my_profile_name('Jane',n);
      raise exception 'invalid last name accepted';
    exception when invalid_parameter_value then null; end;
  end loop;
  begin
    update public.builder_profiles set display_name='changed' where username='other';
    raise exception 'direct write';
  exception when insufficient_privilege then null; end;
end$$;
select public.update_my_profile_name(repeat('𠮷',64),repeat('李',64));
select public.update_my_profile_name('عبد الله','李');
select public.update_my_profile_name('Çağrı','O’Connor');
reset role;
do $$begin
  assert (select first_name='Çağrı' and last_name='O’Connor' and display_name='Çağrı O’Connor'
          from public.builder_profiles where username='handle');
  assert not exists(select from public.builder_profiles p full join before_update b using(builder_id)
    where to_jsonb(p)-'first_name'-'last_name'-'display_name' is distinct from to_jsonb(b)-'display_name'
       or (b.username='other' and (p.display_name is distinct from b.display_name or p.first_name is not null or p.last_name is not null)));
end$$;
