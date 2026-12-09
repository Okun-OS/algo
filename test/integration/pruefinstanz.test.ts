import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cancelOrder, getEvents, getOrder } from '../../src/lead/orders.js';
import { type Failure } from '../../src/qa/runner.js';
import { type FindingListRow, type QaDeps, createQaGateway, decideReference, describeRun, executeRun, getRun, handOver, listFindings, listReferences, requestRun, runImmediately, scheduleDue, setFindingStatus } from '../../src/qa/service.js';
import { type TestDb, createTestDb } from '../helpers/db.js';
import { qaDeps, registerTarget, runNow } from '../helpers/qa.js';
import { ACCOUNT, type Defect, TARGET, TargetSite, writeCatalog } from '../helpers/ziel.js';

/* Die Prüfinstanz (laufende Qualitätsprüfung) gegen ein Testziel, dessen Fehler sich gezielt einschalten
 * lassen: Sie findet jede Fehlerart, bestätigt Fehler durch Wiederholung, vergleicht Ansichten mit
 * freigegebenen Referenzen und übergibt bestätigte Fehler als Auftrag – wiederholte Funde an denselben. */

const site = new TargetSite();
const catalogDir = writeCatalog();

beforeAll(async () => {
  await site.start();
});
afterAll(async () => {
  await site.stop();
});
beforeEach(() => {
  site.defects.clear();
  site.flaky = 0;
  site.version = 'v1';
  site.seen = [];
});

/** Zeitgrenze für Tests, in denen ein Schritt mehrfach bis zu seiner eigenen Zeitgrenze wartet. */
const SLOW = 90_000;
const failuresOf = (results: { detail: { fehler?: Failure[] } }[]): Failure[] => results.flatMap((r) => r.detail.fehler ?? []);
const open = (deps: QaDeps): Promise<FindingListRow[]> => listFindings(deps.db, { status: 'open' });

