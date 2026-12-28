import test from 'node:test';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

test('profile migration and RPC acceptance in disposable PostgreSQL', async () => {
  const db = new PGlite('memory://');
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
  try {
    const [setup, migration, checks] = read('local.sql')
      .replace(/^\\set ON_ERROR_STOP on$/m, '')
      .split(/^\\ir (.+)$/m);
    for (const sql of [setup, read(migration), checks]) await db.exec(sql);
  } finally {
    await db.close();
  }
});
