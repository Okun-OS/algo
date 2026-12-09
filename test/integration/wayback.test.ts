import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { evaluateAll, getEvaluation } from '../../src/radar/pipeline.js';
import { WaybackClient, backfillSource, captureDate, selectCaptures } from '../../src/radar/wayback.js';
import { type TestDb, createTestDb } from '../helpers/db.js';
import { FILLER, TestServer } from '../helpers/http.js';
import { addProvider, testRadar } from '../helpers/radar.js';

let t: TestDb;
let archive: TestServer;
let live: TestServer;
const NOW = new Date('2026-12-01T00:00:00Z');

/** Archivbestand: Jahr → Anzahl der Anbieter (von 12), die Chatbots nennen. */
const HISTORY: Record<string, number> = { '2021': 1, '2022': 3, '2023': 8, '2024': 9, '2025': 9, '2026': 4 };

function client(extra: { cdx?: boolean } = {}): WaybackClient {
  return new WaybackClient({
    userAgent: 'radar-test/1.0',
    minDelayMs: 0,
    cdxUrl: extra.cdx === false ? `${archive.url}/cdx-defekt` : `${archive.url}/cdx`,
    availabilityUrl: `${archive.url}/available`,
    replayBase: `${archive.url}/web`,
  });
}

beforeAll(async () => {
  t = await createTestDb();
  archive = await new TestServer().start();
  live = await new TestServer().start();
  archive.set('/cdx-defekt', { status: 500, body: 'kaputt' });
  const cdx = new Map<string, string>();
  for (let i = 0; i < 12; i += 1) {
    const original = `${live.url}/p${i}/`;
    await addProvider(t.db, `w${String(i).padStart(2, '0')}.example`, ['ki'], [{ url: original, role: 'home' }], new Date('2026-06-01T00:00:00Z'));
    const rows: string[][] = [['timestamp', 'original']];
    for (const [year, n] of Object.entries(HISTORY)) {
      for (const month of ['03', '09']) {
        const ts = `${year}${month}15120000`;
        rows.push([ts, original]);
        archive.page(`/web/${ts}id_/${original}`, `<p>Softwareentwicklung ${year}/${month}.${i < n ? ' Wir bauen Chatbots.' : ''}</p>${FILLER}`);
      }
    }
    cdx.set(original, JSON.stringify(rows));
  }
  archive.set('/cdx', (req) => {
    const url = new URL(req.url!, archive.url).searchParams.get('url')!;
    return { headers: { 'content-type': 'application/json' }, body: cdx.get(url) ?? '' };
  });
  archive.set('/available', (req) => {
    const q = new URL(req.url!, archive.url).searchParams;
    const target = q.get('timestamp')!;
    const year = target.slice(0, 4);
    const ts = `${year}${target.slice(4, 6) >= '09' ? '09' : '03'}15120000`;
    const available = year in HISTORY && ts <= target;
    return {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ archived_snapshots: available ? { closest: { available: true, status: '200', timestamp: ts, url: `http://web.archive.org/web/${ts}/${q.get('url')}` } } : {} }),
    };
  });
});
afterAll(async () => {
  await archive.stop();
  await live.stop();
  await t.drop();
});

describe('Auswahl von Archivkopien', () => {
  it('wählt je Zieltermin die letzte Aufnahme davor', () => {
    const captures = ['20240115000000', '20240620000000', '20250110000000'].map((timestamp) => ({ timestamp, original: 'x' }));
    const at = (iso: string, maxAgeDays = 365) => ({ at: new Date(iso), maxAgeDays });
    const picked = selectCaptures(captures, [at('2024-07-01T00:00:00Z'), at('2025-01-01T00:00:00Z'), at('2023-01-01T00:00:00Z')]);
    expect(picked.map((c) => c.timestamp)).toEqual(['20240620000000']);
    // Eine Aufnahme, die älter ist als das zulässige Alter, belegt den Zieltermin nicht.
    expect(selectCaptures(captures, [at('2025-01-01T00:00:00Z', 90)])).toEqual([]);
    expect(captureDate('20240620153000').toISOString()).toBe('2024-06-20T15:30:00.000Z');
  });
});