describe('Prüflauf gegen ein fehlerfreies Ziel', () => {
  let t: TestDb;
  let deps: QaDeps;
  beforeAll(async () => {
    t = await createTestDb();
    deps = await qaDeps(t, catalogDir);
  });
  afterAll(() => t.drop());

  it('besteht alle Prüfungen auf allen Bildschirmgrößen und über die Schnittstelle', async () => {
    const { run, results } = await runNow(deps, { env: 'local', baseUrl: site.url });
    expect(run.error).toBeNull();
    expect(run.status).toBe('passed');
    expect(run.version).toBe('v1');
    // start läuft auf beiden Bildschirmgrößen, die übrigen Fälle auf einer bzw. über die Schnittstelle.
    expect(run.summary).toMatchObject({ faelle: 7, bestanden: 7, fehlgeschlagen: 0, fehler: 0, uebersprungen: 0, instabil: 0 });
    expect(results.filter((r) => r.case_id === 'start').map((r) => r.viewport).sort()).toEqual(['desktop', 'mobil']);
    expect(results.find((r) => r.case_id === 'schnittstelle')).toMatchObject({ viewport: '-', status: 'pass' });
    // Kritische Funktionen zuerst.
    expect(results[0]!.case_id).toBe('schnittstelle');
    expect(await open(deps)).toEqual([]);
  });

  it('arbeitet mit dem Testkonto und eindeutigen Testdaten des Laufs; die Zugangsdaten stehen in keinem Ergebnis', async () => {
    expect(site.saved).toHaveLength(1);
    expect(site.saved[0]).toMatch(/^Prüfung [0-9a-f]{12}$/);
    for (const table of ['qa_run', 'qa_result', 'qa_finding', 'job']) {
      const rows = await t.db.query(`select row_to_json(x)::text as j from ${table} x`);
      expect(rows.rows.map((r) => (r as { j: string }).j).join('\n')).not.toContain(ACCOUNT.password);
    }
    const logs = await t.db.query<{ data: Buffer }>(`select data from qa_artifact where kind = 'log'`);
    expect(logs.rows.map((r) => r.data.toString('utf8')).join('\n')).not.toContain(ACCOUNT.password);
  });

  it('schlägt eine Ansicht ohne Referenz zur Freigabe vor und vergleicht nach der Freigabe damit', async () => {
    const proposals = await listReferences(t.db, 'proposed');
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({ case_id: 'ansicht', shot: 'kasten', viewport: 'desktop', env: 'local', has_diff: false });
    await decideReference(t.db, proposals[0]!.id, true, 'Prüfperson');

    const { run, results } = await runNow(deps, { env: 'local', baseUrl: site.url, scope: 'auswahl', cases: ['ansicht'] });
    expect(run.status).toBe('passed');
    expect(run.summary.referenzen_offen).toBe(0);
    expect(results[0]!.detail.aufnahmen).toEqual([{ name: 'kasten', stand: 'gleich', abweichung: 0 }]);
    expect(await listReferences(t.db, 'proposed')).toEqual([]);
  });

  it('meldet eine Abweichung von der freigegebenen Referenz mit Vergleichsbild; die Freigabe der neuen Ansicht beendet sie', async () => {
    site.defects.add('farbe');
    const changed = await runNow(deps, { env: 'local', baseUrl: site.url, scope: 'auswahl', cases: ['ansicht'] });
    expect(changed.run.status).toBe('failed');
    const failure = failuresOf(changed.results)[0]!;
    expect(failure.kind).toBe('darstellung');
    expect(failure.message).toContain('weicht von der freigegebenen Referenzansicht ab');
    expect(changed.results[0]!.artifacts.map((a) => a.kind).sort()).toEqual(['diff', 'screenshot', 'screenshot']);
    const proposal = (await listReferences(t.db, 'proposed'))[0]!;
    expect(proposal.has_diff).toBe(true);
    expect(proposal.ratio).toBeGreaterThan(0.01);
    const finding = (await open(deps))[0]!;
    expect(finding).toMatchObject({ case_id: 'ansicht', env: 'local', order_id: null });

    // Die geänderte Ansicht ist gewollt: Mit der Freigabe gilt sie als Referenz, der Befund erledigt sich.
    await decideReference(t.db, proposal.id, true, 'Prüfperson');
    const again = await runNow(deps, { env: 'local', baseUrl: site.url, scope: 'auswahl', cases: ['ansicht'] });
    expect(again.run.status).toBe('passed');
    expect(await open(deps)).toEqual([]);
    expect((await listFindings(t.db, { status: 'fixed' }))[0]).toMatchObject({ id: finding.id });
  });

  it('wertet einen Fehler, der sich in der Wiederholung nicht zeigt, nicht als bestätigt', async () => {
    site.flaky = 1;
    const { run, results } = await runNow(deps, { env: 'local', baseUrl: site.url, scope: 'auswahl', cases: ['wackelig'] });
    expect(run.status).toBe('passed');
    expect(run.summary.instabil).toBe(1);
    expect(results[0]).toMatchObject({ status: 'pass', attempts: 2, unstable: true });
    expect(results[0]!.message).toContain('Erst in der Wiederholung bestanden');
    expect(describeRun(run)).toContain('1 erst in der Wiederholung bestanden');
    expect(await open(deps)).toEqual([]);

    site.flaky = 2;
    const confirmed = await runNow(deps, { env: 'local', baseUrl: site.url, scope: 'auswahl', cases: ['wackelig'] });
    expect(confirmed.run.status).toBe('failed');
    expect(confirmed.results[0]).toMatchObject({ status: 'fail', attempts: 2, unstable: false });
    expect(await open(deps)).toHaveLength(1);
  }, SLOW);

  it('meldet Fälle ohne hinterlegtes Testkonto als nicht geprüft – und einen Lauf ohne ausgeführte Prüfung nicht als bestanden', async () => {
    const without = { ...deps, accounts: async () => null };
    const mixed = await runNow(without, { env: 'local', baseUrl: site.url, scope: 'auswahl', cases: ['intern', 'schnittstelle'] });
    expect(mixed.run.status).toBe('passed');
    expect(mixed.results.find((r) => r.case_id === 'intern')).toMatchObject({ status: 'skipped' });
    expect(describeRun(mixed.run)).toContain('1 nicht geprüft');

    const none = await runNow(without, { env: 'local', baseUrl: site.url, scope: 'auswahl', cases: ['intern'] });
    expect(none.run.status).toBe('error');
    expect(none.run.error).toContain('Kein Prüffall konnte ausgeführt werden');
    expect(none.run.error).toContain('kein Testkonto hinterlegt');
  });

  it('beendet den Lauf als nicht ausführbar, wenn das Ziel nicht erreichbar ist – ohne Befund', async () => {
    const before = (await listFindings(t.db)).length;
    const { run, results } = await runNow(deps, { env: 'local', baseUrl: 'http://127.0.0.1:1' });
    expect(run.status).toBe('error');
    expect(run.error).toContain('nicht erreichbar');
    // Nach zwei nicht erreichbaren Durchläufen in Folge bricht der Lauf ab, statt jeden Fall auf die Zeitgrenze laufen zu lassen.
    expect(results.length).toBeLessThanOrEqual(2);
    expect((await listFindings(t.db)).length).toBe(before);
  });
});

