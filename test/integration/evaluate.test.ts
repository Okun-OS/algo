import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cancelOrder, orderFromRecommendation } from '../../src/lead/orders.js';
import { collectSource } from '../../src/radar/collect.js';
import { importCsv } from '../../src/radar/imports.js';
import { evaluateAll, getEvaluation, verifyAll, verifyEvaluation } from '../../src/radar/pipeline.js';
import { type TestDb, createTestDb } from '../helpers/db.js';
import { FILLER, TestServer } from '../helpers/http.js';
import { registerTarget } from '../helpers/qa.js';
import { addProvider, testRadar } from '../helpers/radar.js';
import { TARGET } from '../helpers/ziel.js';

let t: TestDb;
let web: TestServer;
const T0 = new Date('2026-07-01T08:00:00Z');
const T1 = new Date('2026-09-15T08:00:00Z');
const NOW = new Date('2026-12-01T08:00:00Z');

/** 12 Anbieter im Segment „ki“; `withAgents` davon nennen KI-Agenten. */
async function fetchAll(at: Date, withAgents: number): Promise<void> {
  const radar = await testRadar(t.db, { now: () => at });
  for (let i = 0; i < 12; i += 1) {
    web.page(`/p${i}/leistungen`, `<p>Softwareentwicklung und Chatbots.${i < withAgents ? ' Wir entwickeln KI-Agenten.' : ''} Stand ${at.toISOString().slice(0, 7)}.</p>${FILLER}`);
  }
  const sources = await t.db.query<{ id: string }>(`select id from source where kind = 'web_page' order by locator`);
  for (const s of sources.rows) expect((await collectSource(radar, s.id)).status).toBe('ok');
}

beforeAll(async () => {
  t = await createTestDb();
  web = await new TestServer().start();
  for (let i = 0; i < 12; i += 1) {
    await addProvider(t.db, `p${String(i).padStart(2, '0')}.example`, ['ki'], [{ url: `${web.url}/p${i}/leistungen`, role: 'offer' }], new Date('2026-01-01T00:00:00Z'));
  }
  await fetchAll(T0, 2);
  await fetchAll(T1, 2);
  await fetchAll(new Date('2026-11-20T08:00:00Z'), 7);
});
afterAll(async () => {
  await web.stop();
  await t.drop();
});

const evalRow = async (feature: string, segment: string, area: string | null) =>
  (
    await t.db.query<{ id: string; supersedes_id: string | null; trigger: string }>(
      `select id, supersedes_id, trigger from evaluation where feature_key = $1 and segment = $2 and area is not distinct from $3 and not is_backtest
       order by created_at desc, id desc`,
      [feature, segment, area],
    )
  ).rows;

