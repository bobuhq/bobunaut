import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { creativeDelivery, processCreative, publishCreative, snapshotCreative, supabaseStorage } from './trusted-runtime.mjs';

// Uses libpq environment or PGSERVICE. SQL is sent over stdin. Hex literals
// keep untrusted arguments out of shell, SQL syntax, and process arguments.
export function postgresMedia(query) {
  const literal = (value, type) => value === null ? `null::${type}` :
    `convert_from(decode('${Buffer.from(String(value)).toString('hex')}','hex'),'UTF8')::${type}`;
  const call = (name, ...args) => query(`select coalesce(to_jsonb(mars_media.${name}(${args.join(',')})), 'null'::jsonb);`);
  return {
    nextSource: () => call('next_source'),
    sourceFor: (id, actor) => call('source_for', literal(id, 'uuid'), literal(actor, 'uuid')),
    failCapture: source => call('fail_capture', literal(JSON.stringify(source), 'jsonb')),
    registerSnapshot: (source, hash, size, w, h) => call('register_snapshot',
      literal(JSON.stringify(source), 'jsonb'), literal(hash, 'text'),
      ...[size, w, h].map(value => literal(value, 'integer'))),
    claimJob: () => call('claim_job'),
    finishJob: (rev, token, hash) => call('finish_job', literal(rev, 'bigint'), literal(token, 'uuid'), literal(hash, 'text')),
    publicationCandidate: () => call('publication_candidate'),
    publishJob: (rev, token, hash) => call('publish_job', literal(rev, 'bigint'), literal(token, 'uuid'), literal(hash, 'text')),
    deliveryRecords: (ids, rev) => call('delivery_records', literal('{' + ids.join(',') + '}', 'uuid[]'), literal(rev, 'bigint')),
  };
}

function psql(sql) {
  return new Promise((resolve, reject) => {
    const child = spawn('psql', ['-XqAtw', '-v', 'ON_ERROR_STOP=1'], {
      stdio: ['pipe', 'pipe', 'ignore'], timeout: 5000,
      env: { ...process.env, PGCONNECT_TIMEOUT: '3', PGOPTIONS: '-c statement_timeout=3500 -c lock_timeout=2000' },
    });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => {
      output += chunk;
      if (output.length > 131072) child.kill();
    });
    child.on('error', reject);
    child.on('close', status => {
      try {
        if (status !== 0) throw Error('MEDIA_DATABASE_FAILED');
        resolve(JSON.parse(output));
      } catch (error) { reject(error); }
    });
    child.stdin.on('error', reject);
    child.stdin.end(sql);
  });
}

export function mediaHttpServer(handle) {
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 8000, headersTimeout: 5000 }, async (req, res) => {
    if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0) {
      res.writeHead(400, { 'Cache-Control': 'private, no-store', Connection: 'close' });
      res.end();
      return;
    }
    const result = await handle(req.method, req.url);
    res.writeHead(result.status, result.headers);
    res.end(result.body);
  });
  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nCache-Control: private, no-store\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    else socket.destroy();
  });
  server.maxConnections = 64;
  return server;
}

async function main() {
  const mode = process.argv[2];
  const originals = 'mars-pixel-creatives';
  const source = 'mars-creative-snapshots';
  const candidate = 'mars-creative-candidates';
  const published = 'mars-creative-variants';
  const buckets = { snapshot: [originals, source], worker: [source, candidate],
    publisher: [source, candidate, published], delivery: [published], review: [source] }[mode];
  if (!buckets || !process.env.MEDIA_STORAGE_KEY || !process.env.MEDIA_STORAGE_ORIGIN || !process.env.MEDIA_STORAGE_TOKEN) throw Error('MEDIA_CONFIG_REQUIRED');
  const db = postgresMedia(psql);
  const storage = supabaseStorage({ origin: process.env.MEDIA_STORAGE_ORIGIN, key: process.env.MEDIA_STORAGE_KEY,
    token: process.env.MEDIA_STORAGE_TOKEN,
    buckets: new Set(buckets) });
  if (mode === 'review') {
    const [, , , hash, target] = process.argv;
    if (!/^[a-f0-9]{64}$/.test(hash ?? '') || !target) throw Error('MEDIA_REVIEW_ARGUMENTS');
    const bytes = await storage.read(source, 'sources/' + hash, 5 * 1024 * 1024);
    if (createHash('sha256').update(bytes).digest('hex') !== hash) throw Error('SOURCE_MISMATCH');
    await writeFile(target, bytes, { flag: 'wx', mode: 0o600 });
    return;
  }
  if (mode === 'delivery') {
    const port = Number(process.env.MEDIA_PORT ?? 8787);
    const secret = Buffer.from(process.env.MEDIA_SIGNING_SECRET ?? '', 'base64url');
    mediaHttpServer(creativeDelivery({ db, storage, secret })).listen(port, '127.0.0.1');
    return;
  }
  if (mode === 'snapshot' && process.argv.length === 5) {
    const record = await db.sourceFor(process.argv[3], process.argv[4]);
    const revision = await snapshotCreative(db, storage, record);
    if (!revision) throw Error('NO_CURRENT_SOURCE');
    process.stdout.write(revision + '\n');
    return;
  }
  let waitMs = 2000;
  for (;;) {
    let worked = false;
    try {
      if (mode === 'worker') worked = await processCreative(db, storage);
      if (mode === 'publisher') worked = await publishCreative(db, storage);
      if (mode === 'snapshot') {
        const record = await db.nextSource();
        if (record) {
          worked = true;
          try { await snapshotCreative(db, storage, record); }
          catch { await db.failCapture(record); }
        }
      }
    } catch {
      console.error('MEDIA_TICK_FAILED', mode);
    }
    waitMs = worked ? 2000 : Math.min(waitMs * 2, 20_000);
    await delay(waitMs);
  }
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
  main().catch(() => {
    console.error('MEDIA_START_FAILED');
    process.exitCode = 1;
  });
}
