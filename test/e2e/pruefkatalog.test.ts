import { readFile } from 'node:fs/promises';
import { type AddressInfo, createServer } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseProduct, registerProduct } from '../../src/lead/products.js';
import { type QaEnv, SELF_TARGET, coverage, loadCatalog, selectCases } from '../../src/qa/catalog.js';
import { type QaDeps, type ResultRow, type RunRow, executeRun, listFindings, requestRun, runResults } from '../../src/qa/service.js';
import { type Role, upsertUser } from '../../src/users.js';
import { createLogger } from '../../src/util/log.js';
import { SecretValue } from '../../src/util/redact.js';
import { seedMarket } from '../helpers/radar.js';
import { PASSWORD, TestSite } from '../helpers/web.js';

/* Der Prüfkatalog dieser Anwendung (qa/okun-intelligence) läuft vollständig gegen frisch eingerichtete Instanzen:
 * einmal mit Simulation und allen Testkonten (wie lokal und in der Abnahmeumgebung), einmal im Produktionsbetrieb.
 * Scheitert hier ein Prüffall, würde die Prüfinstanz im Betrieb einen Fehler melden und als Auftrag übergeben –
 * entweder ist die Software fehlerhaft oder der Katalog passt nicht mehr zu ihr. */

const FAST = { maxFixAttempts: 3, maxStepAttempts: 3, pollSeconds: 0 };
const ROLES: Record<string, Role> = { lesen: 'viewer', bearbeitung: 'operator', verwaltung: 'admin' };
const accountEmail = (role: string) => `pruefkonto-${role}@pruefung.test`;

/** Legt die Testkonten der genannten Rollen an und liefert die Bausteine der Prüfinstanz für diese Instanz. */
async function qaFor(site: TestSite, roles: string[]): Promise<QaDeps> {
  for (const role of roles) {
    await upsertUser(site.t.db, { email: accountEmail(role), displayName: `Testkonto ${role}`, role: ROLES[role]!, password: PASSWORD, isTestAccount: true, allowAdminTestAccount: role === 'verwaltung' });
  }
  return {
    cfg: site.cfg,
    db: site.t.db,
    log: createLogger('silent'),
    vault: site.service.lead.vault,
    accounts: async (_target, _env, role) => (roles.includes(role) ? { email: accountEmail(role), password: new SecretValue(PASSWORD) } : null),
  };
}

async function fullRun(deps: QaDeps, env: QaEnv, baseUrl: string): Promise<{ run: RunRow; results: ResultRow[] }> {
  const id = await requestRun(deps, { target: SELF_TARGET, env, scope: 'vollstaendig', trigger: 'manual', baseUrl });
  const run = (await executeRun(deps, id))!;
  return { run, results: await runResults(deps.db, id) };
}

/** Auffälligkeiten eines Laufs in lesbarer Form: Ein gescheiterter Test nennt, was die Prüfinstanz gefunden hat. */
const notPassed = (results: ResultRow[], ...status: ResultRow['status'][]): string[] =>
  results.filter((r) => (status.length ? status.includes(r.status) : r.status !== 'pass')).map((r) => `${r.case_id} [${r.viewport}] ${r.status}: ${[r.message ?? '', ...(r.detail.fehler ?? []).map((f) => f.message)].join(' | ')}`);

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

describe('Prüfkatalog gegen eine frische Instanz mit Simulation (lokal, wie die Abnahmeumgebung)', () => {
  const site = new TestSite();
  let deps: QaDeps;
  beforeAll(async () => {
    await site.start({ lead: { limits: FAST } });
    deps = await qaFor(site, ['lesen', 'bearbeitung', 'verwaltung']);
    await seedMarket(site.t.db);
  }, 180_000);
  afterAll(() => site.stop(), 120_000);

  it('ordnet jede Route der Oberfläche einer Funktion zu und hat für jede Funktion einen Prüffall', async () => {
    const report = coverage((await loadCatalog(SELF_TARGET))!, site.service.web!.routes);
    expect({ ohneFunktion: report.routesWithoutFunction, unbekannt: report.unknownFunctions, ohnePrueffall: report.functionsWithoutCase, ungenutzt: report.unused }).toEqual({ ohneFunktion: [], unbekannt: [], ohnePrueffall: [], ungenutzt: [] });
    expect(report.ok).toBe(true);
  });

  it('besteht mit allen Prüffällen auf allen Bildschirmgrößen', async () => {
    const { run, results } = await fullRun(deps, 'local', site.base);
    expect(notPassed(results)).toEqual([]);
    expect(run.error).toBeNull();
    expect(run.status).toBe('passed');
    const planned = selectCases((await loadCatalog(SELF_TARGET))!, 'local', 'vollstaendig', null);
    expect([...new Set(results.map((r) => r.case_id))].sort()).toEqual(planned.map((c) => c.id).sort());
    expect(run.summary).toMatchObject({ fehlgeschlagen: 0, fehler: 0, uebersprungen: 0 });
    expect(await listFindings(site.t.db)).toEqual([]);
    // Was die Prüffälle angelegt haben, ist als Testdaten gekennzeichnet oder wieder aufgeräumt.
    const orders = await site.t.db.query<{ is_test: boolean; status: string }>('select is_test, status from orders');
    expect(orders.rows.filter((o) => !o.is_test)).toEqual([]);
    expect(orders.rows.filter((o) => !['done', 'cancelled'].includes(o.status))).toEqual([]);
  }, 900_000);
});

