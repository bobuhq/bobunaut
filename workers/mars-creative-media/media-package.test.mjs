import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync
} from 'node:fs';

import { join } from 'node:path';

import {
  syntheticPng,
  gradient
} from './benchmark.mjs';

import {
  createMediaPackage,
  verifyMediaPackage
} from './media-package.mjs';

function fixture(t) {
  const root = mkdtempSync(
    '/private/tmp/bobu-d3-test-'
  );

  t.after(() => rmSync(root, {
    recursive: true,
    force: true
  }));

  const input = join(root, 'source.png');
  const output = join(root, 'packages');

  mkdirSync(output);

  const source = syntheticPng(
    1200,
    800,
    gradient
  );

  writeFileSync(input, source);

  return {
    root,
    input,
    output,
    source
  };
}

test('creates verified local package without approval', t => {
  const f = fixture(t);

  const result = createMediaPackage(
    f.input,
    f.output
  );

  const manifest = verifyMediaPackage(
    result.directory
  );

  assert.equal(
    manifest.productionApproved,
    false
  );

  assert.equal(manifest.variants.length, 2);

  assert.deepEqual(
    readFileSync(f.input),
    f.source
  );
});

test('rejects modified original bytes', t => {
  const f = fixture(t);

  const result = createMediaPackage(
    f.input,
    f.output
  );

  const path = join(
    result.directory,
    'original.bin'
  );

  const bytes = readFileSync(path);

  bytes[bytes.length - 1] ^= 1;

  writeFileSync(path, bytes);

  assert.throws(
    () => verifyMediaPackage(result.directory),
    /MEDIA_HASH_MISMATCH/
  );
});

test('rejects modified derivative bytes', t => {
  const f = fixture(t);

  const result = createMediaPackage(
    f.input,
    f.output
  );

  const variant = result.manifest.variants.find(
    item => item.outcome === 'optimized'
  );

  assert.ok(variant);

  const path = join(
    result.directory,
    variant.file
  );

  const bytes = readFileSync(path);

  bytes[bytes.length - 1] ^= 1;

  writeFileSync(path, bytes);

  assert.throws(
    () => verifyMediaPackage(result.directory),
    /MEDIA_HASH_MISMATCH/
  );
});

test('failed processing leaves no package', t => {
  const f = fixture(t);

  writeFileSync(f.input, 'invalid image');

  assert.throws(
    () => createMediaPackage(f.input, f.output)
  );

  assert.deepEqual(
    readdirSync(f.output),
    []
  );
});

test('separate jobs cannot overwrite each other', t => {
  const f = fixture(t);

  const first = createMediaPackage(
    f.input,
    f.output
  );

  const second = createMediaPackage(
    f.input,
    f.output
  );

  assert.notEqual(
    first.directory,
    second.directory
  );

  assert.deepEqual(
    verifyMediaPackage(first.directory),
    verifyMediaPackage(second.directory)
  );
});

test('rejects symbolic link inputs', t => {
  const f = fixture(t);

  const link = join(f.root, 'link.png');

  symlinkSync(f.input, link);

  assert.throws(
    () => createMediaPackage(link, f.output)
  );

  assert.deepEqual(
    readdirSync(f.output),
    []
  );
});

test('rejects forged production approval', t => {
  const f = fixture(t);

  const result = createMediaPackage(
    f.input,
    f.output
  );

  const manifest = result.manifest;

  manifest.productionApproved = true;

  writeFileSync(
    join(result.directory, 'manifest.json'),
    JSON.stringify(manifest)
  );

  assert.throws(
    () => verifyMediaPackage(result.directory),
    /INVALID_PACKAGE_STATE/
  );
});