describe('Lauf über die Kommandozeile', () => {
  let t: TestDb;
  let deps: QaDeps;
  beforeAll(async () => {
    t = await createTestDb();
    deps = await qaDeps(t, catalogDir);
  });
  afterAll(() => t.drop());

  it('entsteht als laufend und nie in der Warteschlange – eine gleichzeitig laufende Prüfinstanz kann ihn nicht ebenfalls beginnen', async () => {
    const request = { target: TARGET, env: 'local' as const, scope: 'auswahl' as const, cases: ['schnittstelle'], trigger: 'manual' as const, baseUrl: site.url };
    const run = await runImmediately(deps, { ...request, requestedBy: 'kommandozeile' });
    expect(run).toMatchObject({ status: 'passed', requested_by: 'kommandozeile', error: null });
    expect(run.started_at).not.toBeNull();
    expect(run.summary).toMatchObject({ faelle: 1, bestanden: 1 });
    // Für diesen Lauf gibt es keine Aufgabe, die ein anderer Prozess abholen könnte.
    expect((await t.db.query(`select 1 from job where kind = 'qa.run'`)).rowCount).toBe(0);
    // Ein angeforderter Lauf wartet dagegen mit einer Aufgabe auf die Prüfinstanz.
    const queued = await requestRun(deps, request);
    expect(await getRun(t.db, queued)).toMatchObject({ status: 'queued', started_at: null });
    expect((await t.db.query(`select 1 from job where kind = 'qa.run' and status = 'queued'`)).rowCount).toBe(1);
  });
});