describe('Bewertung mit gespeicherten Beobachtungen', () => {
  it('bewertet Marktverbreitung mit Zähler, Nenner und Belegen', async () => {
    const radar = await testRadar(t.db);
    const res = await evaluateAll(radar, { asOf: NOW, trigger: 'manuell' });
    expect(res.created).toBeGreaterThan(0);
    expect(res.recommendations).toBe(res.created);
    const row = (await getEvaluation(t.db, (await evalRow('ki-agenten', 'ki', null))[0]!.id))!;
    expect(row.result.verbreitung).toMatchObject({ zaehler: 7, nenner: 12, bekannteAnbieter: 12, abdeckung: 1, belastbarkeit: 'eingeschraenkt' });
    expect(row.result.verbreitung.vorperiode).toMatchObject({ zaehler: 2, nenner: 12 });
    expect(row.result.verbreitung.trend).toBe('steigend');
    // Jeder gezählte Anbieter trägt Quelle, Prüfzeitpunkt und wörtlichen Beleg.
    const present = row.inputs.market.current.providers.filter((p) => p.state === 'present');
    expect(present).toHaveLength(7);
    expect(present[0]!.sources[0]!.evidence).toContain('KI-Agenten');
    expect(present[0]!.sources[0]!.checkedAt).toBe('2026-11-20T08:00:00.000Z');
    // Ohne Leistungskatalog ist die Relevanz unbekannt und wird als Datenlücke benannt.
    expect(row.result.okun.relevanz).toBe('unbekannt');
    expect(row.result.datenluecken.map((g) => g.key)).toContain('katalog');
    const gaps = await t.db.query<{ gap_key: string; missing: string; enables: string; next_step: string }>(`select gap_key, missing, enables, next_step from data_gap where status = 'open'`);
    expect(gaps.rows.map((g) => g.gap_key)).toContain('katalog');
    expect(res.openGaps).toBe(gaps.rowCount);
  });

  it('legt bei unveränderten Eingaben keinen neuen Stand an', async () => {
    const radar = await testRadar(t.db);
    const before = await t.db.query('select count(*) as n from evaluation');
    const res = await evaluateAll(radar, { asOf: NOW, trigger: 'geplant' });
    expect(res.created).toBe(0);
    expect(res.unchanged).toBe(res.evaluated);
    expect((await t.db.query('select count(*) as n from evaluation')).rows).toEqual(before.rows);
  });

  it('rechnet jede gespeicherte Bewertung identisch nach', async () => {
    const all = await verifyAll(t.db);
    expect(all.checked).toBeGreaterThan(0);
    expect(all.failed).toEqual([]);
    // Gegenprobe: Ein verändertes gespeichertes Ergebnis fällt auf.
    const id = (await evalRow('ki-agenten', 'ki', null))[0]!.id;
    await t.db.query(`update evaluation set result_digest = 'manipuliert' where id = $1`, [id]);
    expect((await verifyEvaluation(t.db, id)).ok).toBe(false);
    await t.db.query(`update evaluation set result_digest = $2 where id = $1`, [id, (await verifyEvaluation(t.db, id)).recomputedDigest]);
  });

  it('bewertet neu mit eigenem Stand, wenn der Leistungskatalog kommt, und behält den alten', async () => {
    const radar = await testRadar(t.db);
    const old = (await evalRow('ki-agenten', 'ki', null))[0]!;
    const csv = [
      'bereich;angebot_schluessel;name;merkmale;status',
      'systems;ki-werkstatt;KI-Werkstatt;ki-agenten|generative-ki;faehigkeit',
      'systems;software;Individualentwicklung;individualsoftware;aktiv',
      'growth;unbekannt;Fehlerzeile;gibt-es-nicht;aktiv',
    ].join('\n');
    const imp = await importCsv(t.db, radar.ruleset, 'catalog', csv, { sourceLabel: 'test.csv', importedBy: 'test', isTestData: true, availableAt: new Date('2026-11-25T00:00:00Z') });
    expect(imp.rows).toBe(2);
    expect(imp.rejected).toEqual([{ zeile: 4, grund: expect.stringContaining('gibt-es-nicht') }]);

    // Fiktive Testdaten bleiben in produktiven Bewertungen unberücksichtigt.
    const prod = await evaluateAll(radar, { asOf: NOW, trigger: 'katalog' });
    expect(prod.created).toBe(0);

    const res = await evaluateAll(radar, { asOf: NOW, trigger: 'katalog', allowTestData: true });
    expect(res.created).toBeGreaterThan(0);
    const systems = (await evalRow('ki-agenten', 'ki', 'systems'))[0]!;
    const row = (await getEvaluation(t.db, systems.id))!;
    expect(row.result.okun).toMatchObject({ angebot: 'keins', relevanz: 'mittel' });
    expect(row.trigger).toBe('katalog');
    expect(row.result.datenluecken.map((g) => g.key)).not.toContain('katalog');
    // Der frühere bereichsübergreifende Stand bleibt unverändert gespeichert.
    expect((await getEvaluation(t.db, old.id))!.result.okun.relevanz).toBe('unbekannt');
    const recs = await t.db.query<{ status: string; area: string | null }>(`select status, area from recommendation where feature_key = 'ki-agenten' and segment = 'ki' order by created_at`);
    expect(recs.rows.find((r) => r.area === null)!.status).toBe('superseded');
    expect(recs.rows.filter((r) => r.area === 'systems').map((r) => r.status)).toEqual(['open']);
    expect((await t.db.query(`select 1 from data_gap where gap_key = 'katalog' and status = 'resolved'`)).rowCount).toBe(1);
    expect((await verifyAll(t.db)).failed).toEqual([]);
  });

  it('verknüpft eine Neubewertung mit ihrem Vorgänger', async () => {
    const radar = await testRadar(t.db, { now: () => new Date('2026-11-28T08:00:00Z') });
    const before = (await evalRow('ki-agenten', 'ki', 'systems'))[0]!;
    web.page('/p11/leistungen', `<p>Softwareentwicklung, Chatbots und jetzt auch KI-Agenten.</p>${FILLER}`);
    const src = await t.db.query<{ id: string }>(`select id from source where locator like '%/p11/leistungen'`);
    expect((await collectSource(radar, src.rows[0]!.id)).changed).toBe(true);
    await evaluateAll(radar, { asOf: NOW, trigger: 'neue_beobachtung', allowTestData: true });
    const rows = await evalRow('ki-agenten', 'ki', 'systems');
    expect(rows[0]!.supersedes_id).toBe(before.id);
    expect(rows[0]!.trigger).toBe('neue_beobachtung');
    expect((await getEvaluation(t.db, rows[0]!.id))!.result.verbreitung.zaehler).toBe(8);
    expect((await getEvaluation(t.db, before.id))!.result.verbreitung.zaehler).toBe(7);
    const recs = await t.db.query<{ status: string; superseded_by: string | null }>(
      `select status, superseded_by from recommendation where feature_key = 'ki-agenten' and segment = 'ki' and area = 'systems' order by created_at`,
    );
    expect(recs.rows.map((r) => r.status)).toEqual(['superseded', 'open']);
    expect(recs.rows[0]!.superseded_by).not.toBeNull();
  });
});

