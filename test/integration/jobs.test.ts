import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PermanentJobError, Worker, enqueue } from '../../src/jobs.js';
import { createLogger } from '../../src/util/log.js';
import { type TestDb, createTestDb } from '../helpers/db.js';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});

const status = async (id: number) => (await t.db.query<{ status: string; attempts: number; last_error: string | null }>('select status, attempts, last_error from job where id = $1', [id])).rows[0]!;

describe('Warteschlange', () => {
  it('führt Aufgaben aus und vermeidet Doppelungen', async () => {
    const worker = new Worker(t.db, createLogger('silent'));
    const seen: unknown[] = [];
    worker.register('test.ok', async (payload) => {
      seen.push(payload.n);
    });
    const a = await enqueue(t.db, 'test.ok', { n: 1 }, { dedupeKey: 'einmal' });
    const b = await enqueue(t.db, 'test.ok', { n: 2 }, { dedupeKey: 'einmal' });
    expect(a).toBeTypeOf('number');
    expect(b).toBeUndefined();
    expect(await worker.drain()).toBe(1);
    expect(seen).toEqual([1]);
    expect((await status(a!)).status).toBe('done');
    // Nach Abschluss darf derselbe Schlüssel wieder eingereiht werden.
    expect(await enqueue(t.db, 'test.ok', { n: 3 }, { dedupeKey: 'einmal' })).toBeTypeOf('number');
    await worker.drain();
  });

  it('wiederholt fehlgeschlagene Aufgaben mit Wartezeit und gibt nach dem Höchstwert auf', async () => {
    const worker = new Worker(t.db, createLogger('silent'));
    let calls = 0;
    worker.register('test.fail', async () => {
      calls += 1;
      throw new Error('vorübergehend');
    });
    const id = (await enqueue(t.db, 'test.fail', {}, { maxAttempts: 2 }))!;
    await worker.runOnce();
    expect(await status(id)).toMatchObject({ status: 'queued', attempts: 1, last_error: 'vorübergehend' });
    expect(await worker.runOnce()).toBe(false); // Wartezeit läuft
    await t.db.query('update job set run_at = now() where id = $1', [id]);
    await worker.runOnce();
    expect(await status(id)).toMatchObject({ status: 'dead', attempts: 2 });
    expect(calls).toBe(2);
  });

  it('wiederholt dauerhafte Fehler nicht', async () => {
    const worker = new Worker(t.db, createLogger('silent'));
    worker.register('test.permanent', async () => {
      throw new PermanentJobError('ungültig');
    });
    const id = (await enqueue(t.db, 'test.permanent'))!;
    await worker.runOnce();
    expect(await status(id)).toMatchObject({ status: 'dead', attempts: 1 });
  });

  it('übernimmt Aufgaben eines abgestürzten Prozesses nach Ablauf der Reservierung', async () => {
    const id = (await enqueue(t.db, 'test.crash', { n: 1 }))!;
    await t.db.query(`update job set status = 'running', attempts = 1, locked_by = 'tot', locked_until = now() - interval '1 second' where id = $1`, [id]);
    const worker = new Worker(t.db, createLogger('silent'));
    let ran = false;
    worker.register('test.crash', async () => {
      ran = true;
    });
    expect(await worker.runOnce()).toBe(true);
    expect(ran).toBe(true);
    expect(await status(id)).toMatchObject({ status: 'done', attempts: 2 });
  });
  it('verliert keinen Weckruf: wartende Jobs werden vorgezogen, laufende danach erneut ausgeführt', async () => {
    const worker = new Worker(t.db, createLogger('silent'));
    let runs = 0;
    worker.register('test.wake', async () => {
      runs += 1;
      // Während der Ausführung trifft ein Weckruf mit demselben Schlüssel ein.
      if (runs === 1) expect(await enqueue(t.db, 'test.wake', {}, { dedupeKey: 'wecken' })).toBeUndefined();
    });
    const id = (await enqueue(t.db, 'test.wake', {}, { dedupeKey: 'wecken', runAt: new Date(Date.now() + 3_600_000) }))!;
    expect(await worker.runOnce()).toBe(false);
    // Ein sofortiger Weckruf zieht den wartenden Job vor.
    expect(await enqueue(t.db, 'test.wake', {}, { dedupeKey: 'wecken' })).toBeUndefined();
    expect(await worker.drain()).toBe(2);
    expect(runs).toBe(2);
    expect((await status(id)).status).toBe('done');
  });
});
