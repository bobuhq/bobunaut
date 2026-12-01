import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { gradient, syntheticPng } from './benchmark.mjs';
import { planBackfill } from './backfill.mjs';
import { mediaHttpServer, postgresMedia } from './service.mjs';
import { creativeDelivery, processCreative, publishCreative, readBounded, snapshotCreative } from './trusted-runtime.mjs';
import { verifyGlobeWebp } from './encode.mjs';

const owner = '00000000-0000-0000-0000-000000000001';
const allocation = '00000000-0000-0000-0000-000000000003';
const stranger = '00000000-0000-0000-0000-000000000098';
const admin = '00000000-0000-0000-0000-000000000099';
const prefix = 'https://fixture.example/storage/v1/object/public/mars-pixel-creatives/';
const original = `${owner}/${allocation}/original.png`;
const replacement = `${owner}/${allocation}/replacement.png`;
const literal = value => "'" + String(value).replaceAll("'", "''") + "'";

const migrations = [
  ['20260908023500_fix_mars_pixel_creative_allocation_ambiguity_v35.sql'],
  ['20260908063000_create_mars_pixel_creative_moderation_v36.sql', 'create or replace function public.moderate_mars_pixel_creative_v1'],
  ['20260908070000_add_public_mars_pixel_creative_links_v37.sql'],
  ['20260910090000_complete_mars_pixel_admin_management_v48.sql', 'create or replace function public.admin_edit_mars_pixel_creative_v1'],
  ['20260910103000_fix_mars_pixel_admin_event_types_v50.sql'],
];

const native = process.env.BOBU_MEDIA_NATIVE_TEST === '1';
function connect() {
  if (!/^\/private\/tmp\/bobu-v3h-native\.[A-Za-z0-9]+$/.test(process.env.PGHOST ?? '')) {
    throw Error('Use the isolated test-native.sh runner');
  }
  const child = spawn('psql', ['-XqAtw', '-v', 'ON_ERROR_STOP=1'], { timeout: 10_000 });
  child.stdin.on('error', () => {});
  return child;
}

async function nativeQuery(statement) {
  const child = connect();
  const stdout = [];
  const stderr = [];
  child.stdout.on('data', data => stdout.push(data));
  child.stderr.on('data', data => stderr.push(data));
  const closed = once(child, 'close');
  child.stdin.end(statement);
  if ((await closed)[0] !== 0) throw Error(Buffer.concat(stderr).toString());
  return Buffer.concat(stdout).toString().trim();
}
const nativeSql = {
  exec: nativeQuery,
  async query(statement, setup = '') {
    const select = statement.replace(/;\s*$/, '');
    const result = await nativeQuery(setup + `select row_to_json(t) from (${select}) t;`);
    return { rows: result ? result.split('\n').map(line => JSON.parse(line)) : [] };
  },
};