describe('Rücktest zum früheren Stichtag', () => {
  it('nutzt nur Informationen, die damals verfügbar waren', async () => {
    const radar = await testRadar(t.db);
    const asOf = new Date('2026-10-01T00:00:00Z');
    const res = await evaluateAll(radar, { asOf, trigger: 'ruecktest', backtest: true, features: ['ki-agenten'], segments: ['ki'], allowTestData: true });
    expect(res.created).toBe(1);
    expect(res.recommendations).toBe(0);
    const row = (
      await t.db.query<{ id: string }>(`select id from evaluation where is_backtest and feature_key = 'ki-agenten' and segment = 'ki' order by created_at desc limit 1`)
    ).rows[0]!;
    const e = (await getEvaluation(t.db, row.id))!;
    // Zum 1. Oktober nannten 2 von 12 Anbietern das Merkmal; spätere Prüfungen bleiben außen vor.
    expect(e.result.verbreitung).toMatchObject({ zaehler: 2, nenner: 12 });
    const latest = Math.max(...e.inputs.market.current.providers.flatMap((p) => p.sources.map((s) => Date.parse(s.checkedAt))));
    expect(latest).toBeLessThanOrEqual(asOf.getTime());
    // Der Katalog wurde erst am 25. November verfügbar und darf im Rücktest nicht erscheinen.
    expect(e.inputs.catalog).toBeNull();
    expect(e.result.okun.relevanz).toBe('unbekannt');
    // Offene Empfehlungen bleiben vom Rücktest unberührt.
    expect((await t.db.query(`select 1 from recommendation where evaluation_id = $1`, [row.id])).rowCount).toBe(0);
    expect((await verifyEvaluation(t.db, row.id)).ok).toBe(true);
  });

  it('wiederholt denselben Rücktest ohne neuen Stand', async () => {
    const radar = await testRadar(t.db);
    const res = await evaluateAll(radar, { asOf: new Date('2026-10-01T00:00:00Z'), trigger: 'ruecktest', backtest: true, features: ['ki-agenten'], segments: ['ki'], allowTestData: true });
    expect(res).toMatchObject({ created: 0, unchanged: 1 });
  });
  it('bestätigt den Stand nach erneuter Prüfung ohne Änderung und frischt ihn erst nach Ablauf der Frist auf', async () => {
    const radar = await testRadar(t.db);
    await evaluateAll(radar, { asOf: NOW, trigger: 'geplant' });
    const states = async () => (await t.db.query<{ n: number }>('select count(*) as n from evaluation where not is_backtest')).rows[0]!.n;
    const before = await states();

    // Einen Tag später werden alle Quellen erneut geprüft; der Inhalt ist unverändert.
    const nextDay = new Date(NOW.getTime() + 86_400_000);
    const recheck = await testRadar(t.db, { now: () => nextDay });
    const sources = await t.db.query<{ id: string }>(`select id from source where kind = 'web_page'`);
    for (const s of sources.rows) expect((await collectSource(recheck, s.id)).status).toBe('unchanged');

    const confirmedAt = new Date(nextDay.getTime() + 3_600_000);
    const same = await evaluateAll(radar, { asOf: confirmedAt, trigger: 'neue_beobachtung' });
    expect(same.created).toBe(0);
    expect(same.unchanged).toBe(same.evaluated);
    expect(await states()).toBe(before);
    // Die bestehenden Stände behalten ihren Stichtag und sind als bestätigt vermerkt.
    const confirmed = await t.db.query<{ as_of: Date }>('select as_of from evaluation where confirmed_at = $1 and not is_backtest', [confirmedAt]);
    expect(confirmed.rowCount).toBe(same.evaluated);
    for (const row of confirmed.rows) expect(row.as_of.getTime()).toBeLessThan(confirmedAt.getTime());

    // Nach Ablauf der Auffrischungsfrist entsteht ein neuer Stand mit aktuellem Stichtag.
    const refreshed = await evaluateAll(radar, { asOf: new Date(NOW.getTime() + 8 * 86_400_000), trigger: 'geplant' });
    expect(refreshed.created).toBe(refreshed.evaluated);
    expect((await verifyAll(t.db)).failed).toEqual([]);
  });
});

