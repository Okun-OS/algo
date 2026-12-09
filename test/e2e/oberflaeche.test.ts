import { type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOrder } from '../../src/lead/orders.js';
import { getProduct } from '../../src/lead/products.js';
import { TestLead } from '../helpers/lead.js';
import { PASSWORD, TestSite, clickRemote, deadline } from '../helpers/web.js';

/* Die gemeinsame Oberfläche mit Anmeldung (Spezifikation §10) und der Ablauf eines Auftrags über die
 * Oberfläche: Freigabe für genau die angezeigte Aktion, Übergabe vor der Aktion, Übernahme im selben Tab
 * über die Live-Ansicht, Rückgabe und Fortsetzung. Die Anbieter sind nachgebildet (Simulationsprodukte). */

const FAST = { maxFixAttempts: 3, maxStepAttempts: 3, pollSeconds: 0 };

const site = new TestSite();

beforeAll(async () => {
  await site.start({ lead: { limits: FAST } });
}, 120_000);

afterAll(async () => {
  await site.stop();
}, 120_000);

const db = () => site.t.db;

/** Alles, was die Anwendung gespeichert hat – für die Prüfung, dass Eingaben und Zugangswerte nirgends stehen. */
async function everythingStored(): Promise<string> {
  const parts: string[] = [];
  for (const table of ['orders', 'order_step', 'order_event', 'approval', 'handover', 'job', 'browser_session', 'product', 'product_env', 'audit_event']) {
    const rows = await db().query(`select row_to_json(x)::text as j from ${table} x`);
    parts.push(...rows.rows.map((r) => (r as { j: string }).j));
  }
  return parts.join('\n');
}

type NewOrderInput = { produkt: string; art: 'development' | 'setup'; titel: string; ziel: string; umgebung?: 'production' };

const createAndRelease = (page: Page, input: NewOrderInput): Promise<number> => createAndReleaseOn(site, page, input);

async function createAndReleaseOn(target: TestSite, page: Page, input: NewOrderInput): Promise<number> {
  await page.goto(`${target.base}/auftraege/neu`);
  await page.selectOption('#produkt', input.produkt);
  await page.selectOption('#art', input.art);
  if (input.umgebung) await page.selectOption('#umgebung', input.umgebung);
  await page.fill('#titel', input.titel);
  await page.fill('#ziel', input.ziel);
  await page.fill('#kriterien', 'Der Funktionstest der Abnahmeumgebung besteht.');
  await page.click('text=Entwurf anlegen');
  await page.waitForURL(/\/auftraege\/\d+$/);
  const no = Number(/\/auftraege\/(\d+)$/.exec(page.url())![1]);
  await page.click('text=Auftrag freigeben');
  await page.waitForURL(/\/auftraege\/\d+$/);
  return no;
}

