import {
  constants,
  openSync,
  closeSync,
  fstatSync,
  readSync,
  readFileSync,
  writeFileSync,
  mkdtempSync,
  rmSync,
  renameSync,
  readdirSync,
  lstatSync
} from 'node:fs';

import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { encodeLocal } from './encode.mjs';

const MAX_BYTES = 5 * 1024 * 1024;

const POLICY = 'bobu-media-package-v1';

const sha256 = bytes =>
  createHash('sha256').update(bytes).digest('hex');

function requireValid(condition, message) {
  if (!condition) throw new Error(message);
}

function readBounded(path) {
  const fd = openSync(
    path,
    constants.O_RDONLY |
    constants.O_NOFOLLOW |
    constants.O_NONBLOCK
  );

  try {
    const stat = fstatSync(fd);

    requireValid(
      stat.isFile() &&
      stat.size > 0 &&
      stat.size <= MAX_BYTES,
      'INVALID_FILE_SIZE'
    );

    const bytes = Buffer.alloc(stat.size);

    let offset = 0;

    while (offset < bytes.length) {
      const count = readSync(
        fd,
        bytes,
        offset,
        bytes.length - offset,
        offset
      );

      requireValid(count > 0, 'SOURCE_CHANGED');
      offset += count;
    }

    const extra = Buffer.alloc(1);

    requireValid(
      readSync(fd, extra, 0, 1, offset) === 0,
      'SOURCE_CHANGED'
    );

    return bytes;
  } finally {
    closeSync(fd);
  }
}

function verifyBytes(path, expected) {
  const bytes = readBounded(path);

  requireValid(
    bytes.length === expected.bytes,
    'MEDIA_SIZE_MISMATCH'
  );

  requireValid(
    sha256(bytes) === expected.sha256,
    'MEDIA_HASH_MISMATCH'
  );

  return bytes;
}

export function verifyMediaPackage(directory) {
  const root = resolve(directory);

  const manifestPath = join(root, 'manifest.json');

  const manifest = JSON.parse(
    readBounded(manifestPath).toString('utf8')
  );

  requireValid(
    manifest.policy === POLICY &&
    manifest.state === 'local_verified' &&
    manifest.productionApproved === false,
    'INVALID_PACKAGE_STATE'
  );

  requireValid(
    manifest.source.file === 'original.bin',
    'INVALID_SOURCE_PATH'
  );

  verifyBytes(
    join(root, 'original.bin'),
    manifest.source
  );

  requireValid(
    Array.isArray(manifest.variants) &&
    manifest.variants.length === 2,
    'INVALID_VARIANT_COUNT'
  );

  const allowed = new Set([
    'original.bin',
    'manifest.json'
  ]);

  for (const box of [256, 512]) {
    const matches = manifest.variants.filter(
      variant => variant.box === box
    );

    requireValid(
      matches.length === 1,
      'INVALID_VARIANT_PROFILE'
    );

    const variant = matches[0];

    if (variant.outcome === 'use_source') {
      requireValid(
        variant.file === 'original.bin' &&
        variant.sha256 === manifest.source.sha256 &&
        variant.bytes === manifest.source.bytes,
        'INVALID_SOURCE_FALLBACK'
      );

      continue;
    }

    const filename = `creative-${box}.webp`;

    requireValid(
      variant.outcome === 'optimized' &&
      variant.file === filename &&
      variant.width > 0 &&
      variant.height > 0 &&
      variant.width <= box &&
      variant.height <= box &&
      variant.bytes < manifest.source.bytes,
      'INVALID_OPTIMIZED_VARIANT'
    );

    const bytes = verifyBytes(
      join(root, filename),
      variant
    );

    requireValid(
      bytes.length >= 12 &&
      bytes.toString('ascii', 0, 4) === 'RIFF' &&
      bytes.toString('ascii', 8, 12) === 'WEBP',
      'INVALID_WEBP_SIGNATURE'
    );

    allowed.add(filename);
  }

  const files = readdirSync(root);

  requireValid(
    files.length === allowed.size &&
    files.every(file => allowed.has(file)),
    'UNEXPECTED_PACKAGE_CONTENT'
  );

  return manifest;
}

export function createMediaPackage(
  inputPath,
  outputRoot
) {
  const root = resolve(outputRoot);

  requireValid(
    lstatSync(root).isDirectory(),
    'INVALID_OUTPUT_ROOT'
  );

  const source = readBounded(inputPath);

  const directory = mkdtempSync(
    join(root, 'media-')
  );

  try {
    const original = join(
      directory,
      'original.bin'
    );

    writeFileSync(original, source, {
      mode: 0o600,
      flag: 'wx'
    });

    const result = encodeLocal(
      original,
      directory
    );

    requireValid(
      result.source.sha256 === sha256(source) &&
      result.source.bytes === source.length,
      'ENCODER_SOURCE_MISMATCH'
    );

    const variants = result.outputs.map(item => {
      requireValid(
        item.outcome === 'optimized' ||
        item.outcome === 'use_source',
        'UNKNOWN_ENCODER_OUTCOME'
      );

      const optimized =
        item.outcome === 'optimized';

      return {
        box: item.box,
        quality: item.quality,
        outcome: item.outcome,
        file: optimized
          ? `creative-${item.box}.webp`
          : 'original.bin',
        width: optimized
          ? item.width
          : result.source.orientedWidth,
        height: optimized
          ? item.height
          : result.source.orientedHeight,
        bytes: optimized
          ? item.bytes
          : source.length,
        sha256: optimized
          ? item.sha256
          : sha256(source)
      };
    });

    const manifest = {
      policy: POLICY,
      state: 'local_verified',
      productionApproved: false,
      encoderPolicy: result.policyVersion,
      encoder: result.encoder,
      source: {
        file: 'original.bin',
        format: result.source.format,
        width: result.source.orientedWidth,
        height: result.source.orientedHeight,
        bytes: source.length,
        sha256: sha256(source)
      },
      variants
    };

    const pending = join(
      directory,
      'manifest.pending'
    );

    writeFileSync(
      pending,
      JSON.stringify(manifest, null, 2),
      { mode: 0o600, flag: 'wx' }
    );

    renameSync(
      pending,
      join(directory, 'manifest.json')
    );

    verifyMediaPackage(directory);

    return {
      directory,
      manifest
    };
  } catch (error) {
    rmSync(directory, {
      recursive: true,
      force: true
    });

    throw error;
  }
}