describe('Die Prüfinstanz findet jede Fehlerart', () => {
  let t: TestDb;
  let deps: QaDeps;
  beforeAll(async () => {
    t = await createTestDb();
    deps = await qaDeps(t, catalogDir);
  });
  afterAll(() => t.drop());

  const check = async (defect: Defect, cases: string[]) => {
    site.defects.add(defect);
    return runNow(deps, { env: 'local', baseUrl: site.url, scope: 'auswahl', cases });
  };

  it('horizontales Scrollen – nur auf der Bildschirmgröße, auf der es auftritt, mit Bildschirmfoto und Schritten zur Reproduktion', async () => {
    const { run, results } = await check('ueberlauf', ['start']);
    expect(run.status).toBe('failed');
    const mobile = results.find((r) => r.viewport === 'mobil')!;
    expect(results.find((r) => r.viewport === 'desktop')).toMatchObject({ status: 'pass' });
    expect(mobile.status).toBe('fail');
    expect(mobile.detail.fehler![0]).toMatchObject({ kind: 'ueberlauf', url: '/' });
    expect(mobile.detail.fehler![0]!.message).toContain('breiter als der Bildschirm');
    expect(mobile.artifacts.some((a) => a.kind === 'screenshot' && a.name === 'fehler')).toBe(true);

    const finding = (await open(deps)).find((f) => f.signature.includes('ueberlauf'))!;
    expect(finding.detail.ansichten).toEqual(['mobil']);
    const report = finding.detail.bericht!;
    expect(report).toContain('Betroffene Version: v1');
    expect(report).toContain('Seite: /');
    expect(report).toContain('Funktion: Startseite (start)');
    expect(report).toContain('Bildschirmgrößen mit Fehler: mobil (390×844)');
    expect(report).toContain('1. Seite / öffnen.');
    expect(report).toContain('### Erwartetes Ergebnis\nSeite ohne horizontales Scrollen');
    expect(report).toContain('### Tatsächliches Ergebnis\n- /: Die Seite ist');
  });

  it('verdeckte Schaltfläche – auch unterhalb des zunächst sichtbaren Bereichs', async () => {
    const { results } = await check('verdeckt', ['start']);
    const covered = failuresOf(results).filter((f) => f.kind === 'verdeckt');
    expect(covered.length).toBeGreaterThan(0);
    expect(covered[0]!.message).toContain('„Bestellen“ wird von einem anderen Element verdeckt (div.leiste)');
  });

  it('überlappende Verweise – ein Verweis, der über mehrere Zeilen läuft, zählt nicht dazu', async () => {
    const { results } = await check('ueberlappung', ['start']);
    const overlaps = failuresOf(results).filter((f) => f.kind === 'ueberlappung');
    expect(overlaps.length).toBeGreaterThan(0);
    // Gemeldet wird nur das überlagerte Paar. Der Hinweis darüber enthält einen Verweis über zwei Zeilen, neben
    // dessen zweiter Zeile ein weiterer Verweis steht: Die beiden berühren sich nicht.
    expect([...new Set(overlaps.map((f) => f.message))]).toEqual(['/: „Angaben der Bestellung ändern“ und „Ansicht zeigen“ überlappen sich.']);
  });

  it('Eingabefeld ohne Beschriftung', async () => {
    const { results } = await check('beschriftung', ['start']);
    expect(failuresOf(results).find((f) => f.kind === 'beschriftung')).toMatchObject({ url: '/formular', expected: 'jedes Eingabefeld hat eine Beschriftung' });
  });

  it('Verweis ins Leere', async () => {
    const { results } = await check('verweis', ['start']);
    const dead = failuresOf(results).find((f) => f.kind === 'verweis')!;
    expect(dead.message).toBe('/: Der Verweis /gibt-es-nicht führt ins Leere (HTTP 404).');
  });

  it('Skriptfehler auf der Seite', async () => {
    const { results } = await check('konsole', ['start']);
    expect(failuresOf(results).find((f) => f.kind === 'konsole')!.message).toContain('Auswertung kaputt');
  });

  it('fehlende Rückmeldung im beschriebenen Ablauf – mit erwartetem und tatsächlichem Ergebnis', async () => {
    const { results } = await check('text', ['start']);
    const failure = failuresOf(results).find((f) => f.kind === 'schritt')!;
    expect(failure.step).toBe(2);
    expect(failure.message).toContain('Der erwartete Text „Willkommen im Testziel.“ erscheint nicht.');
    const finding = (await open(deps)).find((f) => f.signature.startsWith('fall|schritt'))!;
    expect(finding.detail.bericht).toContain('### Erwartetes Ergebnis\nDie Startseite zeigt die Begrüßung und verweist auf das Formular.');
    // Der Bericht nennt die Schritte bis zum Fehler, nicht die danach.
    expect(finding.detail.bericht).toContain('2. Erwartung: Die Seite zeigt „Willkommen im Testziel.“.');
    expect(finding.detail.bericht).not.toContain('Verweis „Formular“ anklicken');
  }, SLOW);

  it('Serverfehler beim Absenden eines Formulars; das Aufräumen läuft trotzdem', async () => {
    const { run, results } = await check('speichern', ['formular']);
    expect(run.status).toBe('failed');
    const failures = failuresOf(results);
    expect(failures[0]!.kind).toBe('schritt');
    expect(failures.find((f) => f.kind === 'netz')!.message).toBe('POST /formular antwortet mit HTTP 500.');
    expect(results[0]!.detail.protokoll!.join('\n')).toContain('Abruf: POST /formular → HTTP 500');
    expect(site.seen.filter((s) => s === 'GET /formular?gespeichert=aufgeraeumt').length).toBe(2);
    // Im Bericht stehen die eingesetzten Werte des Laufs.
    expect(results[0]!.detail.schritte!.join('\n')).toMatch(/Feld „Name“ ausfüllen: „Prüfung [0-9a-f]{12}“\./);
  }, SLOW);

  it('falsche Antwort der Schnittstelle', async () => {
    const { run, results } = await check('serverfehler', ['schnittstelle']);
    expect(run.status).toBe('failed');
    const failures = failuresOf(results);
    expect(failures[0]).toMatchObject({ kind: 'schnittstelle', expected: 'HTTP 200', actual: 'HTTP 500' });
    expect(failures.some((f) => f.expected === 'ok = true')).toBe(true);
  });

  it('fasst denselben Fehler des gemeinsamen Seitengerüsts über alle Seiten zu einem Befund zusammen', async () => {
    const before = (await listFindings(t.db)).length;
    const { run } = await check('kennung', ['start', 'intern', 'ansicht']);
    expect(run.status).toBe('failed');
    const added = (await listFindings(t.db)).length - before;
    expect(added).toBe(1);
    const finding = (await open(deps)).find((f) => f.signature.startsWith('ueberall|kennung'))!;
    expect(finding.title).toContain('Auf mehreren Seiten: Die Kennung „navigation“ ist auf der Seite 2-mal vergeben');
    expect(finding.detail.bericht).toMatch(/- Seiten: .*\/formular/);
    expect(finding.detail.bericht).toContain('/intern');

    // Tritt er später nur noch auf einer Seite auf, gehört das Vorkommen zum selben offenen Befund.
    const single = await runNow(deps, { env: 'local', baseUrl: site.url, scope: 'auswahl', cases: ['ansicht'] });
    expect(single.run.status).toBe('failed');
    expect((await listFindings(t.db)).length - before).toBe(1);
    expect((await listFindings(t.db)).find((f) => f.id === finding.id)!.occurrences).toBe(2);
  });
});