describe('Anmeldung und Schutz der Oberfläche', () => {
  it('leitet ohne Anmeldung zur Anmeldeseite und gibt über die Schnittstelle nichts heraus', async () => {
    const c = site.client();
    const page = await c.get('/auftraege');
    expect(page.status).toBe(303);
    expect(page.location).toBe('/anmelden?weiter=%2Fauftraege');
    expect((await c.get('/api/status')).status).toBe(401);
    const health = await c.get('/healthz');
    expect(health.status).toBe(200);
    expect(health.json()).toMatchObject({ status: 'ok', version: 'pruefstand-1' });
  });

  it('meldet an, setzt ein geschütztes Sitzungs-Cookie und meldet wieder ab', async () => {
    const c = site.client();
    const res = await c.login(site.email('operator'));
    expect(res.status).toBe(303);
    const setCookie = ([] as string[]).concat((res.headers['set-cookie'] as string[] | string | undefined) ?? []).find((h) => h.startsWith('okun_sitzung='))!;
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Lax/i);
    const home = await c.get('/');
    expect(home.status).toBe(200);
    expect(home.body).toContain('Prüfperson operator');
    // Das Sitzungs-Token steht nur als Prüfsumme in der Datenbank.
    const stored = await db().query(`select row_to_json(s)::text as j from app_session s`);
    expect(stored.rows.map((r) => (r as { j: string }).j).join('\n')).not.toContain(c.cookies.get('okun_sitzung')!);

    const out = await c.post('/abmelden');
    expect(out.location).toBe('/anmelden');
    expect((await c.get('/')).status).toBe(303);
  });

  it('weist falsche Kennwörter ab und sperrt das Konto nach fünf Fehlversuchen', async () => {
    const c = site.client();
    for (let i = 0; i < 5; i += 1) {
      const res = await c.login(site.email('viewer'), 'falsches-kennwort-123');
      expect(res.location).toContain('/anmelden');
    }
    const locked = await c.login(site.email('viewer'), PASSWORD);
    expect(locked.location).toContain('/anmelden');
    expect((await c.get(locked.location!)).body).toContain('vorübergehend gesperrt');
    await db().query(`update app_user set locked_until = null, failed_logins = 0 where email = $1`, [site.email('viewer')]);
    expect((await c.login(site.email('viewer'))).location).toBe('/');
    const audit = await db().query(`select action from audit_event where action like 'anmeldung%' and actor = $1`, [site.email('viewer')]);
    expect(audit.rows.map((r) => (r as { action: string }).action)).toEqual(expect.arrayContaining(['anmeldung.abgelehnt', 'anmeldung']));
  });

  it('nimmt schreibende Aufrufe nur mit dem Formularschutz der Sitzung an', async () => {
    const c = await site.loggedIn('operator');
    const form = { produkt: 'simulation-tarif', art: 'setup', titel: 'Ohne Formularschutz', ziel: 'Darf nicht entstehen' };
    const missing = await c.post('/auftraege/neu', form, { csrf: false });
    expect(missing.status).toBe(403);
    expect(missing.body).toContain('Formular ist abgelaufen');
    const foreign = await (await site.loggedIn('admin')).get('/');
    const wrong = await c.post('/auftraege/neu', form, { csrf: /name="_csrf" value="([^"]+)"/.exec(foreign.body)![1]! });
    expect(wrong.status).toBe(403);
    expect((await db().query(`select 1 from orders where title = 'Ohne Formularschutz'`)).rowCount).toBe(0);
  });

  it('setzt Schutzkopfzeilen ohne Inline-Skripte', async () => {
    const c = await site.loggedIn('viewer');
    const res = await c.get('/');
    const csp = String(res.headers['content-security-policy']);
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).toContain("frame-ancestors 'none'");
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.body).not.toMatch(/<script(?![^>]*\ssrc=)[^>]*>/);
    expect(res.body).not.toMatch(/\son[a-z]+="/);
  });

  it('sendet die Abschottung des Fensters nur dort, wo Browser sie beachten', async () => {
    const c = await site.loggedIn('viewer');
    const isolation = async (host: string) => (await c.get('/', { host })).headers['cross-origin-opener-policy'];
    expect(await isolation('127.0.0.1:8080')).toBe('same-origin');
    expect(await isolation('localhost:8080')).toBe('same-origin');
    // Unverschlüsselt unter einem anderen Namen – etwa zwischen Containern – ignorieren Browser die Angabe und
    // melden auf jeder Seite einen Fehler in der Konsole; die Prüfinstanz wertet ihn als Fehler der Seite.
    expect(await isolation('app:8080')).toBeUndefined();
    expect(await isolation('192.168.1.20:8080')).toBeUndefined();
  });

  it('beschränkt Funktionen nach Rolle', async () => {
    const viewer = await site.loggedIn('viewer');
    expect((await viewer.get('/auftraege')).status).toBe(200);
    expect((await viewer.get('/auftraege/neu')).status).toBe(403);
    expect((await viewer.post('/auftraege/neu', { produkt: 'simulation-tarif', art: 'setup', titel: 'Von Lesekonto', ziel: 'x' })).status).toBe(403);
    expect((await viewer.get('/verwaltung')).status).toBe(403);
    const operator = await site.loggedIn('operator');
    expect((await operator.get('/auftraege/neu')).status).toBe(200);
    expect((await operator.get('/verwaltung')).status).toBe(403);
    expect((await operator.get('/verwaltung/zugaenge')).status).toBe(403);
    const admin = await site.loggedIn('admin');
    expect((await admin.get('/verwaltung')).status).toBe(200);
    expect((await db().query(`select 1 from orders where title = 'Von Lesekonto'`)).rowCount).toBe(0);
  });

  it('lässt Testkonten nur Testdaten verändern', async () => {
    const real = await createOrder(db(), { title: 'Echter Auftrag', goal: 'Ziel', kind: 'setup', product: 'simulation-tarif', targetEnv: 'acceptance', createdBy: 'pruefung' });
    const test = await site.loggedIn('test');
    // Eigene Aufträge des Testkontos sind als Testdaten markiert und für andere standardmäßig ausgeblendet.
    const created = await test.post('/auftraege/neu', { produkt: 'simulation-tarif', art: 'setup', titel: 'Auftrag des Testkontos', ziel: 'Ziel' });
    expect(created.status).toBe(303);
    const mine = (await db().query<{ no: number; is_test: boolean }>(`select no, is_test from orders where title = 'Auftrag des Testkontos'`)).rows[0]!;
    expect(mine.is_test).toBe(true);
    const operator = await site.loggedIn('operator');
    expect((await operator.get('/auftraege')).body).not.toContain('Auftrag des Testkontos');
    expect((await operator.get('/auftraege?testdaten=1')).body).toContain('Auftrag des Testkontos');

    const refused = await test.postAndFollow(`/auftraege/${real.no}/abbrechen`, { grund: 'Versuch des Testkontos' });
    expect(refused.body).toContain('dürfen nur Testdaten verändern');
    expect((await db().query(`select status from orders where id = $1`, [real.id])).rows[0]).toMatchObject({ status: 'draft' });
    // Außerhalb der Produktion gibt es nur Testdaten: Dort erreicht das Testkonto auch das eigene Kennwort.
    // Eine ungültige Eingabe verändert nichts (so prüft es der Prüfkatalog).
    const tooLong = await test.postAndFollow('/konto/kennwort', { alt: PASSWORD, neu: 'x'.repeat(210), wiederholung: 'x'.repeat(210) });
    expect(tooLong.body).toContain('Das Kennwort ist zu lang.');
    await test.postAndFollow(`/auftraege/${mine.no}/abbrechen`, { grund: 'aufgeräumt' });
    expect((await db().query(`select status from orders where no = $1`, [mine.no])).rows[0]).toMatchObject({ status: 'cancelled' });
  });

  it('sperrt Testkonten in der Produktion alles, was echte Daten verändert', async () => {
    const prod = await new TestSite().start({ simulation: false, env: { OKUN_ENV: 'production', OKUN_BASE_URL: 'https://intelligence.beispiel.test' } });
    try {
      const test = await prod.loggedIn('test');
      const refused = await test.post('/konto/kennwort', { alt: PASSWORD, neu: 'Ein-neues-Kennwort-1', wiederholung: 'Ein-neues-Kennwort-1' });
      expect(refused.status).toBe(403);
      expect(refused.body).toContain('Testkonten der Prüfinstanz sind hier in der Produktion gesperrt');
      // Das Kennwort ist unverändert: Die Anmeldung gelingt weiter.
      await prod.loggedIn('test');
      // Lesen bleibt möglich – die Prüfinstanz prüft die Live-Version mit diesem Konto.
      const market = await test.get('/markt');
      expect(market.status).toBe(200);
      // Über HTTPS gilt die Abschottung des Fensters unabhängig vom Namen der Instanz.
      expect(market.headers['cross-origin-opener-policy']).toBe('same-origin');

      // In der Produktion entsteht kein Testkonto mit Verwaltungsrechten.
      const admin = await prod.loggedIn('admin');
      const created = await admin.postAndFollow('/verwaltung/nutzer', { email: 'pruef-verwaltung@pruefung.test', name: 'Prüfkonto', rolle: 'admin', kennwort: PASSWORD, testkonto: '1' });
      expect(created.body).toContain('Testkonten erhalten in der Produktion keine Verwaltungsrechte.');
      expect((await prod.t.db.query(`select 1 from app_user where email = 'pruef-verwaltung@pruefung.test'`)).rowCount).toBe(0);
    } finally {
      await prod.stop();
    }
  }, 120_000);

  it('gibt Inhalte aus Aufträgen und externen Quellen nur als Text aus', async () => {
    const attack = '<script>alert(1)</script><img src=x onerror=alert(2)>';
    const order = await createOrder(db(), { title: `Titel ${attack}`, goal: `Ziel ${attack}`, context: `Kontext ${attack}`, kind: 'setup', product: 'simulation-tarif', targetEnv: 'acceptance', createdBy: 'pruefung' });
    const c = await site.loggedIn('operator');
    for (const url of [`/auftraege/${order.no}`, '/auftraege', '/']) {
      const res = await c.get(url);
      expect(res.status).toBe(200);
      expect(res.body).not.toContain('<script>alert(1)');
      expect(res.body).not.toContain('<img src=x');
    }
    expect((await c.get(`/auftraege/${order.no}`)).body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('zeigt Zugänge nur mit Namen, Fingerabdruck und Prüfstand – nie den Wert', async () => {
    const admin = await site.loggedIn('admin');
    const secret = 're_GeheimerWert1234567890abcd';
    const saved = await admin.postAndFollow('/produkte/simulation-portal/geheimnis', { name: 'RESEND_API_KEY', umgebung: 'acceptance', wert: secret });
    expect(saved.body).toContain('in die geschützte Ablage übernommen');
    const product = (await getProduct(db(), 'simulation-portal'))!;
    for (const url of ['/produkte/simulation-portal', '/verwaltung/zugaenge', '/verwaltung/protokoll']) {
      const res = await admin.get(url);
      expect(res.status).toBe(200);
      expect(res.body).not.toContain(secret);
    }
    expect((await admin.get('/produkte/simulation-portal')).body).toContain('Fingerabdruck');
    expect(await everythingStored()).not.toContain(secret);
    expect((await site.service.lead.vault.get({ productId: product.id, env: 'acceptance', name: 'RESEND_API_KEY' }))!.reveal()).toBe(secret);
    // Lesekonten und die Bearbeitung hinterlegen keine Zugänge.
    const operator = await site.loggedIn('operator');
    expect((await operator.post('/produkte/simulation-portal/geheimnis', { name: 'RESEND_API_KEY', umgebung: 'acceptance', wert: 'x' })).status).toBe(403);
  });

  it('führt das Testsignal des Radars von der Erfassung bis zur Empfehlung aus', async () => {
    const admin = await site.loggedIn('admin');
    const res = await admin.postAndFollow('/verwaltung/selbsttest');
    expect(res.status).toBe(200);
    expect(res.body).toContain('Selbsttest des Radars');
    expect(res.body).toContain('Gleiche Daten und gleiche Regelversion ergeben dieselbe Bewertung.');
    expect(res.body).not.toContain('marke-schlecht');
  }, 60_000);
});

describe('Auftrag über die Oberfläche: Freigabe, Übernahme im selben Tab, Fortsetzung', () => {
  it('pausiert vor der Buchung eines kostenpflichtigen Tarifs; gebucht wird erst durch den Nutzer im übernommenen Fenster', async () => {
    const page = await site.page('operator');
    const product = (await getProduct(db(), 'simulation-tarif'))!;
    const no = await createAndRelease(page, { produkt: 'simulation-tarif', art: 'setup', titel: 'Tarifgrenze prüfen', ziel: 'Hosting für die Abnahme einrichten' });
    const order = await site.orderStatus(no, 'waiting_user');
    const world = await site.service.lead.simulation!.world(product);
    expect(world.railway.calls.upgrade ?? 0).toBe(0);

    // Die Auftragsseite aktualisiert sich selbst und führt zur Übergabe.
    await page.waitForSelector('text=Zur Übergabe');
    await page.click('text=Zur Übergabe');
    await page.waitForURL(/\/uebergabe\//);
    const message = await page.locator('#meldung').innerText();
    expect(message).toContain('Simulation · Tarifgrenze (Abnahme)');
    expect(message).toContain('Railway');
    expect(message).toMatch(/Tarif HOBBY buchen/);
    // Preis, Währung und Abrechnungsintervall, wie sie auf der Seite des Anbieters sichtbar sind.
    expect(message).toMatch(/5 \$ monatlich/);

    // Vor der Übernahme zeigt die Seite das Fenster nur an: Klicks erreichen die entfernte Seite nicht.
    const handover = (await db().query<{ id: string; browser_session_id: string }>(`select id, browser_session_id from handover where order_id = $1 and status = 'open'`, [order.id])).rows[0]!;
    await page.waitForFunction(() => Number((document.querySelector('[data-live]') as HTMLElement | null)?.dataset.bild ?? 0) > 0);
    await clickRemote(site, page, handover.browser_session_id, '#upgrade');
    await page.waitForTimeout(600);
    expect(world.railway.calls.upgrade ?? 0).toBe(0);
    expect(world.railway.plan).toBe('FREE');

    await page.click('text=Fenster übernehmen');
    await page.waitForSelector('[data-live][data-zustand="steuert"]');
    // Derselbe Tab: Die Sitzung des Auftrags steht weiterhin auf der Tarifseite des Anbieters.
    const session = (await db().query<{ controller: string; current_url: string; controller_id: string }>(`select controller, current_url, controller_id from browser_session where id = $1`, [handover.browser_session_id])).rows[0]!;
    expect(session.controller).toBe('user');
    expect(session.controller_id).toBe(site.users.operator!.id);
    expect(session.current_url).toContain('/workspace/plans');

    await clickRemote(site, page, handover.browser_session_id, '#upgrade');
    await site.until('Buchung im nachgebildeten Konto', async () => world.railway.plan === 'HOBBY');
    expect(world.railway.calls.upgrade).toBe(1);

    await page.click('text=Fertig, weiter');
    await page.waitForURL(new RegExp(`/auftraege/${no}$`));
    await site.orderStatus(no, 'done');
    await page.waitForSelector('text=Abgeschlossen');
    const events = (await db().query<{ message: string }>(`select message from order_event where order_id = $1 order by id`, [order.id])).rows.map((r) => r.message).join('\n');
    expect(events).toMatch(/Pausiert vor der Aktion.*Tarif HOBBY buchen.*5 \$ monatlich/);
    expect(events).toContain('Tarifstatus nach Rückgabe: HOBBY');
    // Der Agent hat nichts gebucht und nach der Rückgabe keine zweite Buchung ausgelöst.
    expect(world.railway.calls.upgrade).toBe(1);
    await page.context().close();
  }, 120_000);

  it('verlangt die Freigabe für genau die angezeigte Aktion und übernimmt den Zugang nach der Anmeldung im selben Tab', async () => {
    const page = await site.page('operator');
    const product = (await getProduct(db(), 'simulation-kampagnen'))!;
    const no = await createAndRelease(page, { produkt: 'simulation-kampagnen', art: 'development', titel: 'Kampagnenauswertung anbinden', ziel: 'Meta-Zugang für die Auswertung einrichten' });
    const order = await site.orderStatus(no, 'waiting_approval');
    const world = await site.service.lead.simulation!.world(product);

    // Die Freigabe nennt Projekt, konkrete Änderung und Rückweg.
    await page.waitForSelector('#freigabe');
    const box = await page.locator('main').innerText();
    expect(box).toContain('Simulation · Kampagnenauswertung (Abnahme)');
    expect(box).toMatch(/Meta-Zugang für Kampagnenauswertung .* mit den Berechtigungen ads_read erteilen/);
    expect(box).toMatch(/Zugang in den Meta-Business-Einstellungen widerrufen/);

    // Eine Freigabe mit anderem Inhalt als dem angezeigten gilt nicht.
    const approval = (await db().query<{ id: string; payload_hash: string }>(`select id, payload_hash from approval where order_id = $1 and status = 'pending'`, [order.id])).rows[0]!;
    const client = await site.loggedIn('operator');
    const stale = await client.postAndFollow(`/freigaben/${approval.id}`, { entscheidung: 'freigeben', hash: 'f'.repeat(64) });
    expect(stale.body).toMatch(/angezeigte/);
    expect((await db().query(`select status from approval where id = $1`, [approval.id])).rows[0]).toMatchObject({ status: 'pending' });
    // Lesekonten entscheiden keine Freigaben.
    const viewer = await site.loggedIn('viewer');
    expect((await viewer.post(`/freigaben/${approval.id}`, { entscheidung: 'freigeben', hash: approval.payload_hash })).status).toBe(403);

    await page.reload();
    await page.click('button[name="entscheidung"][value="freigeben"]');
    await site.orderStatus(no, 'waiting_user');
    await page.waitForSelector('text=Zur Übergabe');
    await page.click('text=Zur Übergabe');
    await page.waitForURL(/\/uebergabe\//);
    const message = await page.locator('#meldung').innerText();
    expect(message).toContain('Meta');
    expect(message).toMatch(/Bei Meta anmelden und den Zugang für Kampagnenauswertung freigeben/);

    const handover = (await db().query<{ id: string; browser_session_id: string }>(`select id, browser_session_id from handover where order_id = $1 and status = 'open'`, [order.id])).rows[0]!;
    const remote = (await site.service.lead.browser.attach(handover.browser_session_id))!;
    expect(remote.url()).toContain('/business/login');
    await page.click('text=Fenster übernehmen');
    await page.waitForSelector('[data-live][data-zustand="steuert"]');

    // Der Nutzer meldet sich im übernommenen Fenster an: Tastatureingaben gehen an genau diesen Tab.
    const typedEmail = 'vertrauliche.person@beispiel.test';
    await clickRemote(site, page, handover.browser_session_id, 'input[name="email"]');
    await page.keyboard.type(typedEmail);
    await site.until('E-Mail im entfernten Feld', async () => (await remote.locator('input[name="email"]').inputValue()) === typedEmail);
    await clickRemote(site, page, handover.browser_session_id, 'input[name="password"]');
    await page.keyboard.type('simulation');
    await site.until('Kennwort im entfernten Feld', async () => (await remote.locator('input[name="password"]').inputValue()) === 'simulation');
    await page.keyboard.press('Enter');
    await site.until('Anmeldung beim Anbieter', async () => remote.url().includes('/business/system-users'));
    await clickRemote(site, page, handover.browser_session_id, 'button[type="submit"]');
    await site.until('Token erzeugt', async () => (world.meta.calls.token ?? 0) === 1);
    const token = [...world.meta.tokens.keys()][0]!;

    await page.click('text=Fertig, weiter');
    await page.waitForURL(new RegExp(`/auftraege/${no}$`));
    await site.orderStatus(no, 'done');

    // Der angezeigte Zugang liegt in der geschützten Ablage und in der Zielumgebung – und sonst nirgends.
    expect((await site.service.lead.vault.get({ productId: product.id, env: 'acceptance', name: 'META_ACCESS_TOKEN' }))!.reveal()).toBe(token);
    expect([...world.railway.variables.values()].some((v) => v.META_ACCESS_TOKEN === token)).toBe(true);
    const stored = await everythingStored();
    expect(stored).not.toContain(token);
    expect(stored).not.toContain(typedEmail);
    await page.reload();
    const report = await page.locator('main').innerText();
    expect(report).toContain('META_ACCESS_TOKEN');
    expect(report).toMatch(/Abfrage me\/adaccounts autorisiert/);
    expect(report).not.toContain(token);
    // Die Anmeldung der Sitzung endet mit dem Auftrag: Der Browser ist geschlossen, sein Profil gelöscht.
    await site.until('Sitzung geschlossen', async () => (await db().query(`select 1 from browser_session where id = $1 and status = 'closed'`, [handover.browser_session_id])).rowCount === 1);
    await page.context().close();
  }, 180_000);

  it('gibt das Fenster nur der Person zurück, die es übernommen hat, und sperrt Eingaben anderer', async () => {
    const page = await site.page('operator');
    await site.service.lead.simulation!.reset('simulation-tarif', 'pruefung');
    const no = await createAndRelease(page, { produkt: 'simulation-tarif', art: 'setup', titel: 'Übernahme durch eine Person', ziel: 'Hosting einrichten' });
    const order = await site.orderStatus(no, 'waiting_user');
    const product = (await getProduct(db(), 'simulation-tarif'))!;
    const world = await site.service.lead.simulation!.world(product);
    const handover = (await db().query<{ id: string; browser_session_id: string }>(`select id, browser_session_id from handover where order_id = $1 and status = 'open'`, [order.id])).rows[0]!;
    await page.goto(`${site.base}/uebergabe/${handover.id}`);
    await page.click('text=Fenster übernehmen');
    await page.waitForSelector('[data-live][data-zustand="steuert"]');

    // Eine zweite Person sieht das Fenster, steuert es aber nicht und gibt es nicht zurück.
    const other = await site.page('test');
    const denied = await other.goto(`${site.base}/uebergabe/${handover.id}`);
    expect(denied!.status()).toBe(403);
    const admin = await site.page('admin');
    await admin.goto(`${site.base}/uebergabe/${handover.id}`);
    await admin.waitForFunction(() => Number((document.querySelector('[data-live]') as HTMLElement | null)?.dataset.bild ?? 0) > 0);
    expect(await admin.locator('[data-live]').getAttribute('data-zustand')).not.toBe('steuert');
    await clickRemote(site, admin, handover.browser_session_id, '#upgrade');
    await admin.waitForTimeout(600);
    expect(world.railway.plan).toBe('FREE');
    const second = await site.loggedIn('operator');
    await db().query(`update handover set taken_by = 'jemand.anderes@pruefung.test' where id = $1`, [handover.id]);
    const refused = await second.postAndFollow(`/uebergabe/${handover.id}/fertig`);
    expect(refused.body).toMatch(/Nur diese Person oder die Verwaltung/);
    expect((await db().query(`select status from handover where id = $1`, [handover.id])).rows[0]).toMatchObject({ status: 'user_controlling' });
    await db().query(`update handover set taken_by = $2 where id = $1`, [handover.id, site.email('operator')]);

    // Abbruch der Übergabe: Die Aktion unterbleibt, der Auftrag endet, die Sitzung wird geschlossen.
    await page.click('text=Abbrechen');
    await site.orderStatus(no, 'cancelled');
    expect(world.railway.calls.upgrade ?? 0).toBe(0);
    await site.until('Sitzung geschlossen', async () => (await db().query(`select 1 from browser_session where id = $1 and status = 'closed'`, [handover.browser_session_id])).rowCount === 1);
    await Promise.all([page.context().close(), other.context().close(), admin.context().close()]);
  }, 120_000);
});

describe('Neustart der Anwendung während der Übernahme', () => {
  it('erhält Tab, Eingaben und Übergabe; der Nutzer arbeitet im selben Fenster weiter und der Auftrag wird fortgesetzt', async () => {
    // Die nachgebildeten Anbieter gehören hier dem Test, damit sie den Neustart der Anwendung überdauern.
    const lead = await new TestLead().start();
    const app = await new TestSite().start({ simulation: false, db: lead.t, lead: lead.deps });
    try {
      await lead.register({ integrationen: ['resend'] });
      const page = await app.page('operator');
      const client = await app.loggedIn('operator');
      const no = await createAndReleaseOn(app, page, { produkt: 'testprodukt', art: 'development', titel: 'Versand anbinden', ziel: 'Transaktionsmails über Resend versenden' });
      let order = await app.orderStatus(no, 'waiting_approval', 'waiting_user');
      if (order.status === 'waiting_approval') {
        const approval = (await lead.t.db.query<{ id: string; payload_hash: string }>(`select id, payload_hash from approval where order_id = $1 and status = 'pending'`, [order.id])).rows[0]!;
        await client.postAndFollow(`/freigaben/${approval.id}`, { entscheidung: 'freigeben', hash: approval.payload_hash });
        order = await app.orderStatus(no, 'waiting_user');
      }
      const handover = (await lead.t.db.query<{ id: string; browser_session_id: string; reason: string }>(`select id, browser_session_id, reason from handover where order_id = $1 and status = 'open'`, [order.id])).rows[0]!;
      expect(handover.reason).toBe('login');
      await page.goto(`${app.base}/uebergabe/${handover.id}`);
      await page.click('text=Fenster übernehmen');
      await page.waitForSelector('[data-live][data-zustand="steuert"]');
      let remote = (await app.service.lead.browser.attach(handover.browser_session_id))!;
      await clickRemote(app, page, handover.browser_session_id, 'input[name="email"]');
      await page.keyboard.type('person@beispiel.test');
      await app.until('E-Mail im entfernten Feld', async () => (await remote.locator('input[name="email"]').inputValue()) === 'person@beispiel.test');
      const pid = (await lead.t.db.query<{ pid: number }>('select pid from browser_session where id = $1', [handover.browser_session_id])).rows[0]!.pid;

      // Neustart: Oberfläche, Hintergrundaufgaben und alle Verbindungen dieses Prozesses enden und beginnen neu.
      // Eigene Fristen: Bleibt einer der beiden Schritte hängen, nennt der Fehler ihn, und der Abbau unten läuft.
      await deadline('Beenden der Anwendung', 45_000, app.stopService());
      await deadline('Start der Anwendung', 45_000, app.boot());

      // Dieselbe Übergabe, derselbe Browser-Prozess, derselbe Tab mit den bisherigen Eingaben.
      const after = (await lead.t.db.query<{ status: string; taken_by: string }>('select status, taken_by from handover where id = $1', [handover.id])).rows[0]!;
      expect(after).toMatchObject({ status: 'user_controlling', taken_by: app.email('operator') });
      expect((await lead.t.db.query(`select 1 from handover where order_id = $1`, [order.id])).rowCount).toBe(1);
      const session = (await lead.t.db.query<{ pid: number; status: string; controller: string }>('select pid, status, controller from browser_session where id = $1', [handover.browser_session_id])).rows[0]!;
      expect(session).toMatchObject({ pid, status: 'live', controller: 'user' });
      remote = (await app.service.lead.browser.attach(handover.browser_session_id))!;
      expect(await remote.locator('input[name="email"]').inputValue()).toBe('person@beispiel.test');
      // Solange der Nutzer steuert, führt der Agent auch nach dem Neustart nichts aus.
      await new Promise((r) => setTimeout(r, 1500));
      expect((await lead.t.db.query<{ status: string }>('select status from orders where id = $1', [order.id])).rows[0]!.status).toBe('waiting_user');
      expect(lead.resend.calls.api_key ?? 0).toBe(0);

      await page.goto(`${app.base}/uebergabe/${handover.id}`);
      await page.waitForSelector('[data-live][data-zustand="steuert"]');
      await clickRemote(app, page, handover.browser_session_id, 'input[name="password"]');
      await page.keyboard.type(lead.resend.password);
      await app.until('Kennwort im entfernten Feld', async () => (await remote.locator('input[name="password"]').inputValue()) === lead.resend.password);
      await page.keyboard.press('Enter');
      await app.until('Anmeldung beim Anbieter', async () => remote.url().includes('/dashboard/api-keys'));
      await page.click('text=Fertig, weiter');
      await app.orderStatus(no, 'done');
      // Nach der Rückgabe prüft der Agent den Zustand, legt den Schlüssel genau einmal an und belegt ihn mit dem Versandtest.
      expect(lead.resend.calls.api_key).toBe(1);
      expect(lead.resend.calls.email).toBe(1);
      const stored = await lead.everythingStored();
      expect(stored).not.toContain(lead.resend.password);
      for (const key of lead.resend.keys.keys()) expect(stored).not.toContain(key);
    } finally {
      await app.stop();
      await lead.stop();
    }
  }, 180_000);
});
