import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, linkSync, lstatSync, mkdtempSync,
  openSync, readFileSync, readSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { crc32, inflateSync } from 'node:zlib';

export const MAX_INPUT_BYTES = 5 * 1024 * 1024;
const MAX_PIXELS = 16_000_000;
const MAX_AXIS = 8192;
const POLICY_VERSION = 'bobu-v3-d2-1';
const MAX_JOB_MS = 20_000;
const PROFILES = [{ box: 256, quality: 55 }, { box: 512, quality: 75 }];
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function requireImage(condition, message = 'Malformed or truncated image') {
  if (!condition) fail('INVALID_IMAGE', message);
}

function dimensions(width, height, channels) {
  if (width < 1 || height < 1 || width > MAX_AXIS || height > MAX_AXIS ||
      width * height > MAX_PIXELS || channels < 1 || channels > 4) {
    fail('IMAGE_LIMIT', 'Image dimensions or channel count exceed policy');
  }
}

function snapshot(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile()) fail('LOCAL_FILE_REQUIRED', 'Expected a regular local file');
    if (before.size > MAX_INPUT_BYTES) fail('INPUT_TOO_LARGE', 'Input exceeds 5 MiB');
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) break;
      offset += count;
    }
    const after = fstatSync(fd, { bigint: true });
    if (offset !== bytes.length || before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      fail('SOURCE_CHANGED', 'Source changed during snapshot');
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function exifOrientation(bytes) {
  if (bytes.subarray(0, 6).equals(Buffer.from('Exif\0\0'))) bytes = bytes.subarray(6);
  const order = bytes.toString('ascii', 0, 2);
  requireImage(bytes.length >= 8 && (order === 'II' || order === 'MM'), 'Invalid EXIF header');
  const u16 = offset => order === 'II' ? bytes.readUInt16LE(offset) : bytes.readUInt16BE(offset);
  const u32 = offset => order === 'II' ? bytes.readUInt32LE(offset) : bytes.readUInt32BE(offset);
  const start = u32(4);
  requireImage(u16(2) === 42 && start >= 8 && start + 2 <= bytes.length, 'Invalid EXIF directory');
  const count = u16(start);
  requireImage(start + 2 + count * 12 + 4 <= bytes.length, 'Truncated EXIF directory');
  for (let i = 0; i < count; i++) {
    const entry = start + 2 + i * 12;
    if (u16(entry) === 0x112) {
      const value = u16(entry + 8);
      requireImage(u16(entry + 2) === 3 && u32(entry + 4) === 1 && value >= 1 && value <= 8,
        'Invalid EXIF orientation');
      return value;
    }
  }
  return 1;
}

function inspectJpeg(bytes) {
  let offset = 2;
  let scan = false;
  let sawScan = false;
  let size;
  let orientation = 1;
  while (offset < bytes.length) {
    if (scan) {
      offset = bytes.indexOf(0xff, offset);
      requireImage(offset !== -1);
    }
    requireImage(bytes[offset++] === 0xff);
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (scan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) continue;
    scan = false;
    if (marker === 0xd9) {
      requireImage(size && sawScan && offset === bytes.length);
      return { format: 'jpeg', ...size, orientation };
    }
    requireImage(marker >= 0xc0 && marker !== 0xd8 && !(marker >= 0xd0 && marker <= 0xd7) &&
      offset + 2 <= bytes.length);
    const length = bytes.readUInt16BE(offset);
    requireImage(length >= 2 && offset + length <= bytes.length);
    const data = bytes.subarray(offset + 2, offset + length);
    const frame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (frame) {
      requireImage(!size && data.length >= 6 && data.length === 6 + 3 * data[5]);
      const width = data.readUInt16BE(3);
      const height = data.readUInt16BE(1);
      dimensions(width, height, data[5]);
      size = { width, height };
    }
    if (marker === 0xe1 && data.subarray(0, 6).equals(Buffer.from('Exif\0\0'))) {
      orientation = exifOrientation(data);
    }
    if (marker === 0xda) {
      requireImage(size && data.length >= 6 && data.length === 4 + 2 * data[0]);
      scan = true;
      sawScan = true;
    }
    offset += length;
  }
  fail('INVALID_IMAGE', 'JPEG is missing its end marker');
}

function checkPngRaster(parts, width, height, bits, interlace) {
  const passes = interlace
    ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]
    : [[0, 0, 1, 1]];
  const rows = passes.map(([x, y, dx, dy]) => {
    const columns = Math.ceil((width - x) / dx);
    const count = Math.ceil((height - y) / dy);
    return columns > 0 && count > 0 ? [1 + Math.ceil(columns * bits / 8), count] : [0, 0];
  });
  const expected = rows.reduce((sum, [stride, count]) => sum + stride * count, 0);
  const compressed = Buffer.concat(parts);
  let decoded;
  try {
    decoded = inflateSync(compressed, { maxOutputLength: expected, info: true });
  } catch {
    fail('INVALID_IMAGE', 'Invalid PNG compressed raster');
  }
  requireImage(decoded.buffer.length === expected && decoded.engine.bytesWritten === compressed.length,
    'Invalid PNG raster length');
  let offset = 0;
  for (const [stride, count] of rows) {
    for (let row = 0; row < count; row++, offset += stride) {
      requireImage(decoded.buffer[offset] <= 4, 'Invalid PNG row filter');
    }
  }
}

