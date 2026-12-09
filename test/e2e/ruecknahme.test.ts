import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOrder, getEvents } from '../../src/lead/orders.js';
import { saveRefs } from '../../src/lead/products.js';
import { type HostingDeployment, type HostingProvider } from '../../src/lead/providers/types.js';
import { registerTarget } from '../helpers/qa.js';
import { TestSite } from '../helpers/web.js';

/* Rücknahme eines Releases über die Oberfläche: Die Seite zeigt Projekt, konkrete Änderung und Rückweg; zurückgesetzt
 * wird erst nach der Bestätigung durch eine Person und nur für genau den angezeigten Stand. Der Hosting-Anbieter ist
 * hier ein Platzhalter mit zwei Deployments; den Ablauf mit nachgebildetem Anbieter prüft test/e2e/leitagent.test.ts. */

const FAST = { maxFixAttempts: 3, maxStepAttempts: 3, pollSeconds: 0 };
const COMMIT = { alt: 'a'.repeat(40), neu: 'b'.repeat(40) };

const site = new TestSite();
const rollbacks: string[] = [];
let live = 'dep-2';
let building = false;

const deployment = (id: string, commit: string, createdAt: string): HostingDeployment => ({
  id,
  commit,
  createdAt,
  url: null,
  canRollback: true,
  state: live === id ? 'success' : 'removed',
  rawStatus: live === id ? 'SUCCESS' : 'REMOVED',
});

const hosting = {
  name: 'Railway',
  listDeployments: async () => [
    ...(building ? [{ ...deployment('dep-3', 'c'.repeat(40), '2026-12-03T00:00:00Z'), state: 'in_progress' as const, rawStatus: 'BUILDING' }] : []),
    deployment('dep-2', COMMIT.neu, '2026-12-02T00:00:00Z'),
    deployment('dep-1', COMMIT.alt, '2026-12-01T00:00:00Z'),
  ],
  rollback: async (id: string) => {
    rollbacks.push(id);
    live = id;
  },
} as unknown as HostingProvider;

let no: number;
let orderId: string;
let draftNo: number;

beforeAll(async () => {
  await site.start({ lead: { limits: FAST, hosting: async () => hosting } });
  const product = await registerTarget(site.t, { acceptance: 'http://127.0.0.1:9/abnahme', production: 'http://127.0.0.1:9/live' });
  await saveRefs(site.t.db, product.id, 'production', { projectRef: 'projekt-1', envRef: 'umgebung-live', serviceRef: 'dienst-web' });
  const base = { goal: 'Stand ausliefern.', context: '', acceptanceCriteria: '', kind: 'setup' as const, product: 'testziel', targetEnv: 'production' as const, createdBy: 'Prüfperson' };
  // Abgeschlossener Auftrag, dessen Release (dep-2) live ist; davor war dep-1 live.
  const order = await createOrder(site.t.db, { ...base, title: 'Zweites Release' });
  await site.t.db.query(`insert into order_step (order_id, seq, kind, title, params, status, result) values ($1, 1, 'bereitstellung', 'Deployment (Produktion)', '{"env":"production"}', 'done', $2)`, [
    order.id,
    JSON.stringify({ deployment: 'dep-2', stand: COMMIT.neu, rueckweg: 'dep-1' }),
  ]);
  await site.t.db.query(`update orders set status = 'done', finished_at = now() where id = $1`, [order.id]);
  no = order.no;
  orderId = order.id;
  draftNo = (await createOrder(site.t.db, { ...base, title: 'Noch nicht ausgeliefert' })).no;
}, 120_000);
afterAll(() => site.stop(), 60_000);

