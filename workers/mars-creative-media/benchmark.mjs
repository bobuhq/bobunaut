import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { crc32, deflateSync } from 'node:zlib';
import { encodeLocal, MAX_INPUT_BYTES } from './encode.mjs';

export function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}

export function syntheticPng(width, height, pixel, extraChunks = []) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const stride = 1 + width * 4;
  const raster = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      pixel(raster, y * stride + 1 + x * 4, x, y, width, height);
    }
  }
  // Apply the PNG Sub filter to keep the gradient fixtures compact.
  for (let y = 0; y < height; y++) {
    const start = y * stride;
    raster[start] = 1;
    for (let p = start + stride - 1; p > start + 4; p--) raster[p] -= raster[p - 4];
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', header), ...extraChunks,
    pngChunk('IDAT', deflateSync(raster)), pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function color(raster, at, r, g, b, a = 255) {
  raster[at] = r;
  raster[at + 1] = g;
  raster[at + 2] = b;
  raster[at + 3] = a;
}

export function gradient(raster, at, x, y, width, height) {
  const u = x / width;
  const v = y / height;
  const hill = 0.55 + 0.12 * Math.sin(u * 11) + 0.04 * Math.sin(u * 25);
  const sun = Math.max(0, 1 - 9 * Math.hypot(u - 0.72, v - 0.25));
  const grain = ((x * 13 + y * 17 + (x ^ y) * 7) & 15) / 3;
  if (v < hill) color(raster, at, 35 + 98 * v + 135 * sun + grain, 75 + 97 * v + 91 * sun, 146 + 62 * v);
  else color(raster, at, 45 + 60 * v + grain, 70 + 85 * (1 - v) + grain, 45 + 41 * u);
}

export function transparent(raster, at, x, y, width, height) {
  const distance = Math.hypot(x / width - 0.5, y / height - 0.5);
  const alpha = Math.round(255 * Math.max(0, Math.min(1, (0.4 - distance) * 8)));
  color(raster, at, 42 + x % 56, 160 + y % 70, 220, alpha);
}

const GLYPHS = {
  M: [17, 27, 21, 21, 17, 17, 17], A: [14, 17, 17, 31, 17, 17, 17],
  R: [30, 17, 17, 30, 20, 18, 17], S: [15, 16, 16, 14, 1, 1, 30],
};

function graphic(raster, at, x, y, width) {
  const ring = Math.abs(Math.hypot(x - width / 2, y - 120) - 62) < 5;
  const column = Math.floor((x % 120) / 3);
  const row = Math.floor((y % 33) / 3);
  const letter = GLYPHS['MARS'[Math.floor(column / 6)]];
  const ink = ring || (y > 210 && column % 6 < 5 && letter?.[row] & (16 >> (column % 6)));
  if (ink) color(raster, at, 243, 240, 106);
  else color(raster, at, 22, 38 + Math.floor(x * 28 / width), 95);
}

function benchmark() {
  const work = mkdtempSync('/private/tmp/bobu-d2-benchmark-');
  try {
    const fixtures = [
      ['fine-text-and-logo', 900, 600, graphic],
      ['photographic-gradient', 1200, 800, gradient],
      ['transparent', 750, 600, transparent],
      ['wide', 1600, 200, gradient],
      ['tall', 200, 1600, gradient],
      ['small', 12, 9, (raster, at) => color(raster, at, 0, 0, 0, 0)],
      ['large-valid', 4000, 4000, graphic],
      ['invalid-signature', Buffer.from('synthetic invalid image'), 'UNSUPPORTED_FORMAT'],
      ['oversized-bytes', Buffer.alloc(MAX_INPUT_BYTES + 1), 'INPUT_TOO_LARGE'],
      ['oversized-axis', 8193, 1, graphic, 'IMAGE_LIMIT'],
    ];
    const measurements = [];
    for (const [name, width, height, pixel, expected] of fixtures) {
      const expectedError = expected ?? (Buffer.isBuffer(width) ? height : null);
      const input = join(work, `${name}.png`);
      const output = join(work, name);
      mkdirSync(output, { mode: 0o700 });
      const bytes = Buffer.isBuffer(width) ? width : syntheticPng(width, height, pixel);
      writeFileSync(input, bytes);
      const started = performance.now();
      let result;
      try {
        result = encodeLocal(input, output);
      } catch (error) {
        if (!expectedError || error.code !== expectedError) throw error;
        measurements.push({ name, elapsedMs: performance.now() - started,
          sourceBytes: bytes.length, rejected: error.code });
        continue;
      }
      if (expectedError) throw new Error(`${name} unexpectedly accepted`);
      measurements.push({
        name, elapsedMs: performance.now() - started,
        source: result.source, encoder: result.encoder, policyVersion: result.policyVersion,
        outputs: result.outputs.map(({ path, ...metadata }) => metadata),
      });
    }
    const report = join(work, 'benchmark.json');
    writeFileSync(report, JSON.stringify(measurements, null, 2));
    process.stdout.write(readFileSync(report));
    process.stdout.write('\n');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) benchmark();