describe('Neuer Stand nur bei geänderter Datenlage', () => {
  const DAY = 86_400_000;
  const LATER = new Date(NOW.getTime() + 9 * DAY);
  const source = async (page: string) => (await t.db.query<{ id: string }>(`select id from source where locator like $1`, [`%${page}`])).rows[0]!.id;
  const statesAt = async (asOf: Date) =>
    (await t.db.query<{ feature_key: string; segment: string }>('select feature_key, segment from evaluation where as_of = $1 and not is_backtest order by feature_key, segment', [asOf])).rows;
  /** Ein weiterer Anbieter nennt KI-Agenten; danach wird neu bewertet. */
  const addAgents = async (index: number, at: Date) => {
    const radar = await testRadar(t.db, { now: () => at });
    web.page(`/p${index}/leistungen`, `<p>Softwareentwicklung und Chatbots. Neu: Wir entwickeln KI-Agenten. Stand ${at.toISOString().slice(0, 10)}.</p>${FILLER}`);
    expect(await collectSource(radar, await source(`/p${index}/leistungen`))).toMatchObject({ status: 'ok', changed: true });
    const asOf = new Date(at.getTime() + 3_600_000);
    return { asOf, res: await evaluateAll(radar, { asOf, trigger: 'neue_beobachtung' }) };
  };

  it('bestätigt den Stand, wenn sich eine Seite ändert, ohne dass ein Merkmal hinzukommt oder entfällt', async () => {
    const radar = await testRadar(t.db, { now: () => LATER });
    const id = await source('/p0/leistungen');
    const observed = async (snapshotId: string) =>
      (await t.db.query<{ feature_key: string; evidence: string }>('select feature_key, evidence from observation where snapshot_id = $1 order by feature_key', [snapshotId])).rows;
    const before = (await t.db.query<{ snapshot_id: string }>(`select snapshot_id from fetch_run where source_id = $1 and status in ('ok', 'unchanged') order by checked_at desc, id desc limit 1`, [id])).rows[0]!;
    const signals = async () => (await t.db.query<{ n: number }>('select count(*) as n from signal')).rows[0]!.n;
    const signalsBefore = await signals();

    // Dieselben Leistungen in anderem Wortlaut, dazu ein Hinweis ohne Bezug zum Angebot.
    web.page('/p0/leistungen', `<p>Aktuelles: Betriebsferien vom 24. bis 31. Dezember.</p><p>Chatbots und Softwareentwicklung bleiben unser Schwerpunkt. Seit diesem Jahr bauen wir auch KI-Agenten.</p>${FILLER}`);
    const fetched = await collectSource(radar, id);
    expect(fetched).toMatchObject({ status: 'ok', changed: true });
    const [old, now] = [await observed(before.snapshot_id), await observed(fetched.snapshotId!)];
    expect(now.map((o) => o.feature_key)).toEqual(old.map((o) => o.feature_key));
    expect(now.map((o) => o.evidence)).not.toEqual(old.map((o) => o.evidence));
    expect(await signals()).toBe(signalsBefore);

    const asOf = new Date(LATER.getTime() + 3_600_000);
    const res = await evaluateAll(radar, { asOf, trigger: 'neue_beobachtung' });
    expect(res).toMatchObject({ created: 0, recommendations: 0 });
    expect(res.unchanged).toBe(res.evaluated);
    expect(await statesAt(asOf)).toEqual([]);
    // Der bestätigte Stand führt weiter den Beleg und die Inhaltsversion, mit denen er entstanden ist.
    const latest = (await t.db.query<{ id: string; confirmed_at: Date }>(`select id, confirmed_at from evaluation where feature_key = 'ki-agenten' and segment = 'ki' and area is null and not is_backtest order by created_at desc, id desc limit 1`)).rows[0]!;
    expect(latest.confirmed_at).toEqual(asOf);
    const stored = (await getEvaluation(t.db, latest.id))!.inputs.market.current.providers.find((p) => p.domain === 'p00.example')!.sources[0]!;
    expect(stored.evidence).toBe(old.find((o) => o.feature_key === 'ki-agenten')!.evidence);
    const current = (await t.db.query<{ content_hash: string }>('select content_hash from snapshot where id = $1', [fetched.snapshotId])).rows[0]!;
    expect(stored.contentHash).not.toBe(current.content_hash);
  });

  it('legt einen neuen Stand nur für das Merkmal an, das bei einem Anbieter hinzugekommen ist', async () => {
    const { asOf, res } = await addAgents(9, new Date(LATER.getTime() + DAY));
    expect(await statesAt(asOf)).toEqual([
      { feature_key: 'ki-agenten', segment: 'gesamt' },
      { feature_key: 'ki-agenten', segment: 'ki' },
    ]);
    expect(res).toMatchObject({ created: 2, recommendations: 2, unchanged: res.evaluated - 2 });
    expect((await verifyAll(t.db)).failed).toEqual([]);
  });

  it('lässt einen Auftrag, der noch läuft, an der Empfehlung, wenn sie einen neuen Stand bekommt', async () => {
    await registerTarget(t, { acceptance: 'http://127.0.0.1:9' });
    const open = async () =>
      (await t.db.query<{ id: string; order_id: string | null }>(`select id, order_id from recommendation where status = 'open' and feature_key = 'ki-agenten' and segment = 'ki' and area is null`)).rows;
    const draft = (recommendationId: string) => orderFromRecommendation(t.db, recommendationId, { product: TARGET, targetEnv: 'acceptance', createdBy: 'test' });

    const [first] = await open();
    const order = await draft(first!.id);
    expect(await open()).toEqual([{ id: first!.id, order_id: order.id }]);
    // Je Empfehlung gibt es höchstens einen Auftrag, der nicht abgebrochen ist.
    await expect(draft(first!.id)).rejects.toThrow(`Für diese Empfehlung besteht bereits Auftrag ${order.no}.`);
    expect((await t.db.query('select 1 from orders where recommendation_id = $1', [first!.id])).rowCount).toBe(1);

    await addAgents(10, new Date(LATER.getTime() + 2 * DAY));
    const [second] = await open();
    expect(second!.id).not.toBe(first!.id);
    expect(second!.order_id).toBe(order.id);
    // Der abgelöste Stand lässt sich nicht mehr in einen Auftrag überführen.
    await expect(draft(first!.id)).rejects.toThrow('Diese Empfehlung hat inzwischen einen neuen Stand.');

    // Ein abgebrochener Auftrag sperrt die Empfehlung nicht und wandert nicht zum nächsten Stand mit.
    await cancelOrder(t.db, order.id, 'test', 'Test beendet');
    const again = await draft(second!.id);
    expect(again.id).not.toBe(order.id);
    expect((await open())[0]!.order_id).toBe(again.id);
    await cancelOrder(t.db, again.id, 'test', 'Test beendet');
    await addAgents(8, new Date(LATER.getTime() + 3 * DAY));
    const [third] = await open();
    expect(third!.id).not.toBe(second!.id);
    expect(third!.order_id).toBeNull();
  });
});