describe('Historie aus dem Internet Archive', () => {
  it('speichert Archivkopien als Prüfungen zum Aufnahmezeitpunkt', async () => {
    const radar = await testRadar(t.db, { now: () => NOW });
    const sources = await t.db.query<{ id: string }>('select id from source order by locator');
    for (const s of sources.rows) {
      const res = await backfillSource({ ...radar, wayback: client() }, s.id, { now: NOW });
      expect(res.status).toBe('ok');
      expect(res.stored).toBeGreaterThanOrEqual(10);
      expect(res.failed).toBe(0);
    }
    const runs = await t.db.query<{ origin: string; status: string; checked_at: Date; available_at: Date }>(
      `select origin, status, checked_at, available_at from fetch_run where source_id = $1 order by checked_at`,
      [sources.rows[0]!.id],
    );
    expect(runs.rows.every((r) => r.origin === 'wayback' && r.status === 'ok')).toBe(true);
    expect(runs.rows.every((r) => r.checked_at.getTime() === r.available_at.getTime())).toBe(true);
    expect(runs.rows[0]!.checked_at.toISOString()).toBe('2021-03-15T12:00:00.000Z');
  });

  it('ist wiederholbar, ohne Aufnahmen doppelt zu speichern', async () => {
    const radar = await testRadar(t.db, { now: () => NOW });
    const source = (await t.db.query<{ id: string }>('select id from source order by locator limit 1')).rows[0]!;
    const before = (await t.db.query('select count(*) as n from fetch_run')).rows[0];
    const again = await backfillSource({ ...radar, wayback: client() }, source.id, { now: NOW });
    expect(again.stored).toBe(0);
    expect(again.alreadyStored).toBe(again.available);
    expect((await t.db.query('select count(*) as n from fetch_run')).rows[0]).toEqual(before);
  });

  it('weicht bei gestörter CDX-Schnittstelle auf die Verfügbarkeitsabfrage aus', async () => {
    const radar = await testRadar(t.db, { now: () => NOW });
    const source = (await t.db.query<{ id: string }>('select id from source order by locator limit 1')).rows[0]!;
    const res = await backfillSource({ ...radar, wayback: client({ cdx: false }) }, source.id, { now: NOW });
    expect(res.status).toBe('ok');
    expect(res.available).toBeGreaterThanOrEqual(10);
    expect(res.stored).toBe(0);
  });

  it('respektiert Vorbehalte des Seitenbetreibers auch für Archivkopien', async () => {
    const blocked = await new TestServer().start();
    try {
      blocked.set('/robots.txt', { headers: { 'content-type': 'text/plain' }, body: 'User-agent: *\nDisallow: /' });
      const radar = await testRadar(t.db, { now: () => NOW });
      const p = await t.db.query<{ id: string }>(`insert into provider (name, domain, status, discovered_via) values ('z', 'z.example', 'ignored', 'test') returning id`);
      const s = await t.db.query<{ id: string }>(`insert into source (kind, role, provider_id, locator) values ('web_page', 'home', $1, $2) returning id`, [p.rows[0]!.id, `${blocked.url}/`]);
      const res = await backfillSource({ ...radar, wayback: client() }, s.rows[0]!.id, { now: NOW });
      expect(res.status).toBe('nicht_erlaubt');
      expect(res.stored).toBe(0);
    } finally {
      await blocked.stop();
    }
  });

  it('liefert Zeitreihe, Höchststand und Vergleichsfälle für die Bewertung', async () => {
    // Der heutige Stand kommt aus dem Live-Abruf, die Vorperiode und die Zeitreihe aus dem Archiv.
    const { collectSource } = await import('../../src/radar/collect.js');
    const fetching = await testRadar(t.db, { now: () => new Date('2026-11-25T09:00:00Z') });
    const sources = await t.db.query<{ id: string; locator: string }>(`select s.id, s.locator from source s join provider p on p.id = s.provider_id where p.status = 'watched' order by s.locator`);
    for (const s of sources.rows) {
      const i = Number(new URL(s.locator).pathname.replace(/\D/g, ''));
      live.page(`/p${i}/`, `<p>Softwareentwicklung heute.${i < 4 ? ' Wir bauen Chatbots.' : ''}</p>${FILLER}`);
      expect((await collectSource(fetching, s.id)).status).toBe('ok');
    }
    const radar = await testRadar(t.db);
    await evaluateAll(radar, { asOf: NOW, trigger: 'historie', features: ['ki-chatbot', 'individualsoftware'], segments: ['ki'] });
    const id = (await t.db.query<{ id: string }>(`select id from evaluation where feature_key = 'ki-chatbot' and segment = 'ki' order by created_at desc limit 1`)).rows[0]!.id;
    const e = (await getEvaluation(t.db, id))!;
    expect(e.inputs.market.series.length).toBeGreaterThanOrEqual(10);
    expect(e.inputs.market.series.every((s) => s.nenner === 12)).toBe(true);
    // Die Anbieter wurden erst 2026 in die Beobachtung aufgenommen: Die Reihe beruht auf der heutigen Liste.
    expect(e.inputs.market.seriesUsesCurrentProviderList).toBe(true);
    expect(e.result.verbreitung.hoechststand?.anteil).toBe(0.75);
    expect(e.result.verbreitung).toMatchObject({ zaehler: 4, nenner: 12, phase: 'rueckgang' });
    // Vorperiode aus dem Archiv (Aufnahme vom 15. August 2026 fehlt, also 15. März zu alt): keine Angabe statt einer Schätzung.
    expect(e.result.verbreitung.vorperiode.nenner).toBe(0);
    expect(e.result.verbreitung.trendGrundlage).toBe('zeitreihe');
    expect(e.result.verbreitung.trend).toBe('fallend');
    expect(e.result.unsicherheiten.join(' ')).toContain('Auswahlverzerrung');
    // Für ein anderes Merkmal dient die Chatbot-Reihe als historischer Vergleichsfall aus der eigenen Branche.
    const other = (await t.db.query<{ id: string }>(`select id from evaluation where feature_key = 'individualsoftware' and segment = 'ki' order by created_at desc limit 1`)).rows[0]!.id;
    const o = (await getEvaluation(t.db, other))!;
    const analog = o.result.zeitfenster.vergleichsfaelle.find((v) => v.key === 'ki-chatbot');
    expect(analog).toMatchObject({ grundlage: 'archiv', eigeneBranche: true });
  });
});