async function proveTwoConnections(setup, command, waitsForLock = false) {
  const holder = connect();
  try {
    const done = once(holder, 'close');
    const locked = once(holder.stdout, 'data');
    holder.stdin.write(`begin; ${setup} ${command}; select 'locked';\n`);
    const first = String((await Promise.race([
      locked, done.then(([status]) => { throw Error(`Holder exited before obtaining the lock (${status})`); }),
    ]))[0]);
    assert.match(first, /^(\{|t|locked)/);
    const contenderName = 'b50-media-race-test';
    const competitor = nativeSql.query(command, `set application_name='${contenderName}'; ${setup}`);
    // Observe a blocked contender before letting the first transaction commit.
    if (waitsForLock) {
      let blocked = false;
      for (let attempt = 0; !blocked && attempt < 20; attempt++) {
        blocked = (await nativeSql.query(
          `select exists (select 1 from pg_stat_activity where application_name='${contenderName}'
            and cardinality(pg_blocking_pids(pid))>0) as waiting`)).rows[0].waiting;
        if (!blocked) await delay(50);
      }
      holder.stdin.end('commit;\n');
      assert.equal((await done)[0], 0);
      const result = (await competitor).rows[0].value;
      assert.equal(blocked, true);
      return result;
    }
    const result = (await competitor).rows[0].value;
    holder.stdin.end('commit;\n');
    assert.equal((await done)[0], 0);
    return result;
  } finally {
    holder.kill();
  }
}

async function install(sql) {
  await sql.exec(await readFile(new URL('./local-schema.sql', import.meta.url), 'utf8'));
  for (const [name, start] of migrations) {
    let code = await readFile(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8');
    if (start) {
      code = code.slice(code.indexOf(start));
      code = code.slice(0, code.indexOf('\n$$;') + 4);
    }
    await sql.exec(code);
  }
  await sql.exec(await readFile(new URL('./trusted-authority.sql', import.meta.url), 'utf8'));
  await sql.exec(`insert into mars_media.settings (source_prefix) values ('${prefix}');
    insert into storage.objects values ('mars-pixel-creatives','${original}','${owner}'),
    ('mars-pixel-creatives','${replacement}','${owner}');`);
}

test('effective creative RPCs, Postgres authority, native encoder and delivery response bytes', async (t) => {
  const sql = native ? nativeSql : await PGlite.create();
  if (!native) t.after(() => sql.close());
  await install(sql);
  const as = async (role, actor, statement) => {
    const setup = `set role ${role}; set request.jwt.claim.sub='${actor ?? ''}';`;
    if (native) return (await sql.query(statement, setup)).rows[0];
    await sql.exec(setup);
    try { return (await sql.query(statement)).rows[0]; }
    finally { await sql.exec('reset role; reset request.jwt.claim.sub;'); }
  };
  const roleDb = role => postgresMedia(async statement => Object.values(await as(role, null, statement))[0]);
  const snap = roleDb('mars_media_snapshot');
  const worker = roleDb('mars_media_worker');
  const publisher = roleDb('mars_media_publisher');
  const delivery = roleDb('mars_media_delivery');

  const objects = new Map();
  const storage = {
    async read(bucket, key, max) {
      const bytes = objects.get(bucket + '/' + key);
      if (!bytes || bytes.length > max) throw Error('LOCAL_STORAGE_READ_FAILED');
      return Buffer.from(bytes);
    },
    async create(bucket, key, bytes) {
      const path = bucket + '/' + key;
      if (objects.has(path)) assert.deepEqual(objects.get(path), bytes);
      else objects.set(path, Buffer.from(bytes));
    },
  };
  const originalBytes = syntheticPng(400, 200, gradient);
  const replacementBytes = syntheticPng(12, 8, gradient);
  const originalKey = 'mars-pixel-creatives/' + original;
  objects.set(originalKey, originalBytes);
  objects.set('mars-pixel-creatives/' + replacement, replacementBytes);
  const submit = actor => as('authenticated', actor,
    `select * from public.save_mars_pixel_creative_v1('${allocation}','Fixture ad',null,'${prefix + original}');`);
  const moderate = (id, action) => as('authenticated', admin,
    `select * from public.moderate_mars_pixel_creative_v1('${id}','${action}');`);
  const review = async (id, actor = admin) => (await as('authenticated', actor,
    `select public.get_mars_creative_media_review('${id}') as result`)).result;
  const approve = async (rev, hash, actor = admin) => (await as('authenticated', actor,
    `select public.approve_mars_creative_media('${rev}','${hash}') as result`)).result;
  const lifecycle = action => as('authenticated', admin,
    `select * from public.admin_manage_mars_pixel_allocation_v1('${allocation}','${action}','Fixture action');`);

  await assert.rejects(submit(stranger), /OWNERSHIP_REQUIRED/);
  const { creative_id: creative } = await submit(owner);
  assert.equal(await snap.sourceFor(creative, stranger), null);
  const source = await snap.nextSource();
  assert.equal(source.creative_id, creative);

  objects.set(originalKey, Buffer.from('not an image'));
  await assert.rejects(snapshotCreative(snap, storage, source));
  objects.set(originalKey, Buffer.alloc(5 * 1024 * 1024 + 1));
  await assert.rejects(snapshotCreative(snap, storage, source), /LOCAL_STORAGE_READ_FAILED/);
  objects.set(originalKey, originalBytes);
  const rev = await snapshotCreative(snap, storage, source);
  assert.equal(await snapshotCreative(snap, storage, source), rev);
  const { sourceSha256 } = await review(creative);
  await assert.rejects(review(creative, stranger), /ADMIN_ACCESS_REQUIRED/);
  await assert.rejects(approve(rev, sourceSha256, stranger), /ADMIN_ACCESS_REQUIRED/);
  assert.equal(await approve(rev, 'a'.repeat(64)), false);
  if (native) {
    const result = await proveTwoConnections(`set role authenticated; set request.jwt.claim.sub='${admin}';`,
      `select public.approve_mars_creative_media('${rev}','${sourceSha256}') as value`, true);
    assert.equal(result, true);
  } else {
    assert.equal(await approve(rev, sourceSha256), true);
    assert.equal(await approve(rev, sourceSha256), true);
  }
  assert.equal(await worker.claimJob(), null);
  await moderate(creative, 'approve');
  assert.deepEqual(await delivery.deliveryRecords([allocation], null), []);
  assert.equal(await processCreative(worker, storage), true);
  assert.deepEqual(await delivery.deliveryRecords([allocation], null), []);
  await assert.rejects(roleDb('mars_media_worker').publishJob(rev, admin, sourceSha256), /permission denied/);
  assert.equal((await sql.query('select count(*)::integer as count from mars_media.jobs')).rows[0].count, 1);

  const candidate = await publisher.publicationCandidate();
  assert.equal(await publisher.publishJob(rev, candidate.claim, 'a'.repeat(64)), false);
  const candidatePath = `mars-creative-candidates/variants/${rev}/${candidate.claim}/${candidate.output_sha}.webp`;
  const candidateBytes = objects.get(candidatePath);
  objects.set(candidatePath, Buffer.from('damaged'));
  await assert.rejects(publishCreative(publisher, storage), /OUTPUT_MISMATCH/);
  objects.set(candidatePath, candidateBytes);
  assert.equal(await publishCreative(publisher, storage), true);
  assert.equal(await publisher.publishJob(rev, candidate.claim, candidate.output_sha), false);

  let now = Date.now();
  const deliver = creativeDelivery({ db: delivery, storage, secret: randomBytes(32), clock: () => now });
  let get = async (path) => {
    const { status, headers, body } = await deliver('GET', path);
    return new Response(body, { status, headers });
  };
  if (native) {
    const server = mediaHttpServer(deliver);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
    get = path => fetch(`http://127.0.0.1:${server.address().port}${path}`);
  }
  const manifestPath = '/api/mars-creative-media/manifest?ids=' + allocation;
  const manifestResponse = await get(manifestPath);
  assert.equal(manifestResponse.status, 200);
  const [{ variant }] = await manifestResponse.json();
  const response = await get(variant.url);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('content-type'), 'image/webp');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(verifyGlobeWebp(bytes, 256, 128).sha256, variant.outputSha256);
  assert.throws(() => verifyGlobeWebp(bytes, 256, 127), /dimensions/i);

  const publishedPath = `mars-creative-variants/published/${rev}/${variant.outputSha256}.webp`;
  objects.set(publishedPath, Buffer.from('broken'));
  const invalid = await get(variant.url);
  assert.equal(invalid.status, 503);
  assert.equal(invalid.headers.get('cache-control'), 'private, no-store');
  objects.set(publishedPath, bytes);
  now = variant.expiresAtMs;
  assert.equal((await get(variant.url)).status, 404);
  const [{ variant: live }] = await (await get(manifestPath)).json();

  const detail = await as('anon', null, 'select * from public.get_mars_pixel_public_allocations()');
  assert.equal(detail.creative_image_url, prefix + original);
  assert.deepEqual(objects.get(originalKey), originalBytes);

  await lifecycle('hide');
  assert.equal((await get(live.url)).status, 404);
  await lifecycle('restore');
  assert.equal(await review(creative), null);
  assert.deepEqual(await (await get(manifestPath)).json(), []);

  await as('authenticated', admin, `select * from public.admin_edit_mars_pixel_creative_v1(
    '${creative}','Replacement',null,'${prefix + replacement}',null,null,'[]','Fixture edit')`);
  const replacementRev = await snapshotCreative(snap, storage, await snap.nextSource());
  assert.ok(BigInt(replacementRev) > BigInt(rev));
  assert.equal(await worker.claimJob(), null);
  const replacementReview = await review(creative);
  assert.deepEqual([replacementReview.width, replacementReview.height], [12, 8]);
  assert.equal(await approve(replacementRev, sourceSha256), false);
  assert.equal(await approve(replacementRev, replacementReview.sourceSha256), true);
  let lease;
  if (native) {
    const claim = await proveTwoConnections('set role mars_media_worker;', 'select mars_media.claim_job() as value');
    assert.equal(claim, null);
    lease = (await sql.query(`select claim from mars_media.jobs where revision=${replacementRev}`)).rows[0];
    assert.ok(lease.claim);
  } else {
    lease = await worker.claimJob();
    assert.equal(await worker.claimJob(), null);
  }
  await sql.exec("update mars_media.jobs set lease_until=clock_timestamp()-interval '1 second' where claim=" + literal(lease.claim));
  assert.equal(await worker.finishJob(replacementRev, lease.claim, candidate.output_sha), false);
  assert.equal(await worker.claimJob(), null);
  for (let attempt = 2; attempt <= 4; attempt++) {
    await sql.exec("update mars_media.jobs set ready_at=clock_timestamp()-interval '1 second' where state='queued'");
    lease = await worker.claimJob();
    assert.equal(await worker.finishJob(replacementRev, lease.claim, null), true);
  }
  assert.equal((await sql.query(`select state from mars_media.jobs where revision=${replacementRev}`)).rows[0].state, 'failed');

  const newer = (await submit(owner)).creative_id;
  await snapshotCreative(snap, storage, await snap.nextSource());
  const newerReview = await review(newer);
  assert.equal(await approve(newerReview.revision, newerReview.sourceSha256), true);
  await moderate(newer, 'approve');
  const stale = await worker.claimJob();
  await lifecycle('remove_creative');
  assert.equal(await worker.finishJob(stale.revision, stale.claim, candidate.output_sha), false);
  assert.deepEqual(objects.get(originalKey), originalBytes);

  const revoked = (await submit(owner)).creative_id;
  await snapshotCreative(snap, storage, await snap.nextSource());
  const approval = await review(revoked);
  assert.equal(await approve(approval.revision, approval.sourceSha256), true);
  await moderate(revoked, 'approve');
  assert.equal(await processCreative(worker, storage), true);
  const revokedCandidate = await publisher.publicationCandidate();
  await as('authenticated', admin, `select public.revoke_mars_creative_media('${approval.revision}')`);
  assert.equal(await publisher.publishJob(approval.revision, revokedCandidate.claim, revokedCandidate.output_sha), false);
  assert.equal(await approve(approval.revision, approval.sourceSha256), false);

  const rejected = (await submit(owner)).creative_id;
  await snapshotCreative(snap, storage, await snap.nextSource());
  const rejectedReview = await review(rejected);
  await moderate(rejected, 'reject');
  await lifecycle('restore');
  assert.equal(await approve(rejectedReview.revision, rejectedReview.sourceSha256), false);
  assert.equal(await snap.sourceFor(rejected, owner), null);
});

test('bounded stream and resumable read-only backfill', async () => {
  await assert.rejects(readBounded(new Response(Buffer.alloc(17)), 16), /STORAGE_SIZE_LIMIT/);
  const hash = 'a'.repeat(64);
  const catalog = Buffer.from(JSON.stringify({ mappings: [
    { objectPath: 'one', sourceSha256: hash },
    { objectPath: 'two', sourceSha256: hash, active: false },
    { objectPath: 'three', sourceSha256: hash, rejected: true },
    { objectPath: 'four', sourceSha256: hash, observedSourceSha256: 'b'.repeat(64) },
    { objectPath: 'five', sourceSha256: 'invalid' },
  ] }));
  const first = planBackfill(catalog, { batchSize: 2 });
  assert.deepEqual(first, planBackfill(catalog, { batchSize: 2 }));
  const second = planBackfill(catalog, { cursor: first.nextCursor });
  assert.deepEqual([...first.rows, ...second.rows].map(row => row.result), [
    'approval evidence missing', 'inactive or revoked', 'ambiguous history', 'changed source', 'invalid source',
  ]);
  assert.equal(second.nextCursor, null);
  assert.throws(() => planBackfill(Buffer.concat([catalog, Buffer.from(' ')]), { cursor: first.nextCursor }), /CATALOG_CHANGED/);
});

test('private Storage policies isolate the roles and deny overwrite or deletion', async (t) => {
  const sql = await PGlite.create();
  t.after(() => sql.close());
  await sql.exec(await readFile(new URL('./local-schema.sql', import.meta.url), 'utf8'));
  await sql.exec(`insert into storage.buckets values
    ('mars-creative-snapshots','mars-creative-snapshots',false,5242880),
    ('mars-creative-candidates','mars-creative-candidates',false,524288),
    ('mars-creative-variants','mars-creative-variants',false,524288);`);
  await sql.exec(await readFile(new URL('./private-storage.sql', import.meta.url), 'utf8'));
  const object = 'sources/' + 'a'.repeat(64);
  const insert = `insert into storage.objects (bucket_id,name) values ('mars-creative-snapshots','${object}')`;
  const machine = role => sql.exec(`set role authenticated;
    set request.jwt.claims='${JSON.stringify({ app_metadata: { mars_media_role: role } })}';`);
  await machine('worker');
  await assert.rejects(sql.exec(insert), /row-level security/);
  await machine('snapshot');
  await sql.exec(insert);
  await sql.exec("update storage.objects set name='rewritten'; delete from storage.objects;");
  assert.equal((await sql.query('select name from storage.objects')).rows[0].name, object);
  await machine('delivery');
  assert.deepEqual((await sql.query('select name from storage.objects')).rows, []);
  await sql.exec('set role anon; reset request.jwt.claims;');
  assert.deepEqual((await sql.query('select name from storage.objects')).rows, []);
});
