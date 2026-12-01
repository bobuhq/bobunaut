import { execFile } from 'node:child_process';
import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { verifyGlobeWebp } from './encode.mjs';

const run = promisify(execFile);
const encoder = new URL('./encode.mjs', import.meta.url);
const inputLimit = 5 * 1024 * 1024;
const outputLimit = 512 * 1024;
const leaseMs = 90_000;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function encode(bytes) {
  const dir = await mkdtemp(join(tmpdir(), 'b50-media-'));
  try {
    const input = join(dir, 'source');
    await writeFile(input, bytes, { flag: 'wx', mode: 0o600 });
    const { stdout } = await run(process.execPath, [
      '--input-type=module', '-e',
      'const {encodeLocal}=await import(process.argv[1]); console.log(JSON.stringify(encodeLocal(process.argv[2],process.argv[3],{globeOnly:true})))',
      encoder.href, input, dir,
    ], { timeout: 25_000, maxBuffer: 16_384 });
    const { source, outputs: [output] } = JSON.parse(stdout);
    return { source, output, bytes: await readFile(join(dir, 'creative-256.webp')) };
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}

const snapshotKey = (hash) => `sources/${hash}`;
const outputKey = (job, hash) => `variants/${job.revision}/${job.claim}/${hash}.webp`;
const publishedKey = (record) => `published/${record.revision}/${record.outputSha256}.webp`;

export async function snapshotCreative(db, storage, source) {
  if (!source) return null;
  const bytes = await storage.read('mars-pixel-creatives', source.source_path, inputLimit);
  const media = await encode(bytes);
  await storage.create('mars-creative-snapshots', snapshotKey(media.source.sha256), bytes);
  return db.registerSnapshot(source, media.source.sha256, bytes.length, media.output.width, media.output.height);
}

async function encodeSnapshot(storage, job) {
  const source = await storage.read('mars-creative-snapshots', snapshotKey(job.source_sha), inputLimit);
  if (source.length !== job.source_bytes || sha(source) !== job.source_sha) throw Error('SOURCE_MISMATCH');
  const result = await encode(source);
  const verified = verifyGlobeWebp(result.bytes, job.width, job.height);
  if (verified.sha256 !== result.output.sha256) throw Error('OUTPUT_MISMATCH');
  return { bytes: result.bytes, hash: verified.sha256 };
}

export async function processCreative(db, storage) {
  const job = await db.claimJob();
  if (!job) return false;
  let hash = null;
  try {
    const result = await encodeSnapshot(storage, job);
    await storage.create('mars-creative-candidates', outputKey(job, result.hash), result.bytes, 'image/webp');
    hash = result.hash;
  } catch {
    // Persist only the authority's fixed error code.
  }
  return db.finishJob(job.revision, job.claim, hash);
}

export async function publishCreative(db, storage) {
  const job = await db.publicationCandidate();
  if (!job) return false;
  const candidate = await storage.read('mars-creative-candidates', outputKey(job, job.output_sha), outputLimit);
  const reproduced = await encodeSnapshot(storage, job);
  if (!candidate.equals(reproduced.bytes) || reproduced.hash !== job.output_sha) throw Error('OUTPUT_MISMATCH');
  await storage.create('mars-creative-variants', publishedKey({
    revision: job.revision, outputSha256: reproduced.hash,
  }), candidate, 'image/webp');
  return db.publishJob(job.revision, job.claim, reproduced.hash);
}

export async function readBounded(response, limit) {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw Error('STORAGE_READ_FAILED');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        throw Error('STORAGE_SIZE_LIMIT');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export function supabaseStorage({ origin, key, token, buckets }) {
  const api = new URL(origin);
  if (api.protocol !== 'https:' || api.href !== api.origin + '/') throw Error('INVALID_STORAGE_ORIGIN');
  const request = (bucket, path, options = {}) => {
    if (!buckets.has(bucket) || !path.split('/').every(part =>
      /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,200}$/.test(part))) throw Error('INVALID_STORAGE_PATH');
    const endpoint = options.method === 'POST' ? 'object' : 'object/authenticated';
    return fetch(`${api.origin}/storage/v1/${endpoint}/${bucket}/${path}`, {
      ...options, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(8000),
      headers: { apikey: key, Authorization: `Bearer ${token}`,
        ...options.headers },
    });
  };
  const read = async (bucket, path, limit) => readBounded(await request(bucket, path), limit);
  return {
    read,
    async create(bucket, path, bytes, mime = 'application/octet-stream') {
      if (bucket === 'mars-pixel-creatives') throw Error('ORIGINALS_READ_ONLY');
      const response = await request(bucket, path, {
        method: 'POST', body: bytes, headers: { 'x-upsert': 'false', 'Content-Type': mime },
      });
      await response.body?.cancel();
      if (response.ok) return;
      // An interrupted run can have written the same content already.
      if ([400, 409].includes(response.status) &&
          (await read(bucket, path, bytes.length)).equals(bytes)) return;
      throw Error('STORAGE_CREATE_FAILED');
    },
  };
}

const noStore = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };

export function creativeDelivery({ db, storage, secret, clock = Date.now }) {
  if (!Buffer.isBuffer(secret) || secret.length < 32) throw Error('WEAK_DELIVERY_SECRET');
  const key = createHash('sha256').update(secret).digest();
  const seal = (record) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const bytes = Buffer.concat([cipher.update(record, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64url');
  };
  const unseal = (token) => {
    try {
      const bytes = Buffer.from(token, 'base64url');
      if (bytes.toString('base64url') !== token || bytes.length < 29) return '';
      const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      cipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8');
    } catch { return ''; }
  };
  let inFlight = 0;
  let windowStarted = 0;
  let requests = 0;
  return async (method, path) => {
    const response = (status, body = null, type = 'text/plain') => ({
      status, body, headers: { ...noStore, 'Content-Type': type },
    });
    if (method !== 'GET') return response(405);
    if (typeof path !== 'string' || path.length > 4200) return response(414);
    const now = clock();
    if (now - windowStarted >= 1000) {
      windowStarted = now;
      requests = 0;
    }
    if (inFlight >= 8 || ++requests > 40) return response(429);
    inFlight++;
    try {
      const manifestPrefix = '/api/mars-creative-media/manifest?ids=';
      if (path.startsWith(manifestPrefix)) {
        const ids = path.slice(manifestPrefix.length).split(',');
        if (ids.length > 100 || !ids.every(id => uuid.test(id))) return response(400);
        const records = await db.deliveryRecords(ids, null);
        const result = records.map(record => {
          const expiresAtMs = now + leaseMs;
          const token = seal(`${record.revision}:${expiresAtMs}`);
          const current = { allocationId: record.allocationId, creativeId: record.creativeId,
            revision: record.revision, approvedSourceSha256: record.sourceSha256 };
          return { current, variant: { ...record, ...current, expiresAtMs, status: 'published',
            mimeType: 'image/webp', box: 256, quality: 55, url: '/api/mars-creative-media/' + token } };
        });
        return response(200, JSON.stringify(result), 'application/json');
      }
      const match = /^\/api\/mars-creative-media\/([A-Za-z0-9_-]{16,100})$/.exec(path);
      if (!match) return response(404);
      const parts = /^([1-9][0-9]{0,18}):([0-9]{13})$/.exec(unseal(match[1]));
      if (!parts || Number(parts[2]) <= now || Number(parts[2]) > now + leaseMs) return response(404);
      const [record] = await db.deliveryRecords([], parts[1]);
      if (!record) return response(404);
      const bytes = await storage.read('mars-creative-variants', publishedKey(record), outputLimit);
      if (verifyGlobeWebp(bytes, record.width, record.height).sha256 !== record.outputSha256) return response(404);
      // Recheck after Storage I/O to catch revocation during the read.
      const [latest] = await db.deliveryRecords([], parts[1]);
      if (latest?.outputSha256 !== record.outputSha256 || clock() >= Number(parts[2])) return response(404);
      return response(200, bytes, 'image/webp');
    } catch {
      return response(503);
    } finally {
      inFlight--;
    }
  };
}