describe('Bestätigte Fehler werden zu Aufträgen', () => {
  let t: TestDb;
  let deps: QaDeps;
  beforeAll(async () => {
    t = await createTestDb();
    deps = await qaDeps(t, catalogDir);
    await registerTarget(t, { acceptance: site.url, production: site.url });
  });
  afterAll(() => t.drop());

  const orders = async () => (await t.db.query<{ id: string; no: number; status: string; kind: string; origin: string; qa_finding_id: string | null; target_env: string; title: string; context: string; acceptance_criteria: string }>('select * from orders order by no')).rows;
  const production = (cases: string[]) => runNow(deps, { env: 'production', baseUrl: site.url, scope: 'auswahl', cases, trigger: 'schedule' });

  it('übergibt einen bestätigten Fehler der Live-Version direkt als freigegebenen Auftrag mit Fehlerbericht', async () => {
    site.defects.add('text');
    const { run } = await production(['start']);
    expect(run.status).toBe('failed');
    const all = await orders();
    expect(all).toHaveLength(1);
    const order = all[0]!;
    expect(order).toMatchObject({ kind: 'bugfix', origin: 'qa', status: 'released', target_env: 'production' });
    expect(order.title).toContain('Fehler beheben: Startseite begrüßt und führt zum Formular');
    for (const part of ['## Fehlerbericht der Prüfinstanz', 'Betroffene Version: v1 (Produktion', 'Seite: /', 'Prüffall: start', '### Schritte zur Reproduktion', '1. Seite / öffnen.', '### Erwartetes Ergebnis', '### Tatsächliches Ergebnis', 'Der erwartete Text „Willkommen im Testziel.“ erscheint nicht.', '### Screenshots']) {
      expect(order.context).toContain(part);
    }
    expect(order.acceptance_criteria).toContain('Der Prüffall start besteht in der Abnahmeumgebung und auf der veröffentlichten Version.');
    expect(order.acceptance_criteria).toContain('Ein automatischer Prüffall erkennt ein Wiederauftreten des Fehlers.');
    const finding = (await open(deps))[0]!;
    expect(finding).toMatchObject({ order_id: order.id, occurrences: 1, env: 'production' });
    expect(run.summary.befunde).toEqual([{ id: finding.id, fall: 'start', titel: finding.title, auftrag: order.no, neu: true }]);

    // Die Bildschirmfotos zum Befund gehen als Anhänge an Claude Code.
    const attachments = await createQaGateway(deps).attachments!((await getOrder(t.db, order.id))!);
    expect(attachments.length).toBeGreaterThan(0);
    expect(attachments[0]).toMatchObject({ contentType: 'image/png' });
    expect(attachments[0]!.name).toMatch(/^01-screenshot-fehler\.png$/);
  }, SLOW);

  it('ordnet wiederholte Funde demselben offenen Auftrag zu, statt einen zweiten anzulegen', async () => {
    site.defects.add('serverfehler');
    const first = await production(['schnittstelle']);
    expect(await orders()).toHaveLength(2);
    const order = (await orders())[1]!;
    expect(first.run.summary.befunde).toMatchObject([{ fall: 'schnittstelle', auftrag: order.no, neu: true }]);
    const finding = async () => (await listFindings(t.db)).find((f) => f.case_id === 'schnittstelle')!;
    const repeated = async () => (await getEvents(t.db, order.id)).filter((e) => e.kind === 'befund_wiederholt');
    expect(await repeated()).toHaveLength(0);

    const second = await production(['schnittstelle']);
    expect(await orders()).toHaveLength(2);
    expect(await finding()).toMatchObject({ occurrences: 2, order_id: order.id, status: 'open' });
    expect(second.run.summary.befunde).toMatchObject([{ auftrag: order.no, neu: false }]);
    expect(await repeated()).toHaveLength(1);
    expect((await repeated())[0]!.message).toContain('erneut festgestellt (Produktion, Version v1)');

    // Derselbe Stand, derselbe Fehler: Der Auftrag wird nicht bei jedem Lauf erneut beschrieben.
    await production(['schnittstelle']);
    expect(await repeated()).toHaveLength(1);
    expect((await finding()).occurrences).toBe(3);

    // Besteht der Fehler in einer neuen Version weiter, erfährt es der Auftrag.
    site.version = 'v2';
    await production(['schnittstelle']);
    expect(await repeated()).toHaveLength(2);
    expect((await finding()).version_last).toBe('v2');
    expect(await orders()).toHaveLength(2);
  });

  it('lässt den Befund offen, solange der Auftrag läuft – auch wenn der Fehler nicht mehr auftritt', async () => {
    const { run } = await production(['schnittstelle']);
    expect(run.status).toBe('passed');
    // Erledigt ist der Befund erst mit der erneuten Prüfung der veröffentlichten Korrektur durch den Auftrag.
    expect((await open(deps)).map((f) => f.case_id).sort()).toEqual(['schnittstelle', 'start']);
  });

  it('legt nach dem Abbruch des Auftrags durch eine Person keinen neuen von selbst an', async () => {
    site.defects.add('serverfehler');
    const order = (await orders())[1]!;
    await cancelOrder(t.db, order.id, 'Prüfperson', 'wird anders gelöst');
    const { run } = await production(['schnittstelle']);
    expect(run.summary.befunde).toMatchObject([{ fall: 'schnittstelle', auftrag: null, neu: false }]);
    expect(await orders()).toHaveLength(2);
    const finding = (await open(deps)).find((f) => f.case_id === 'schnittstelle')!;

    // Die Übergabe von Hand bleibt möglich.
    const next = await handOver(deps, finding.id, 'Prüfperson');
    expect(next).toMatchObject({ status: 'released', origin: 'qa' });
    expect(await orders()).toHaveLength(3);
    // Ein zweiter Klick legt keinen weiteren Auftrag an.
    expect((await handOver(deps, finding.id, 'Prüfperson')).id).toBe(next.id);
    await cancelOrder(t.db, next.id, 'Prüfperson', 'Test beendet');
  });

  it('schließt den Befund von selbst, wenn der Prüffall wieder besteht und kein Auftrag dazu läuft', async () => {
    const { run } = await production(['schnittstelle']);
    expect(run.status).toBe('passed');
    expect((await open(deps)).map((f) => f.case_id)).toEqual(['start']);
    const fixed = (await listFindings(t.db, { status: 'fixed' }))[0]!;
    expect(fixed.case_id).toBe('schnittstelle');
    expect(fixed.detail.behoben_mit_lauf).toBe(run.id);
  });

  it('öffnet den Befund wieder, wenn der Fehler zurückkehrt', async () => {
    site.defects.add('serverfehler');
    await production(['schnittstelle']);
    const finding = (await open(deps)).find((f) => f.case_id === 'schnittstelle')!;
    expect(finding.occurrences).toBe(6);
    // Der Auftrag dazu wurde von einer Person abgebrochen: Es entsteht kein neuer von selbst.
    expect(await orders()).toHaveLength(3);
  });

  it('legt für lokale Läufe nie einen Auftrag an', async () => {
    site.defects.add('verweis');
    const { run } = await runNow(deps, { env: 'local', baseUrl: site.url, scope: 'auswahl', cases: ['start'] });
    expect(run.status).toBe('failed');
    expect(await orders()).toHaveLength(3);
    expect((await open(deps)).find((f) => f.env === 'local')).toMatchObject({ order_id: null, signature: expect.stringContaining('seite|verweis|/|') });
  });

  it('erzeugt für zurückgestellte Befunde keinen Auftrag – nach dem Wiederöffnen schon', async () => {
    site.defects.add('verweis');
    const finding = (await open(deps)).find((f) => f.signature.startsWith('seite|verweis'))!;
    await setFindingStatus(t.db, finding.id, 'ignored');
    const ignored = await production(['start']);
    expect(ignored.run.status).toBe('failed');
    expect(ignored.run.summary.befunde).toMatchObject([{ id: finding.id, auftrag: null, neu: false }]);
    expect(await orders()).toHaveLength(3);
    expect((await listFindings(t.db, { status: 'ignored' })).map((f) => f.id)).toEqual([finding.id]);

    await setFindingStatus(t.db, finding.id, 'open');
    const reopened = await production(['start']);
    const all = await orders();
    expect(all).toHaveLength(4);
    expect(reopened.run.summary.befunde).toMatchObject([{ id: finding.id, auftrag: all[3]!.no }]);
    expect(all[3]!.context).toContain('Der Verweis /gibt-es-nicht führt ins Leere (HTTP 404).');
    expect(all[3]!.context).toContain('### Erwartetes Ergebnis\nerreichbare Seite');
    await cancelOrder(t.db, all[3]!.id, 'Prüfperson', 'Test beendet');
  });

  it('prüft eine Korrektur mit dem betroffenen Prüffall – oder mit dem Rauchtest, wenn der Fall dort nicht vorgesehen ist', async () => {
    site.defects.add('speichern');
    await runNow(deps, { env: 'acceptance', baseUrl: site.url, scope: 'auswahl', cases: ['formular'], trigger: 'schedule' });
    const finding = (await open(deps)).find((f) => f.case_id === 'formular')!;
    const order = (await getOrder(t.db, finding.order_id!))!;
    const product = (await import('../../src/lead/products.js').then((m) => m.getProduct(t.db, TARGET)))!;
    const gateway = createQaGateway(deps);
    expect(await gateway.hasCatalog(product)).toBe(true);

    const inAcceptance = await gateway.requestRecheck({ order, product, env: 'acceptance' });
    expect(await getRun(t.db, inAcceptance)).toMatchObject({ trigger: 'recheck', scope: 'auswahl', cases: ['formular'], order_id: order.id, status: 'queued' });
    // Höchstens ein offener Lauf je Auftrag und Umgebung.
    expect(await gateway.requestRecheck({ order, product, env: 'acceptance' })).toBe(inAcceptance);
    expect((await gateway.status(inAcceptance))!.status).toBe('queued');

    // Der Fehler besteht noch: Die erneute Prüfung scheitert und nennt Schritte und Protokoll für die Nachbesserung.
    await executeRun(deps, inAcceptance);
    const failed = (await gateway.status(inAcceptance))!;
    expect(failed.status).toBe('failed');
    expect(failed.summary).toContain('0 von 1 Prüfungen bestanden, 1 fehlgeschlagen');
    expect(failed.detail).toContain('Prüffall formular (desktop)');
    expect(failed.detail).toContain('Abruf: POST /formular → HTTP 500');

    // Der Fall verändert Daten und ist für die Live-Version nicht vorgesehen: Dort läuft der Rauchtest.
    site.defects.clear();
    const inProduction = await gateway.requestRecheck({ order, product, env: 'production' });
    const run = (await executeRun(deps, inProduction))!;
    expect(run).toMatchObject({ scope: 'rauchtest', cases: null, status: 'passed' });
    expect(describeRun(run)).toContain('Der Prüffall formular ist für die Umgebung Produktion nicht vorgesehen; geprüft wurde der Rauchtest.');
    await gateway.resolve(order, run.id);
    expect((await listFindings(t.db, { status: 'fixed' })).some((f) => f.id === finding.id)).toBe(true);
    await cancelOrder(t.db, order.id, 'Prüfperson', 'Test beendet');
  }, SLOW);
});

