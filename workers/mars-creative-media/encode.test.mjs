import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { gradient, pngChunk, syntheticPng, transparent } from './benchmark.mjs';
import { encodeLocal, MAX_INPUT_BYTES } from './encode.mjs';

function workspace(t) {
  const work = mkdtempSync('/private/tmp/bobu-d2-test-');
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const output = join(work, 'output');
  mkdirSync(output);
  return { work, input: join(work, "fixture ' ; file.bin"), output };
}

function tool(name, args, options = {}) {
  const result = spawnSync(name, args, { timeout: 10_000, killSignal: 'SIGKILL',
    maxBuffer: 2 * 1024 * 1024, ...options });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

function webpPixels(path) {
  const pam = tool('dwebp', [path, '-quiet', '-pam', '-o', '-']);
  const end = pam.indexOf('ENDHDR\n');
  assert.ok(end > 0);
  const header = pam.toString('ascii', 0, end);
  const value = key => Number(header.match(new RegExp(`^${key} (\\d+)$`, 'm'))[1]);
  const width = value('WIDTH');
  const height = value('HEIGHT');
  const channels = value('DEPTH');
  const bytes = pam.subarray(end + 'ENDHDR\n'.length);
  assert.equal(bytes.length, width * height * channels);
  return { width, height, channels, pixel(x, y) {
    const offset = (y * width + x) * channels;
    return bytes.subarray(offset, offset + channels);
  } };
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

test('fits wide and tall inputs, preserves bytes, and produces deterministic content hashes', t => {
  const { work, input, output } = workspace(t);
  const source = syntheticPng(1200, 601, gradient);
  writeFileSync(input, source);
  const result = encodeLocal(input, output);
  assert.deepEqual([result.source.format, result.source.width, result.source.height], ['png', 1200, 601]);
  assert.deepEqual(readFileSync(input), source);
  assert.equal(result.source.sha256, sha256(source));
  assert.equal(result.source.bytes, source.length);
  assert.equal(result.policyVersion, 'bobu-v3-d2-1');
  assert.deepEqual(result.outputs.map(({ width, height }) => [width, height]), [[256, 128], [512, 256]]);
  const repeat = join(work, 'repeat');
  mkdirSync(repeat);
  const repeated = encodeLocal(input, repeat);
  for (const [index, candidate] of result.outputs.entries()) {
    assert.equal(candidate.outcome, 'optimized');
    assert.equal(candidate.sha256, sha256(readFileSync(candidate.path)));
    assert.equal(candidate.sha256, repeated.outputs[index].sha256);
    const decoded = webpPixels(candidate.path);
    assert.deepEqual([decoded.width, decoded.height], [candidate.width, candidate.height]);
  }
  const tall = join(work, 'tall');
  mkdirSync(tall);
  writeFileSync(input, syntheticPng(201, 801, gradient));
  assert.deepEqual(encodeLocal(input, tall).outputs.map(({ width, height }) => [width, height]),
    [[64, 256], [128, 512]]);
});

test('never upscales and records non-smaller candidates without publishing them', t => {
  const { input, output } = workspace(t);
  writeFileSync(input, syntheticPng(12, 9, () => {}));
  const { outputs } = encodeLocal(input, output);
  for (const candidate of outputs) {
    assert.deepEqual([candidate.width, candidate.height], [12, 9]);
    assert.equal(candidate.outcome, 'use_source');
    assert.equal(candidate.reason, 'candidate_not_smaller');
    assert.ok(candidate.compressionRatio <= 1);
    assert.equal(candidate.path, null);
  }
  assert.deepEqual(readdirSync(output), []);
});

test('preserves transparent, translucent, and opaque pixels and accepts static WebP', t => {
  const { work, input, output } = workspace(t);
  writeFileSync(input, syntheticPng(750, 600, transparent));
  const { outputs } = encodeLocal(input, output);
  for (const candidate of outputs) {
    const image = webpPixels(candidate.path);
    assert.equal(image.channels, 4);
    const centerY = Math.floor(image.height / 2);
    assert.equal(image.pixel(0, 0)[3], 0);
    assert.equal(image.pixel(Math.floor(image.width / 2), centerY)[3], 255);
    const alpha = image.pixel(Math.floor(image.width * 0.82), centerY)[3];
    assert.ok(alpha > 0 && alpha < 255);
  }
  const second = join(work, 'second');
  mkdirSync(second);
  const result = encodeLocal(outputs[1].path, second);
  assert.equal(result.source.format, 'webp');
  assert.deepEqual([result.source.width, result.source.height], [512, 410]);
});

test('normalizes EXIF orientation in JPEG dimensions and pixels', t => {
  const { work, input, output } = workspace(t);
  const png = join(work, 'quadrants.png');
  const jpeg = join(work, 'original.jpg');
  writeFileSync(png, syntheticPng(600, 300, (raster, at, x, y) => {
    raster[at] = x < 300 ? 245 : 10;
    raster[at + 1] = y < 150 ? 245 : 10;
    raster[at + 2] = (x ^ y) % 65;
    raster[at + 3] = 255;
  }));
  tool('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-i', png,
    '-frames:v', '1', '-q:v', '2', '-y', jpeg]);
  const original = readFileSync(jpeg);
  const exif = Buffer.from('ffe1002245786966000049492a0008000000010012010300010000000600000000000000', 'hex');
  writeFileSync(input, Buffer.concat([original.subarray(0, 2), exif, original.subarray(2)]));
  const result = encodeLocal(input, output);
  assert.deepEqual([result.source.width, result.source.height, result.source.orientation], [600, 300, 6]);
  assert.deepEqual(result.outputs.map(({ width, height }) => [width, height]), [[128, 256], [256, 512]]);
  const image = webpPixels(result.outputs[0].path);
  assert.ok(image.pixel(20, 20)[0] > 200 && image.pixel(20, 20)[1] < 50);
  assert.ok(image.pixel(105, 20)[0] > 200 && image.pixel(105, 20)[1] > 200);
  assert.ok(image.pixel(20, 235)[0] < 50 && image.pixel(20, 235)[1] < 50);
  assert.ok(image.pixel(105, 235)[0] < 50 && image.pixel(105, 235)[1] > 200);
});

test('rejects invalid signatures, URL inputs, truncated containers, and malformed raster data', t => {
  const { input, output } = workspace(t);
  assert.throws(() => encodeLocal('https://invalid.test/example.png', output), { code: 'LOCAL_FILE_REQUIRED' });
  const png = syntheticPng(32, 32, gradient);
  const malformed = Buffer.concat([png.subarray(0, 33),
    pngChunk('IDAT', Buffer.from([0x78, 0x9c, 0x01])), png.subarray(-12)]);
  for (const [bytes, code] of [[Buffer.from('fake PNG'), 'UNSUPPORTED_FORMAT'],
    [png.subarray(0, -1), 'INVALID_IMAGE'], [malformed, 'INVALID_IMAGE'],
    [Buffer.from('ffd8ffe000044142', 'hex'), 'INVALID_IMAGE'],
    [Buffer.from('5249464618000000574542505650384c050000002f0000', 'hex'), 'INVALID_IMAGE']]) {
    writeFileSync(input, bytes);
    assert.throws(() => encodeLocal(input, output), { code });
  }
  assert.deepEqual(readdirSync(output), []);
});

test('rejects oversized encoded input, dimensions, and decoded pixel count', t => {
  const { input, output } = workspace(t);
  writeFileSync(input, Buffer.alloc(MAX_INPUT_BYTES + 1));
  assert.throws(() => encodeLocal(input, output), { code: 'INPUT_TOO_LARGE' });
  const png = syntheticPng(4, 4, gradient);
  for (const [width, height] of [[8193, 1], [4001, 4000]]) {
    const header = Buffer.from(png.subarray(16, 29));
    header.writeUInt32BE(width);
    header.writeUInt32BE(height, 4);
    writeFileSync(input, Buffer.concat([png.subarray(0, 8), pngChunk('IHDR', header), png.subarray(33)]));
    assert.throws(() => encodeLocal(input, output), { code: 'IMAGE_LIMIT' });
  }
});

test('rejects APNG and animated WebP', t => {
  const { work, input, output } = workspace(t);
  const control = Buffer.alloc(8);
  control.writeUInt32BE(1);
  const frame = Buffer.alloc(26);
  frame.writeUInt32BE(40, 4);
  frame.writeUInt32BE(30, 8);
  writeFileSync(input, syntheticPng(40, 30, gradient, [pngChunk('acTL', control), pngChunk('fcTL', frame)]));
  assert.throws(() => encodeLocal(input, output), { code: 'ANIMATED_IMAGE' });
  const first = join(work, 'first.png');
  const second = join(work, 'second.png');
  writeFileSync(first, syntheticPng(40, 30, gradient));
  writeFileSync(second, syntheticPng(40, 30, transparent));
  tool('img2webp', [first, second, '-o', input]);
  assert.throws(() => encodeLocal(input, output), { code: 'ANIMATED_IMAGE' });
});

test('kills a stalled encoder during a job and cleans staging files', t => {
  const { work, input, output } = workspace(t);
  writeFileSync(input, syntheticPng(120, 80, gradient));
  const realPath = process.env.PATH;
  const temporaryRoot = join(work, 'scratch');
  mkdirSync(temporaryRoot);
  // Version discovery completes. The encoding subprocess stalls in its own process.
  writeFileSync(join(work, 'cwebp'),
    '#!/bin/sh\nif [ "$1" = "-version" ]; then echo test; exit 0; fi\n: > "$BOBU_D2_STALL_MARKER"\nwhile :; do :; done\n',
    { mode: 0o700 });
  const script = `
    import { encodeLocal } from ${JSON.stringify(new URL('./encode.mjs', import.meta.url).href)};
    try { encodeLocal(process.argv[1], process.argv[2], { timeoutMs: 1000 }); }
    catch (error) { console.log(error.code); process.exitCode = 9; }
  `;
  const started = performance.now();
  const marker = join(work, 'stall-entered');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, input, output], {
    env: { ...process.env, PATH: `${work}:${realPath}`, TMPDIR: temporaryRoot, BOBU_D2_STALL_MARKER: marker },
    timeout: 5000, killSignal: 'SIGKILL', encoding: 'utf8',
  });
  assert.ifError(child.error);
  assert.equal(child.status, 9, child.stderr);
  assert.equal(child.stdout.trim(), 'TIMEOUT');
  assert.ok(performance.now() - started < 5000);
  assert.equal(readFileSync(marker).length, 0);
  assert.deepEqual(readdirSync(output), []);
  assert.deepEqual(readdirSync(temporaryRoot), []);
});

test('existing candidate files are never overwritten', t => {
  const { input, output } = workspace(t);
  const existing = join(output, 'creative-512.webp');
  writeFileSync(input, syntheticPng(400, 300, gradient));
  const sentinel = Buffer.from('existing output');
  writeFileSync(existing, sentinel);
  assert.throws(() => encodeLocal(input, output), { code: 'EEXIST' });
  assert.deepEqual(readFileSync(existing), sentinel);
  assert.deepEqual(readdirSync(output), ['creative-512.webp']);
});
