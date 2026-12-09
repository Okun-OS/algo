import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { collectSource } from '../../src/radar/collect.js';
import { type TestDb, createTestDb } from '../helpers/db.js';
import { FILLER, TestServer } from '../helpers/http.js';
import { addProvider, testRadar } from '../helpers/radar.js';

let t: TestDb;
let web: TestServer;

beforeAll(async () => {
  t = await createTestDb();
  web = await new TestServer().start();
});
afterAll(async () => {
  await web.stop();
  await t.drop();
});

const signals = (providerId: string) =>
  t.db.query<{ kind: string; feature_key: string; from_snapshot_id: string; to_snapshot_id: string; detail: Record<string, string> }>(
    'select kind, feature_key, from_snapshot_id, to_snapshot_id, detail from signal where provider_id = $1 order by effective_at, kind, feature_key',
    [providerId],
  );

describe('Erfassung einer Quelle', () => {
  it('speichert Inhaltsversion, Prüfung und Beobachtungen mit Beleg', async () => {
    let clock = new Date('2026-11-01T08:00:00Z');
    const radar = await testRadar(t.db, { now: () => clock });
    web.page('/a/leistungen', `<h1>Leistungen</h1><p>Wir bauen Chatbots für den Kundenservice.</p>${FILLER}`);
    const { providerId, sourceIds } = await addProvider(t.db, 'a.example', ['ki'], [{ url: `${web.url}/a/leistungen`, role: 'offer' }]);

    const first = await collectSource(radar, sourceIds[0]!);
    expect(first).toMatchObject({ status: 'ok', changed: true });
    const obs = await t.db.query<{ feature_key: string; evidence: string }>('select feature_key, evidence from observation where snapshot_id = $1', [first.snapshotId]);
    expect(obs.rows.map((o) => o.feature_key)).toContain('ki-chatbot');
    expect(obs.rows.find((o) => o.feature_key === 'ki-chatbot')!.evidence).toContain('Chatbots für den Kundenservice');

    // Unveränderte Seite: neue Prüfung, keine neue Inhaltsversion.
    clock = new Date('2026-11-02T08:00:00Z');
    const second = await collectSource(radar, sourceIds[0]!);
    expect(second).toMatchObject({ status: 'unchanged', changed: false, snapshotId: first.snapshotId });
    const counts = await t.db.query<{ snapshots: number; checks: number }>(
      `select (select count(*) from snapshot where source_id = $1) as snapshots,
              (select count(*) from fetch_run where source_id = $1 and status in ('ok', 'unchanged')) as checks`,
      [sourceIds[0]],
    );
    expect(counts.rows[0]).toEqual({ snapshots: 1, checks: 2 });
    // Die erste Prüfung ist der Ausgangszustand und erzeugt kein Signal.
    expect((await signals(providerId)).rowCount).toBe(0);
  });

  it('erzeugt ein Signal, wenn ein Merkmal hinzukommt', async () => {
    let clock = new Date('2026-11-01T08:00:00Z');
    const radar = await testRadar(t.db, { now: () => clock });
    web.page('/b/leistungen', `<p>Individuelle Softwareentwicklung für den Mittelstand.</p>${FILLER}`);
    const { providerId, sourceIds } = await addProvider(t.db, 'b.example', ['software'], [{ url: `${web.url}/b/leistungen`, role: 'offer' }]);
    await collectSource(radar, sourceIds[0]!);

    clock = new Date('2026-11-10T08:00:00Z');
    web.page('/b/leistungen', `<p>Individuelle Softwareentwicklung für den Mittelstand. Neu: KI-Agenten für Ihre Prozesse.</p>${FILLER}`);
    const res = await collectSource(radar, sourceIds[0]!);
    expect(res.changed).toBe(true);
    const s = await signals(providerId);
    expect(s.rows.map((r) => [r.kind, r.feature_key])).toEqual([['feature_added', 'ki-agenten']]);
    expect(s.rows[0]!.to_snapshot_id).toBe(res.snapshotId);
  });

  it('wertet einen fehlgeschlagenen Abruf als Abrufstatus, nicht als Entfernung', async () => {
    let clock = new Date('2026-11-01T08:00:00Z');
    const radar = await testRadar(t.db, { now: () => clock });
    const body = `<p>Robotic Process Automation und Low-Code für Ihr Unternehmen.</p>${FILLER}`;
    web.page('/c/leistungen', body);
    const { providerId, sourceIds } = await addProvider(t.db, 'c.example', ['automatisierung'], [{ url: `${web.url}/c/leistungen`, role: 'offer' }]);
    const first = await collectSource(radar, sourceIds[0]!);

    for (const [status, expected] of [[500, 'http_error'], [404, 'http_error'], [403, 'http_error']] as const) {
      clock = new Date(clock.getTime() + 86_400_000);
      web.set('/c/leistungen', { status, body: 'Fehler' });
      const failed = await collectSource(radar, sourceIds[0]!);
      expect(failed).toMatchObject({ status: expected, snapshotId: null, changed: false });
    }
    const runs = await t.db.query<{ status: string; http_status: number | null; snapshot_id: string | null; checked_at: Date | null }>(
      'select status, http_status, snapshot_id, checked_at from fetch_run where source_id = $1 order by id',
      [sourceIds[0]],
    );
    expect(runs.rows.map((r) => r.status)).toEqual(['ok', 'http_error', 'http_error', 'http_error']);
    expect(runs.rows.slice(1).every((r) => r.snapshot_id === null && r.checked_at === null)).toBe(true);
    expect(runs.rows[1]!.http_status).toBe(500);
    // Kein Signal: Der letzte bekannte Zustand bleibt der vom ersten Abruf.
    expect((await signals(providerId)).rowCount).toBe(0);

    // Die Seite ist wieder erreichbar und unverändert: weiterhin kein Signal.
    clock = new Date(clock.getTime() + 86_400_000);
    web.page('/c/leistungen', body);
    const back = await collectSource(radar, sourceIds[0]!);
    expect(back).toMatchObject({ status: 'unchanged', snapshotId: first.snapshotId });
    expect((await signals(providerId)).rowCount).toBe(0);
  });

  it('meldet eine Entfernung nur mit eigenem Beleg', async () => {
    let clock = new Date('2026-11-01T08:00:00Z');
    const radar = await testRadar(t.db, { now: () => clock });
    web.page('/d/', `<p>Willkommen. Wir bieten Low-Code-Lösungen.</p>${FILLER}`);
    web.page('/d/leistungen', `<p>Low-Code und Cloud-Migration aus einer Hand.</p>${FILLER}`);
    const { providerId, sourceIds } = await addProvider(t.db, 'd.example', ['software'], [
      { url: `${web.url}/d/`, role: 'home' },
      { url: `${web.url}/d/leistungen`, role: 'offer' },
    ]);
    await collectSource(radar, sourceIds[0]!);
    const before = await collectSource(radar, sourceIds[1]!);

    // Das Merkmal verschwindet von der Leistungsseite, steht aber noch auf der Startseite: keine Entfernung.
    clock = new Date('2026-11-05T08:00:00Z');
    web.page('/d/leistungen', `<p>Cloud-Migration aus einer Hand.</p>${FILLER}`);
    const mid = await collectSource(radar, sourceIds[1]!);
    expect((await signals(providerId)).rows.filter((r) => r.kind === 'feature_removed')).toHaveLength(0);

    // Auch die Startseite zeigt es nicht mehr: jetzt ist die Entfernung belegt.
    clock = new Date('2026-11-08T08:00:00Z');
    web.page('/d/', `<p>Willkommen bei uns.</p>${FILLER}`);
    const after = await collectSource(radar, sourceIds[0]!);
    const removed = (await signals(providerId)).rows.filter((r) => r.kind === 'feature_removed');
    expect(removed.map((r) => r.feature_key)).toEqual(['low-code']);
    expect(removed[0]!.to_snapshot_id).toBe(after.snapshotId);
    expect(removed[0]!.from_snapshot_id).not.toBe(after.snapshotId);
    expect(before.snapshotId).not.toBe(mid.snapshotId);
    // Beide Inhaltsversionen bleiben als Beleg erhalten.
    const texts = await t.db.query<{ text_content: string }>('select text_content from snapshot where id = any($1::uuid[])', [[removed[0]!.from_snapshot_id, removed[0]!.to_snapshot_id]]);
    expect(texts.rows.some((r) => r.text_content.includes('Low-Code'))).toBe(true);
    expect(texts.rows.some((r) => !r.text_content.includes('Low-Code'))).toBe(true);
  });

  it('erkennt Preisänderungen', async () => {
    let clock = new Date('2026-11-01T08:00:00Z');
    const radar = await testRadar(t.db, { now: () => clock });
    web.page('/e/preise', `<p>Paket Start ab 1.200 € pro Monat.</p>${FILLER}`);
    const { providerId, sourceIds } = await addProvider(t.db, 'e.example', ['software'], [{ url: `${web.url}/e/preise`, role: 'pricing' }]);
    await collectSource(radar, sourceIds[0]!);
    clock = new Date('2026-11-12T08:00:00Z');
    web.page('/e/preise', `<p>Paket Start ab 1.500 € pro Monat.</p>${FILLER}`);
    await collectSource(radar, sourceIds[0]!);
    const s = (await signals(providerId)).rows;
    expect(s.map((r) => r.kind)).toEqual(['price_changed']);
    expect(s[0]!.detail).toEqual({ vorher: '1200 EUR/Monat', nachher: '1500 EUR/Monat' });
  });

  it('leitet Signale wiederholbar ab', async () => {
    const { recomputeSignals } = await import('../../src/radar/collect.js');
    const radar = await testRadar(t.db);
    const before = await t.db.query('select id, kind, feature_key, effective_at from signal order by id');
    const providers = await t.db.query<{ id: string }>('select id from provider');
    for (const p of providers.rows) expect(await recomputeSignals(t.db, p.id, radar.ruleset)).toBe(0);
    const after = await t.db.query('select id, kind, feature_key, effective_at from signal order by id');
    expect(after.rows).toEqual(before.rows);
  });
});