describe('Voraussetzungen eines Prüffalls', () => {
  let t: TestDb;
  let deps: QaDeps;
  const cases = `faelle:
  - id: ohne-daten
    titel: Gespeicherte Eingabe ansehen
    funktionen: [formular]
    ansichten: [desktop]
    voraussetzung:
      oeffne: /formular
      sichtbar: { text: 'Gespeichert:' }
      sonst: Es ist noch keine Eingabe gespeichert.
    schritte:
      - oeffne: /formular
      - klick: { text: 'Gespeichert:' }
  - id: mit-daten
    titel: Gespeicherte Eingabe ansehen (vorhanden)
    funktionen: [formular]
    ansichten: [desktop]
    voraussetzung:
      oeffne: /formular?gespeichert=vorhanden
      sichtbar: { text: 'Gespeichert: vorhanden' }
      sonst: Es ist noch keine Eingabe gespeichert.
    schritte:
      - oeffne: /formular?gespeichert=vorhanden
      - erwarte_text: 'Gespeichert: vorhanden'
`;
  beforeAll(async () => {
    t = await createTestDb();
    deps = await qaDeps(t, writeCatalog({ cases }));
    await registerTarget(t, { acceptance: site.url, production: site.url });
  });
  afterAll(() => t.drop());

  it('meldet einen Fall als nicht geprüft, wenn dem geprüften System die Voraussetzung fehlt – ohne Befund und ohne Auftrag', async () => {
    const { run, results } = await runNow(deps, { env: 'production', baseUrl: site.url, trigger: 'schedule' });
    expect(run.status).toBe('passed');
    expect(results.map((r) => `${r.case_id}:${r.status}`).sort()).toEqual(['mit-daten:pass', 'ohne-daten:skipped']);
    expect(results.find((r) => r.case_id === 'ohne-daten')!.message).toBe('Voraussetzung nicht erfüllt: Es ist noch keine Eingabe gespeichert.');
    expect(describeRun(run)).toBe('1 von 2 Prüfungen bestanden, 1 nicht geprüft');
    expect(await listFindings(t.db)).toEqual([]);
    expect((await t.db.query('select 1 from orders')).rowCount).toBe(0);
  });

  it('wertet eine erneute Prüfung, deren Fall nicht prüfbar war, nicht als bestanden', async () => {
    const { run } = await runNow(deps, { env: 'acceptance', baseUrl: site.url, scope: 'auswahl', cases: ['ohne-daten', 'mit-daten'], trigger: 'recheck' });
    expect(run.status).toBe('error');
    expect(run.error).toBe('Die erneute Prüfung ist unvollständig: Voraussetzung nicht erfüllt: Es ist noch keine Eingabe gespeichert.');
  });
});