function inspectPng(bytes) {
  let size;
  let bits;
  let interlace;
  let orientation = 1;
  let endedData = false;
  let color;
  let paletteEntries = 0;
  let sawTransparency = false;
  const parts = [];
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    requireImage(end <= bytes.length);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    requireImage(/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(bytes.toString('latin1', offset + 4, offset + 8)));
    const data = bytes.subarray(offset + 8, end - 4);
    requireImage(crc32(bytes.subarray(offset + 4, end - 4)) === bytes.readUInt32BE(end - 4),
      'Invalid PNG chunk CRC');
    if (['acTL', 'fcTL', 'fdAT'].includes(type)) fail('ANIMATED_IMAGE', 'APNG is unsupported');
    if (offset === 8) {
      requireImage(type === 'IHDR' && length === 13);
      const width = data.readUInt32BE(0);
      const height = data.readUInt32BE(4);
      const depth = data[8];
      color = data[9];
      const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color];
      const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
      requireImage(depths[color]?.includes(depth) && data[10] === 0 && data[11] === 0 && data[12] <= 1);
      dimensions(width, height, channels);
      size = { width, height };
      bits = depth * channels;
      interlace = data[12];
    } else {
      requireImage(type !== 'IHDR');
    }
    if (/^[A-Z]/.test(type)) requireImage(['IHDR', 'PLTE', 'IDAT', 'IEND'].includes(type));
    if (type === 'PLTE') {
      requireImage(!parts.length && !paletteEntries && !sawTransparency && color !== 0 && color !== 4 &&
        length > 0 && length % 3 === 0 && length <= 3 * (color === 3 ? 2 ** bits : 256));
      paletteEntries = length / 3;
    }
    if (type === 'tRNS') {
      requireImage(!parts.length && !sawTransparency && (
        (color === 0 && length === 2) || (color === 2 && length === 6) ||
        (color === 3 && length > 0 && length <= paletteEntries)));
      sawTransparency = true;
    }
    if (type === 'eXIf') orientation = exifOrientation(data);
    if (type === 'IDAT') {
      requireImage(!endedData && (color !== 3 || paletteEntries > 0));
      parts.push(data);
    } else if (parts.length) {
      endedData = true;
    }
    if (type === 'IEND') {
      requireImage(size && parts.length && length === 0 && end === bytes.length);
      checkPngRaster(parts, size.width, size.height, bits, interlace);
      return { format: 'png', ...size, orientation };
    }
    offset = end;
  }
  fail('INVALID_IMAGE', 'PNG is missing its end chunk');
}

