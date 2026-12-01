begin;

create schema bobu_media;

revoke all on schema bobu_media
from public, anon, authenticated;

create table bobu_media.versions (
    id uuid primary key default gen_random_uuid(),

    creative_id uuid not null,

    revision bigint not null
        check (revision > 0),

    source_sha256 text not null
        check (source_sha256 ~ '^[0-9a-f]{64}$'),

    source_bytes integer not null
        check (source_bytes between 1 and 5242880),

    state text not null default 'pending'
        check (
            state in (
                'pending',
                'approved',
                'published',
                'revoked'
            )
        ),

    approved_sha256 text,

    low_sha256 text,
    high_sha256 text,

    created_at timestamptz not null default now(),
    approved_at timestamptz,
    published_at timestamptz,
    revoked_at timestamptz,

    unique (creative_id, revision),

    check (
        approved_sha256 is null
        or approved_sha256 = source_sha256
    ),

    check (
        low_sha256 is null
        or low_sha256 ~ '^[0-9a-f]{64}$'
    ),

    check (
        high_sha256 is null
        or high_sha256 ~ '^[0-9a-f]{64}$'
    ),

    check (
        state not in ('approved', 'published')
        or (
            approved_at is not null
            and approved_sha256 is not null
            and approved_sha256 = source_sha256
        )
    ),

    check (
        state <> 'published'
        or (
            published_at is not null
            and low_sha256 is not null
            and high_sha256 is not null
        )
    ),

    check (
        (state = 'revoked')
        = (revoked_at is not null)
    )
);

create unique index one_current_media_version
on bobu_media.versions (creative_id)
where state <> 'revoked';

alter table bobu_media.versions
enable row level security;

revoke all on bobu_media.versions
from public, anon, authenticated, service_role;

create function bobu_media.guard_transition()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog
as $$
begin
    if tg_op = 'DELETE' then
        raise exception 'MEDIA_HISTORY_IMMUTABLE';
    end if;

    if new.id is distinct from old.id
       or new.creative_id is distinct from old.creative_id
       or new.revision is distinct from old.revision
       or new.source_sha256 is distinct from old.source_sha256
       or new.source_bytes is distinct from old.source_bytes
       or new.created_at is distinct from old.created_at
    then
        raise exception 'MEDIA_SOURCE_IMMUTABLE';
    end if;

    if not (
        (old.state = 'pending'
            and new.state in ('approved', 'revoked'))
        or
        (old.state = 'approved'
            and new.state in ('published', 'revoked'))
        or
        (old.state = 'published'
            and new.state = 'revoked')
    ) then
        raise exception 'INVALID_MEDIA_TRANSITION';
    end if;

    if old.approved_at is not null and (
        new.approved_at is distinct from old.approved_at
        or new.approved_sha256 is distinct from old.approved_sha256
    ) then
        raise exception 'MEDIA_APPROVAL_IMMUTABLE';
    end if;

    if old.published_at is not null and (
        new.published_at is distinct from old.published_at
        or new.low_sha256 is distinct from old.low_sha256
        or new.high_sha256 is distinct from old.high_sha256
    ) then
        raise exception 'MEDIA_PUBLICATION_IMMUTABLE';
    end if;

    return new;
end;
$$;

create trigger media_transition_guard
before update or delete
on bobu_media.versions
for each row
execute function bobu_media.guard_transition();

create function bobu_media.register_version(
    p_creative_id uuid,
    p_source_sha256 text,
    p_source_bytes integer
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
    v_revision bigint;
    v_id uuid;
begin
    if p_creative_id is null then
        raise exception 'CREATIVE_ID_REQUIRED';
    end if;

    perform pg_advisory_xact_lock(
        hashtextextended(
            'bobu-media:' || p_creative_id::text, 0
        )
    );

    select coalesce(max(revision), 0) + 1
    into v_revision
    from bobu_media.versions
    where creative_id = p_creative_id;

    update bobu_media.versions
    set state = 'revoked',
        revoked_at = clock_timestamp()
    where creative_id = p_creative_id
      and state <> 'revoked';

    insert into bobu_media.versions (
        creative_id,
        revision,
        source_sha256,
        source_bytes
    )
    values (
        p_creative_id,
        v_revision,
        p_source_sha256,
        p_source_bytes
    )
    returning id into v_id;

    return v_id;
end;
$$;

create function bobu_media.approve_version(
    p_version_id uuid,
    p_expected_sha256 text
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog
as $$
begin
    update bobu_media.versions
    set state = 'approved',
        approved_sha256 = p_expected_sha256,
        approved_at = clock_timestamp()
    where id = p_version_id
      and state = 'pending'
      and source_sha256 = p_expected_sha256;

    return found;
end;
$$;

create function bobu_media.publish_version(
    p_version_id uuid,
    p_expected_sha256 text,
    p_low_sha256 text,
    p_high_sha256 text
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog
as $$
begin
    if p_low_sha256 is null
       or p_high_sha256 is null
       or p_low_sha256 !~ '^[0-9a-f]{64}$'
       or p_high_sha256 !~ '^[0-9a-f]{64}$'
    then
        raise exception 'INVALID_VARIANT_HASH';
    end if;

    update bobu_media.versions
    set state = 'published',
        low_sha256 = p_low_sha256,
        high_sha256 = p_high_sha256,
        published_at = clock_timestamp()
    where id = p_version_id
      and state = 'approved'
      and source_sha256 = p_expected_sha256
      and approved_sha256 = p_expected_sha256;

    return found;
end;
$$;

create function bobu_media.revoke_version(
    p_version_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog
as $$
begin
    update bobu_media.versions
    set state = 'revoked',
        revoked_at = clock_timestamp()
    where id = p_version_id
      and state <> 'revoked';

    return found;
end;
$$;

revoke all on all functions in schema bobu_media
from public, anon, authenticated, service_role;

grant usage on schema bobu_media
to service_role;

grant execute on function
bobu_media.register_version(uuid, text, integer)
to service_role;

grant execute on function
bobu_media.approve_version(uuid, text)
to service_role;

grant execute on function
bobu_media.publish_version(uuid, text, text, text)
to service_role;

grant execute on function
bobu_media.revoke_version(uuid)
to service_role;

commit;