describe('Zeitplan der Prüfinstanz', () => {
  let t: TestDb;
  let deps: QaDeps;
  beforeAll(async () => {
    t = await createTestDb();
    deps = await qaDeps(t, catalogDir);
    await registerTarget(t, { acceptance: site.url, production: site.url });
  });
  afterAll(() => t.drop());

  const runs = async (ids: string[]) => (await Promise.all(ids.map((id) => getRun(t.db, id)))).map((r) => ({ env: r!.env, scope: r!.scope, trigger: r!.trigger })).sort((a, b) => a.env.localeCompare(b.env));
  const execute = async (ids: string[]) => {
    for (const id of ids) expect((await executeRun(deps, id))!.status).toBe('passed');
  };
  const age = (minutes: number) => t.db.query(`update qa_run set requested_at = requested_at - make_interval(mins => $1)`, [minutes]);

  it('prüft beide Umgebungen beim ersten Takt vollständig und fordert nichts doppelt an', async () => {
    const first = await scheduleDue(deps);
    expect(await runs(first)).toEqual([
      { env: 'acceptance', scope: 'vollstaendig', trigger: 'schedule' },
      { env: 'production', scope: 'vollstaendig', trigger: 'schedule' },
    ]);
    // Solange die Läufe ausstehen, kommt nichts hinzu.
    expect(await scheduleDue(deps)).toEqual([]);
    await execute(first);
    expect(await scheduleDue(deps)).toEqual([]);
  });

  it('prüft nach einer Veröffentlichung die neue Version vollständig', async () => {
    site.version = 'v2';
    const after = await scheduleDue(deps);
    expect(await runs(after)).toEqual([
      { env: 'acceptance', scope: 'vollstaendig', trigger: 'release' },
      { env: 'production', scope: 'vollstaendig', trigger: 'release' },
    ]);
    await execute(after);
    expect((await getRun(t.db, after[0]!))!.version).toBe('v2');
    site.version = 'v2';
    expect(await scheduleDue(deps)).toEqual([]);
  });

  it('prüft die Live-Version regelmäßig mit dem Rauchtest und beide Umgebungen regelmäßig vollständig', async () => {
    site.version = 'v2';
    await age(61);
    const smoke = await scheduleDue(deps);
    expect(await runs(smoke)).toEqual([{ env: 'production', scope: 'rauchtest', trigger: 'schedule' }]);
    await execute(smoke);

    await age(24 * 60);
    const full = await scheduleDue(deps);
    expect(await runs(full)).toEqual([
      { env: 'acceptance', scope: 'vollstaendig', trigger: 'schedule' },
      { env: 'production', scope: 'vollstaendig', trigger: 'schedule' },
    ]);
  });
});