function inspectWebp(bytes, candidate = false) {
  requireImage(bytes.readUInt32LE(4) + 8 === bytes.length);
  let canvas;
  let frame;
  let orientation = 1;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const type = bytes.toString('ascii', offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const end = offset + 8 + length;
    requireImage(end + (length % 2) <= bytes.length);
    if (length % 2) requireImage(bytes[end] === 0);
    const data = bytes.subarray(offset + 8, end);
    if (candidate) requireImage(['VP8X', 'VP8 ', 'VP8L', 'ALPH'].includes(type),
      'Encoded candidate contains unexpected metadata');
    if (type === 'ANIM' || type === 'ANMF') fail('ANIMATED_IMAGE', 'Animated WebP is unsupported');
    if (type === 'VP8X') {
      requireImage(offset === 12 && length === 10);
      if (data[0] & 2) fail('ANIMATED_IMAGE', 'Animated WebP is unsupported');
      canvas = { width: 1 + data.readUIntLE(4, 3), height: 1 + data.readUIntLE(7, 3) };
      dimensions(canvas.width, canvas.height, 4);
    }
    if (type === 'VP8 ' || type === 'VP8L') {
      requireImage(!frame);
      if (type === 'VP8L') {
        requireImage(length >= 5 && data[0] === 0x2f);
        const packed = data.readUInt32LE(1);
        requireImage(packed >>> 29 === 0);
        frame = { width: 1 + (packed & 0x3fff), height: 1 + ((packed >>> 14) & 0x3fff) };
      } else {
        requireImage(length >= 10 && !(data[0] & 1) &&
          data.subarray(3, 6).equals(Buffer.from([0x9d, 0x01, 0x2a])));
        frame = { width: data.readUInt16LE(6) & 0x3fff, height: data.readUInt16LE(8) & 0x3fff };
      }
      dimensions(frame.width, frame.height, 4);
    }
    if (type === 'EXIF') orientation = exifOrientation(data);
    offset = end + (length % 2);
  }
  requireImage(offset === bytes.length && frame &&
    (!canvas || (canvas.width === frame.width && canvas.height === frame.height)));
  return { format: 'webp', ...frame, orientation };
}

function inspect(bytes) {
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return inspectPng(bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return inspectJpeg(bytes);
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' &&
      bytes.toString('ascii', 8, 12) === 'WEBP') return inspectWebp(bytes);
  fail('UNSUPPORTED_FORMAT', 'Expected a JPEG, PNG, or WebP signature');
}

function run(tool, args, deadline, failureCode = 'TOOL_FAILED') {
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0) fail('TIMEOUT', 'Image processing deadline exceeded');
  const child = spawnSync(tool, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: remaining,
    killSignal: 'SIGKILL',
    maxBuffer: 32 * 1024,
    encoding: 'utf8',
  });
  if (child.error?.code === 'ETIMEDOUT') fail('TIMEOUT', 'Image processing deadline exceeded');
  if (child.error?.code === 'ENOENT') fail('TOOL_UNAVAILABLE', `Missing local executable: ${tool}`);
  if (child.error?.code === 'ENOBUFS') fail('TOOL_OUTPUT_LIMIT', `${tool} exceeded its output limit`);
  // FFmpeg emits this range deprecation warning on successfully decoded full-range JPEGs.
  const diagnostics = child.stderr ?? '';
  const stderr = tool === 'ffmpeg'
    ? diagnostics
        .replace(/^\[swscaler @ 0x[\da-f]+\] deprecated pixel format used, make sure you did set range correctly\s*$/gmi, '')
        .replace(/^\[swscaler @ 0x[\da-f]+\] No accelerated colorspace conversion found from yuv420p to rgba\.[ \t]*$/gmi, '')
    : diagnostics;
  if (child.error || child.status !== 0 || stderr.trim()) {
    fail(failureCode, `${tool} failed: ${(child.error?.message || child.stderr.trim() || child.signal || child.status)
      .toString().slice(0, 500)}`);
  }
  return child.stdout.trim();
}

const ORIENT_FILTERS = {
  1: [], 2: ['hflip'], 3: ['hflip', 'vflip'], 4: ['vflip'], 5: ['transpose=clock', 'hflip'],
  6: ['transpose=clock'], 7: ['transpose=clock', 'vflip'], 8: ['transpose=cclock'],
};