describe('Rücknahme eines Releases über die Oberfläche', () => {
  it('bietet die Rücknahme nur am abgeschlossenen Auftrag mit Release in die Produktion an', async () => {
    const operator = await site.loggedIn('operator');
    expect((await operator.get(`/auftraege/${no}`)).body).toContain(`href="/auftraege/${no}/ruecknahme"`);
    expect((await operator.get(`/auftraege/${draftNo}`)).body).not.toContain('/ruecknahme');
    const none = await operator.get(`/auftraege/${draftNo}/ruecknahme`);
    expect(none.status).toBe(200);
    expect(none.body).toContain(`Auftrag ${draftNo} hat kein Release in die Produktion ausgeliefert.`);
    expect(none.body).not.toContain('name="hash"');
    // Lesekonten sehen den Verweis nicht und erreichen die Seite nicht.
    const viewer = await site.loggedIn('viewer');
    expect((await viewer.get(`/auftraege/${no}`)).body).not.toContain('/ruecknahme');
    expect((await viewer.get(`/auftraege/${no}/ruecknahme`)).status).toBe(403);
    expect((await viewer.post(`/auftraege/${no}/ruecknahme`, { grund: 'Fehler in der Berechnung', hash: 'x' })).status).toBe(403);
  });

  it('meldet keinen Abbruch, wenn der Auftrag bereits abgeschlossen ist', async () => {
    // Eine noch offene Seite kann das Formular zum Abbrechen zeigen, obwohl der Auftrag inzwischen fertig ist.
    const operator = await site.loggedIn('operator');
    const late = await operator.postAndFollow(`/auftraege/${no}/abbrechen`, { grund: 'Seite war noch offen' });
    expect(late.body).toContain('Der Auftrag ist inzwischen abgeschlossen oder abgebrochen; es wurde nichts geändert.');
    expect(late.body).not.toContain('Auftrag abgebrochen.');
    expect((await site.t.db.query<{ status: string }>('select status from orders where id = $1', [orderId])).rows[0]!.status).toBe('done');
    expect((await site.t.db.query(`select 1 from audit_event where action = 'auftrag.abbrechen' and subject_id = $1`, [orderId])).rowCount).toBe(0);
  });

  it('zeigt Projekt, konkrete Änderung und Rückweg und ändert ohne Bestätigung des angezeigten Stands nichts', async () => {
    const operator = await site.loggedIn('operator');
    const page = await operator.get(`/auftraege/${no}/ruecknahme`);
    for (const part of [
      'Testziel (Produktion)',
      `Produktion von Testziel vom Deployment dep-2 (Stand bbbbbbb, Auftrag ${no}) auf das frühere Deployment dep-1 (Stand aaaaaaa) zurücksetzen`,
      'Deployment dep-2 (Stand bbbbbbb) beim Hosting-Anbieter erneut ausliefern',
      'Der Code im Repository bleibt unverändert',
    ]) {
      expect(page.body).toContain(part);
    }
    // Ohne Grund, ohne oder mit anderem Stand als dem angezeigten wird nichts zurückgesetzt.
    const hash = /name="hash" value="([0-9a-f]{64})"/.exec(page.body)![1]!;
    expect((await operator.postAndFollow(`/auftraege/${no}/ruecknahme`, { grund: '', hash })).body).toContain('Für die Rücknahme eines Releases wird ein Grund gebraucht.');
    expect((await operator.postAndFollow(`/auftraege/${no}/ruecknahme`, { grund: 'Fehler in der Berechnung' })).body).toContain('Der Stand der Produktion hat sich seit der Anzeige geändert.');
    expect((await operator.postAndFollow(`/auftraege/${no}/ruecknahme`, { grund: 'Fehler in der Berechnung', hash: 'f'.repeat(64) })).body).toContain('Der Stand der Produktion hat sich seit der Anzeige geändert.');
    // Läuft gerade ein Deployment, wartet die Rücknahme dessen Abschluss ab.
    building = true;
    expect((await operator.get(`/auftraege/${no}/ruecknahme`)).body).toContain('läuft gerade das Deployment dep-3 (BUILDING). Bitte dessen Abschluss abwarten.');
    expect((await operator.postAndFollow(`/auftraege/${no}/ruecknahme`, { grund: 'Fehler in der Berechnung', hash })).body).toContain('Bitte dessen Abschluss abwarten.');
    building = false;
    expect(rollbacks).toEqual([]);
  });

  it('setzt nach der Bestätigung zurück, hält Person und Grund fest und meldet das Ergebnis der Prüfung im Protokoll', async () => {
    const operator = await site.loggedIn('operator');
    const hash = /name="hash" value="([0-9a-f]{64})"/.exec((await operator.get(`/auftraege/${no}/ruecknahme`)).body)![1]!;
    const done = await operator.postAndFollow(`/auftraege/${no}/ruecknahme`, { grund: 'Fehler in der Berechnung', hash });
    expect(done.body).toContain('Rücknahme ausgelöst: Die Produktion wird auf das Deployment dep-1 zurückgesetzt.');
    expect(rollbacks).toEqual(['dep-1']);
    const taken = (await getEvents(site.t.db, orderId)).find((e) => e.kind === 'release_zurueckgenommen')!;
    expect(taken.actor).toBe('operator@pruefung.test');
    expect(taken.message).toContain('Grund: Fehler in der Berechnung');
    const audit = await site.t.db.query<{ actor: string }>(`select actor from audit_event where action = 'auftrag.ruecknahme' and subject_id = $1`, [orderId]);
    expect(audit.rows).toEqual([{ actor: 'operator@pruefung.test' }]);
    // Die Adresse des Testziels ist ohne HTTPS: Die Prüfung nach der Rücknahme benennt das, statt Erfolg zu melden.
    const checked = await site.until('Prüfergebnis der Rücknahme', async () => (await getEvents(site.t.db, orderId)).find((e) => e.kind === 'ruecknahme_geprueft'));
    expect(checked.message).toContain('Rücknahme nicht bestätigt: HTTPS');
    expect((await operator.get(`/auftraege/${no}`)).body).toContain('Rücknahme nicht bestätigt: HTTPS');
    // Ein zweiter Versuch ändert nichts mehr.
    expect((await operator.get(`/auftraege/${no}/ruecknahme`)).body).toContain('läuft bereits auf dem Deployment dep-1');
    expect((await operator.postAndFollow(`/auftraege/${no}/ruecknahme`, { grund: 'Noch einmal', hash })).body).toContain('läuft bereits auf dem Deployment dep-1');
    expect(rollbacks).toEqual(['dep-1']);
  });
});
