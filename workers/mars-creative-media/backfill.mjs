import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeLocal } from './encode.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const limit = 100;

export function planBackfill(catalogBytes, { cursor, batchSize = limit, originalsDirectory } = {}) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > limit) throw Error('INVALID_BATCH_SIZE');
  const fingerprint = sha(catalogBytes);
  const catalog = JSON.parse(catalogBytes);
  if (!Array.isArray(catalog.mappings) || catalog.mappings.length > 10_000) throw Error('INVALID_CATALOG');
  const match = cursor && /^([a-f0-9]{64}):([0-9]{1,5})$/.exec(cursor);
  if (cursor && (!match || match[1] !== fingerprint)) throw Error('CATALOG_CHANGED');
  const offset = match ? Number(match[2]) : 0;
  if (offset > catalog.mappings.length) throw Error('INVALID_CURSOR');
  const classify = (row) => {
    if (row.active === false || row.revoked === true) return 'inactive or revoked';
    if (row.ambiguous === true || row.rejected === true ||
        catalog.mappings.some(other => other !== row && other.objectPath === row.objectPath &&
          other.sourceSha256 !== row.sourceSha256)) return 'ambiguous history';
    if (!row.objectPath || !/^[a-f0-9]{64}$/.test(row.sourceSha256)) return 'invalid source';
    if (row.observedSourceSha256 && row.observedSourceSha256 !== row.sourceSha256) return 'changed source';
    if (originalsDirectory) {
      const work = mkdtempSync(join(tmpdir(), 'b50-backfill-'));
      try {
        const result = encodeLocal(join(originalsDirectory, row.sourceSha256), work, { globeOnly: true });
        if (row.sourceSha256 !== result.source.sha256) return 'changed source';
      } catch {
        return 'invalid source';
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    }
    // Offline evidence is advisory. Trusted approval is only granted by the administrator RPC.
    return row.active === true && row.approvedSourceSha256 === row.sourceSha256 && originalsDirectory
      ? 'eligible for verified processing' : 'approval evidence missing';
  };
  const rows = catalog.mappings.slice(offset, offset + batchSize).map((row, index) => ({
    index: offset + index, result: classify(row),
  }));
  const next = offset + rows.length;
  return { dryRun: true, rows, nextCursor: next < catalog.mappings.length ? `${fingerprint}:${next}` : null };
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
  try {
    const [catalog, batch, cursor, originalsDirectory] = process.argv.slice(2);
    if (!catalog) throw Error('USAGE: backfill.mjs CATALOG [BATCH] [CURSOR] [ORIGINALS_DIRECTORY]');
    const stat = await import('node:fs').then(fs => fs.statSync(catalog));
    if (stat.size > 4 * 1024 * 1024) throw Error('CATALOG_SIZE_LIMIT');
    console.log(JSON.stringify(planBackfill(readFileSync(catalog), {
      batchSize: batch ? Number(batch) : undefined, cursor: cursor || undefined, originalsDirectory,
    })));
  } catch (error) {
    console.error(error.code ?? error.message);
    process.exitCode = 1;
  }
}