function fit(width, height, box) {
  const scale = Math.min(1, box / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

function digest(bytes) {
  return { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

export function verifyGlobeWebp(bytes, width, height) {
  requireImage(bytes.length >= 12 && bytes.length <= 512 * 1024 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP', 'Invalid globe WebP');
  const image = inspectWebp(bytes, true);
  requireImage(image.width === width && image.height === height &&
    width >= 1 && height >= 1 && width <= 256 && height <= 256, 'Invalid globe dimensions');
  return digest(bytes);
}

export function encodeLocal(inputPath, outputDirectory, { timeoutMs = MAX_JOB_MS, globeOnly = false } = {}) {
  const profiles = globeOnly ? PROFILES.slice(0, 1) : PROFILES;
  if (typeof inputPath !== 'string' || typeof outputDirectory !== 'string' ||
      !inputPath || !outputDirectory || [inputPath, outputDirectory].some(path => /^[a-z][a-z0-9+.-]*:/i.test(path))) {
    fail('LOCAL_FILE_REQUIRED', 'Input and output must be local filesystem paths');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_JOB_MS) {
    fail('INVALID_TIMEOUT', `Timeout must be between 1 and ${MAX_JOB_MS} ms`);
  }
  const deadline = performance.now() + timeoutMs;
  const bytes = snapshot(inputPath);
  const image = inspect(bytes);
  const source = { ...image, ...digest(bytes) };
  source.orientedWidth = image.orientation >= 5 ? image.height : image.width;
  source.orientedHeight = image.orientation >= 5 ? image.width : image.height;
  const destinations = profiles.map(({ box }) => resolve(outputDirectory, `creative-${box}.webp`));
  for (const target of destinations) {
    if (lstatSync(target, { throwIfNoEntry: false })) fail('EEXIST', `Output already exists: ${target}`);
  }
  const [version, details] = run('cwebp', ['-version'], deadline).split('\n');
  const work = mkdtempSync(join(tmpdir(), 'bobu-d2-input-'));
  try {
    const staging = mkdtempSync(resolve(outputDirectory, '.bobu-d2-'));
    try {
      let input = join(work, `source.${image.format}`);
      const demuxer = image.format === 'jpeg' ? 'jpeg_pipe' : 'png_pipe';
      writeFileSync(input, bytes, { mode: 0o600, flag: 'wx' });
      if (image.format === 'webp') {
        const png = join(work, 'decoded.png');
        run('dwebp', [input, '-quiet', '-o', png], deadline, 'INVALID_IMAGE');
        input = png;
      }

      const outputs = profiles.map(({ box, quality }, index) => {
        const { width, height } = fit(source.orientedWidth, source.orientedHeight, box);
        const png = join(work, `scaled-${box}.png`);
        const output = join(staging, `creative-${box}.webp`);
        const filters = [...ORIENT_FILTERS[image.orientation], 'format=rgba',
          `scale=${width}:${height}:flags=lanczos`, 'setsar=1'];
        run('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'warning', '-xerror',
          '-threads', '1', '-filter_threads', '1', '-protocol_whitelist', 'file',
          '-err_detect', 'crccheck+bitstream+buffer+explode', '-max_pixels', String(MAX_PIXELS),
          '-noautorotate', '-f', demuxer, '-i', input, '-map', '0:v:0', '-map_metadata', '-1',
          '-vf', filters.join(','), '-frames:v', '1', '-c:v', 'png', '-pix_fmt', 'rgba',
          '-threads', '1', '-f', 'image2', '-update', '1', '-n', png], deadline, 'INVALID_IMAGE');
        run('cwebp', ['-quiet', '-q', String(quality), '-alpha_q', '100', '-metadata', 'none',
          png, '-o', output], deadline);
        const candidate = readFileSync(output);
        requireImage(candidate.length >= 12 && candidate.toString('ascii', 0, 4) === 'RIFF' &&
          candidate.toString('ascii', 8, 12) === 'WEBP', 'Encoded candidate has unexpected format');
        const verified = inspectWebp(candidate, true);
        requireImage(verified.format === 'webp' && verified.width === width && verified.height === height,
          'Encoded candidate has unexpected format or dimensions');
        run('dwebp', [output, '-quiet'], deadline, 'INVALID_OUTPUT');
        if (globeOnly) verifyGlobeWebp(candidate, width, height);
        const optimized = globeOnly || candidate.length < bytes.length;
        return {
          box, quality, width, height, ...digest(candidate),
          compressionRatio: bytes.length / candidate.length,
          sizeReduction: 1 - candidate.length / bytes.length,
          outcome: optimized ? 'optimized' : 'use_source',
          reason: optimized ? null : 'candidate_not_smaller',
          path: optimized ? destinations[index] : null,
        };
      });

      if (performance.now() >= deadline) fail('TIMEOUT', 'Image processing deadline exceeded');
      for (const output of outputs) {
        if (output.path) linkSync(join(staging, `creative-${output.box}.webp`), output.path);
      }
      return { policyVersion: POLICY_VERSION, encoder: { name: 'cwebp', version, details }, source, outputs };
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 4) fail('USAGE', 'Usage: node encode.mjs INPUT OUTPUT_DIRECTORY');
    console.log(JSON.stringify(encodeLocal(process.argv[2], process.argv[3]), null, 2));
  } catch (error) {
    console.error(JSON.stringify({ code: error.code ?? 'ERROR', message: error.message }));
    process.exitCode = 1;
  }
}