describe('Prüfkatalog gegen eine Instanz im Produktionsbetrieb', () => {
  const site = new TestSite();
  let deps: QaDeps;
  const run = async () => fullRun(deps, 'production', site.base);
  beforeAll(async () => {
    const port = await freePort();
    await site.start({ simulation: false, env: { OKUN_ENV: 'production', PORT: String(port), OKUN_BASE_URL: `http://127.0.0.1:${port}` } });
    // In der Produktion gibt es keine Simulation und kein Testkonto mit Verwaltungsrecht.
    deps = await qaFor(site, ['lesen', 'bearbeitung']);
  }, 180_000);
  afterAll(() => site.stop(), 120_000);

  it('meldet auf einer Instanz ohne Daten keinen Fehler: Fälle ohne erfüllte Voraussetzung gelten als nicht geprüft', async () => {
    const { run: first, results } = await run();
    expect(notPassed(results, 'fail', 'error')).toEqual([]);
    expect(first.status).toBe('passed');
    const skipped = [...new Set(notPassed(results, 'skipped').map((line) => line.replace(/ \[\w+\]/, '')))].sort();
    // Ohne registriertes Produkt entfallen genau diese beiden Fälle.
    expect(skipped.filter((line) => !line.startsWith('markt-bewertung '))).toEqual([
      'auftrag-formular skipped: Voraussetzung nicht erfüllt: Es ist noch kein Produkt registriert (ohne Zielprojekt zeigt die Seite statt des Formulars einen Hinweis).',
      'produkte-liste skipped: Voraussetzung nicht erfüllt: Es ist noch kein Produkt registriert.',
    ]);
    // Die Bewertungsseite entfällt nur, solange das Radar noch nie bewertet hat (die regelmäßige Bewertung kann dem Lauf zuvorkommen).
    for (const line of skipped.filter((l) => l.startsWith('markt-bewertung '))) expect(line).toContain('Voraussetzung nicht erfüllt: Es liegt noch keine Bewertung vor');
    expect(await listFindings(site.t.db)).toEqual([]);
  }, 900_000);

  it('besteht mit allen für die Live-Version vorgesehenen Prüffällen, sobald Marktdaten und Produkt vorliegen', async () => {
    await seedMarket(site.t.db);
    // Die Prüfinstanz kennt ihr Ziel als registriertes Produkt (Vorschlag: produkte/okun-intelligence.yaml).
    const spec = parseProduct(await readFile(new URL('../../produkte/okun-intelligence.yaml', import.meta.url), 'utf8'));
    await registerProduct(site.t.db, { ...spec, umgebungen: { ...spec.umgebungen, production: { ...spec.umgebungen.production, basis_url: site.base } } });

    const { run: second, results } = await run();
    expect(notPassed(results)).toEqual([]);
    expect(second.status).toBe('passed');
    expect(second.version).toBe('pruefstand-1');
    const planned = selectCases((await loadCatalog(SELF_TARGET))!, 'production', 'vollstaendig', null);
    expect([...new Set(results.map((r) => r.case_id))].sort()).toEqual(planned.map((c) => c.id).sort());
    // Auf der Live-Version entstehen keine Befunde und keine Aufträge; die Prüfung hat nichts Echtes verändert.
    expect(await listFindings(site.t.db)).toEqual([]);
    expect((await site.t.db.query('select 1 from orders')).rowCount).toBe(0);
    // Einzige schreibende Handlung der Testkonten: der Import, der als Testdaten gekennzeichnet ist und in keine Bewertung einfließt.
    const actions = await site.t.db.query<{ action: string }>(`select distinct action from audit_event where actor like 'pruefkonto-%' and action <> 'anmeldung' order by action`);
    expect(actions.rows.map((r) => r.action)).toEqual(['import']);
    const imports = await site.t.db.query<{ is_test_data: boolean }>('select is_test_data from import_batch');
    expect(imports.rows.length).toBeGreaterThan(0);
    expect(imports.rows.every((r) => r.is_test_data)).toBe(true);
  }, 900_000);
});
