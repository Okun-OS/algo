import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { Db, migrate } from '../../src/db.js';

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://okun:okun@127.0.0.1:5432/okun_test';

export interface TestDb {
  db: Db;
  url: string;
  schema: string;
  drop(): Promise<void>;
}

/** Legt ein eigenes Schema mit allen Migrationen an; jede Testdatei arbeitet isoliert. */
export async function createTestDb(): Promise<TestDb> {
  const schema = `t_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: TEST_DATABASE_URL });
  await admin.connect();
  await admin.query(`create schema ${schema}`);
  await admin.end();
  const url = new URL(TEST_DATABASE_URL);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const db = new Db(url.toString(), 5);
  await migrate(db);
  return {
    db,
    url: url.toString(),
    schema,
    async drop() {
      await db.close();
      const c = new pg.Client({ connectionString: TEST_DATABASE_URL });
      await c.connect();
      await c.query(`drop schema ${schema} cascade`);
      await c.end();
    },
  };
}
