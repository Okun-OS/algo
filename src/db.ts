import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { sha256 } from './util/canonical.js';

// int8 und numeric als Zahl liefern (Zähler, Beträge im sicheren Zahlenbereich).
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));
// date als 'YYYY-MM-DD' belassen (keine Zeitzonenverschiebung).
pg.types.setTypeParser(1082, (v) => v);

export interface Queryable {
  query<T extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params?: unknown[],
  ): Promise<pg.QueryResult<T>>;
}

export class Db implements Queryable {
  readonly pool: pg.Pool;

  constructor(connectionString: string, max = 10) {
    this.pool = new pg.Pool({ connectionString, max });
  }

  query<T extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params?: unknown[],
  ): Promise<pg.QueryResult<T>> {
    return this.pool.query<T>(text, params);
  }

  async tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      const result = await fn(client);
      await client.query('commit');
      return result;
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export async function many<T extends pg.QueryResultRow>(
  q: Queryable,
  text: string,
  params?: unknown[],
): Promise<T[]> {
  return (await q.query<T>(text, params)).rows;
}

export async function maybeOne<T extends pg.QueryResultRow>(
  q: Queryable,
  text: string,
  params?: unknown[],
): Promise<T | undefined> {
  return (await q.query<T>(text, params)).rows[0];
}

export async function one<T extends pg.QueryResultRow>(
  q: Queryable,
  text: string,
  params?: unknown[],
): Promise<T> {
  const row = (await q.query<T>(text, params)).rows[0];
  if (!row) throw new Error('Erwartete Zeile nicht gefunden');
  return row;
}

export const MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'migrations',
);

/**
 * Wendet ausstehende Migrationen in Namensreihenfolge an, jede in einer Transaktion.
 * Eine bereits angewandte Migration darf nicht mehr verändert werden (Prüfsumme).
 */
export async function migrate(db: Db, dir: string = MIGRATIONS_DIR): Promise<string[]> {
  await db.query(`create table if not exists schema_migration (
    name text primary key, checksum text not null, applied_at timestamptz not null default now())`);
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const applied: string[] = [];
  for (const file of files) {
    const sql = await readFile(path.join(dir, file), 'utf8');
    const checksum = sha256(sql);
    await db.tx(async (q) => {
      // Sperre, damit zwei startende Instanzen nicht gleichzeitig migrieren.
      await q.query('select pg_advisory_xact_lock(727274)');
      const existing = await maybeOne<{ checksum: string }>(
        q,
        'select checksum from schema_migration where name = $1',
        [file],
      );
      if (existing) {
        if (existing.checksum !== checksum) {
          throw new Error(`Migration ${file} wurde nach dem Anwenden verändert.`);
        }
        return;
      }
      await q.query(sql);
      await q.query('insert into schema_migration (name, checksum) values ($1, $2)', [
        file,
        checksum,
      ]);
      applied.push(file);
    });
  }
  return applied;
}