describe('Rücksicht auf Vorgaben der Seitenbetreiber', () => {
  it('beachtet robots.txt', async () => {
    const own = await new TestServer().start();
    try {
      own.set('/robots.txt', { headers: { 'content-type': 'text/plain' }, body: 'User-agent: *\nDisallow: /intern' });
      own.page('/intern/preise', `<p>Chatbots</p>${FILLER}`);
      const radar = await testRadar(t.db);
      const { sourceIds } = await addProvider(t.db, 'f.example', ['ki'], [{ url: `${own.url}/intern/preise`, role: 'pricing' }]);
      const res = await collectSource(radar, sourceIds[0]!);
      expect(res.status).toBe('robots_blocked');
      expect(own.count('/intern/preise')).toBe(0);
    } finally {
      await own.stop();
    }
  });

  it('beachtet Vorbehalte gegen maschinelle Auswertung', async () => {
    const own = await new TestServer().start();
    try {
      own.page('/kopf', `<p>Chatbots</p>${FILLER}`, { headers: { 'tdm-reservation': '1' } });
      own.set('/meta', { body: `<html><head><meta name="tdm-reservation" content="1"></head><body><p>Chatbots</p>${FILLER}</body></html>` });
      const radar = await testRadar(t.db);
      const { sourceIds } = await addProvider(t.db, 'g.example', ['ki'], [
        { url: `${own.url}/kopf`, role: 'offer' },
        { url: `${own.url}/meta`, role: 'offer' },
      ]);
      expect((await collectSource(radar, sourceIds[0]!)).status).toBe('tdm_reserved');
      expect((await collectSource(radar, sourceIds[1]!)).status).toBe('tdm_reserved');
      expect((await t.db.query('select 1 from snapshot where source_id = any($1::uuid[])', [sourceIds])).rowCount).toBe(0);
    } finally {
      await own.stop();
    }
  });

  it('prüft jede Station einer Weiterleitung', async () => {
    const own = await new TestServer().start();
    try {
      own.set('/robots.txt', { headers: { 'content-type': 'text/plain' }, body: 'User-agent: *\nDisallow: /gesperrt' });
      own.set('/start', { status: 302, headers: { location: '/gesperrt' } });
      own.page('/gesperrt', `<p>Chatbots</p>${FILLER}`);
      const radar = await testRadar(t.db);
      const { sourceIds } = await addProvider(t.db, 'h.example', ['ki'], [{ url: `${own.url}/start`, role: 'offer' }]);
      expect((await collectSource(radar, sourceIds[0]!)).status).toBe('robots_blocked');
      expect(own.count('/gesperrt')).toBe(0);
    } finally {
      await own.stop();
    }
  });

  it('ruft ohne Freigabe keine privaten Adressen ab', async () => {
    const { PageFetcher } = await import('../../src/radar/fetcher.js');
    const fetcher = new PageFetcher({ userAgent: 'radar-ssrf/1.0', minDelayMs: 0 });
    const res = await fetcher.fetch(`${web.url}/a/leistungen`);
    expect(res.status).toBe('error');
    expect(web.requests.filter((r) => r.headers['user-agent'] === 'radar-ssrf/1.0')).toHaveLength(0);
    expect((await fetcher.fetch('http://169.254.169.254/latest/meta-data')).status).toBe('error');
    expect((await fetcher.fetch('file:///etc/passwd')).status).toBe('error');
  });
});
