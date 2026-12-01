begin;

do $$
declare
    c uuid := gen_random_uuid();
    v1 uuid;
    v2 uuid;
    v3 uuid;
    a text := repeat('a',64);
    b text := repeat('b',64);
    l text := repeat('c',64);
    h text := repeat('d',64);
begin
    v1 := bobu_media.register_version(c,a,1000);

    if bobu_media.publish_version(v1,a,l,h) then
        raise exception 'UNAPPROVED_PUBLICATION';
    end if;

    raise notice 'PASS: unapproved publication denied';

    if bobu_media.approve_version(v1,b) then
        raise exception 'WRONG_HASH_APPROVED';
    end if;

    raise notice 'PASS: wrong source hash denied';

    if not bobu_media.approve_version(v1,a) then
        raise exception 'APPROVAL_FAILED';
    end if;

    if not bobu_media.publish_version(v1,a,l,h) then
        raise exception 'PUBLICATION_FAILED';
    end if;

    raise notice 'PASS: approved publication';

    if bobu_media.publish_version(v1,a,h,l) then
        raise exception 'PUBLICATION_OVERWRITTEN';
    end if;

    raise notice 'PASS: publication cannot be overwritten';

    v2 := bobu_media.register_version(c,b,2000);

    if bobu_media.publish_version(v1,a,l,h)
       or bobu_media.approve_version(v1,a)
    then
        raise exception 'STALE_VERSION_ACCEPTED';
    end if;

    raise notice 'PASS: stale version denied';

    if not exists (
        select 1 from bobu_media.versions
        where id=v1 and state='revoked'
    ) then
        raise exception 'OLD_VERSION_NOT_REVOKED';
    end if;

    if not bobu_media.revoke_version(v2) then
        raise exception 'REVOCATION_FAILED';
    end if;

    if bobu_media.approve_version(v2,b) then
        raise exception 'REVOKED_VERSION_REAPPROVED';
    end if;

    raise notice 'PASS: revoked version cannot return';

    v3 := bobu_media.register_version(c,a,1000);

    if v3=v1 or v3=v2 then
        raise exception 'REVISION_ID_REUSED';
    end if;

    if not exists (
        select 1 from bobu_media.versions
        where id=v3 and revision=3
    ) then
        raise exception 'REVISION_SEQUENCE_FAILED';
    end if;

    raise notice 'PASS: ABA revision protection';

    begin
        update bobu_media.versions
        set source_sha256=b
        where id=v3;

        raise exception 'SOURCE_MUTATION_ACCEPTED';
    exception when raise_exception then
        if sqlerrm <> 'MEDIA_SOURCE_IMMUTABLE' then
            raise;
        end if;
    end;

    raise notice 'PASS: immutable source';

    begin
        delete from bobu_media.versions
        where id=v1;

        raise exception 'HISTORY_DELETED';
    exception when raise_exception then
        if sqlerrm <> 'MEDIA_HISTORY_IMMUTABLE' then
            raise;
        end if;
    end;

    raise notice 'PASS: immutable history';

    if has_schema_privilege(
        'anon','bobu_media','USAGE'
    ) or has_schema_privilege(
        'authenticated','bobu_media','USAGE'
    ) then
        raise exception 'PUBLIC_SCHEMA_ACCESS';
    end if;

    if has_function_privilege(
        'authenticated',
        'bobu_media.approve_version(uuid,text)',
        'EXECUTE'
    ) or has_function_privilege(
        'anon',
        'bobu_media.publish_version(uuid,text,text,text)',
        'EXECUTE'
    ) then
        raise exception 'PUBLIC_FUNCTION_ACCESS';
    end if;

    if has_table_privilege(
        'service_role',
        'bobu_media.versions',
        'UPDATE'
    ) then
        raise exception 'DIRECT_SERVICE_WRITE_ALLOWED';
    end if;

    raise notice 'PASS: restricted SQL privileges';
end;
$$;

set local role service_role;

select bobu_media.register_version(
    gen_random_uuid(),
    repeat('e',64),
    100
) is not null as service_registration_pass;

reset role;

rollback;

select 'MEDIA_AUTHORITY_TEST_PASS';
