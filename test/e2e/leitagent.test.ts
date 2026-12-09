import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ControlLockedError } from '../../src/lead/browser.js';
import { PaymentBoundaryError } from '../../src/lead/guard.js';
import { cancelHandover, cancelOrder, createOrder, decideApproval, getEvents, releaseOrder, retryOrder, storeHandoverSecret } from '../../src/lead/orders.js';
import { getProduct } from '../../src/lead/products.js';
import { SecretValue } from '../../src/util/redact.js';
import { TestLead } from '../helpers/lead.js';

const NEW_ORDER = {
  title: 'Berechnung bereitstellen',
  goal: 'Der Endpunkt /api/funktion liefert das Ergebnis der Berechnung.',
  context: 'Testprodukt der Abnahme.',
  acceptanceCriteria: 'GET /api/funktion antwortet mit ok = true.',
  kind: 'development' as const,
  product: 'testprodukt',
  targetEnv: 'acceptance' as const,
  createdBy: 'Prüfperson',
};

type OrderOverrides = Partial<Omit<typeof NEW_ORDER, 'targetEnv' | 'kind'>> & { targetEnv?: 'acceptance' | 'production'; kind?: 'development' | 'setup' };

async function started(h: TestLead, overrides: OrderOverrides = {}) {
  const order = await createOrder(h.t.db, { ...NEW_ORDER, ...overrides });
  await releaseOrder(h.t.db, order.id, 'Prüfperson');
  return order;
}

describe('Durchgängiger Auftrag von der Freigabe bis zum geprüften Deployment', () => {
  const h = new TestLead();
  let orderId: string;
  beforeAll(async () => {
    await h.start();
    await h.register({ integrationen: ['resend'] });
    await h.vault.put({ productId: null, env: 'global', name: 'RESEND_ADMIN_KEY' }, new SecretValue(h.resend.adminKey));
    orderId = (await started(h)).id;
  });
  afterAll(() => h.stop());

  it('läuft ohne Rückfrage bis zum fachlich geprüften Deployment in der Abnahmeumgebung', async () => {
    const order = await h.drive(orderId);
    expect(order.obstacle).toBeNull();
    expect(order.status).toBe('done');
    expect((await h.steps(orderId)).map((s) => `${s.kind}:${s.status}`)).toEqual([
      'entwicklung:done', 'pruefungen:done', 'hosting:done', 'zugang:done', 'variablen:done', 'domain:done', 'bereitstellung:done', 'abnahme:done', 'abschluss:done',
    ]);
  });

  it('übergibt Ziel, Kontext und Abnahmekriterien an Claude Code und arbeitet im eigenen Branch', async () => {
    const order = await h.order(orderId);
    expect(order.branch).toMatch(new RegExp(`^okun/auftrag-${order.no}-`));
    expect(h.code.runs).toHaveLength(1);
    const prompt = h.code.runs[0]!.prompt;
    for (const part of [NEW_ORDER.goal, NEW_ORDER.context, NEW_ORDER.acceptanceCriteria]) expect(prompt).toContain(part);
    expect(h.code.runs[0]!.branch).toBe(order.branch);
    expect(order.pr_url).toContain('/pull/1');
    expect(order.code_session_id).toBe('sitzung-1');
  });

  it('richtet Hosting, Variablen und Adresse genau einmal ein und liefert den Stand des Auftragsbranches aus', async () => {
    const order = await h.order(orderId);
    expect(h.railway.projects).toHaveLength(1);
    expect(h.railway.projects[0]!.services).toHaveLength(1);
    expect(h.railway.calls.Deploy).toBe(1);
    expect(h.railway.deployments[0]!.commit).toBe(h.github.branches.get(order.branch!));
    const product = (await getProduct(h.t.db, 'testprodukt'))!;
    expect(product.hosting_project_ref).toBe(h.railway.projects[0]!.id);
    expect(product.envs.acceptance!.base_url).toBe(h.app.url);
    expect(h.app.version).toBe(h.github.branches.get(order.branch!));
  });

  it('setzt den Resend-Schlüssel im richtigen Dienst und belegt ihn mit einem Versandtest an die Testadresse', async () => {
    const key = (await h.vault.get({ productId: (await getProduct(h.t.db, 'testprodukt'))!.id, env: 'acceptance', name: 'RESEND_API_KEY' }))!;
    expect(h.resend.keys.get(key.reveal())).toMatchObject({ name: 'okun-testprodukt-acceptance', permission: 'sending_access' });
    const service = h.railway.projects[0]!.services[0]!;
    const env = h.railway.projects[0]!.environments.find((e) => e.name === 'acceptance')!;
    expect(h.railway.variables.get(`${env.id}|${service.id}`)).toEqual({ BETRIEBSART: 'abnahme', RESEND_API_KEY: key.reveal() });
    expect([...h.resend.emails.values()].map((m) => m.to)).toEqual(['delivered@resend.dev']);
    const step = (await h.steps(orderId)).find((s) => s.kind === 'zugang')!;
    expect(step.result).toMatchObject({ variable: 'RESEND_API_KEY', pruefung: 'Versandtest an delivered@resend.dev: zugestellt' });
  });

  it('nennt im Statusbericht Variablennamen und Prüfergebnis, aber keinen Schlüsselwert', async () => {
    const order = await h.order(orderId);
    expect(order.report!.variablen).toEqual([
      { name: 'BETRIEBSART', umgebung: 'Abnahme', status: 'gesetzt' },
      { name: 'RESEND_API_KEY', umgebung: 'Abnahme', status: 'gesetzt' },
    ]);
    expect(order.report!.zugaenge).toEqual([{ name: 'RESEND_API_KEY', umgebung: 'Abnahme', anbieter: 'resend', pruefung: expect.stringContaining('zugestellt') }]);
    expect(order.report!.adressen).toEqual([{ umgebung: 'Abnahme', adresse: h.app.url }]);
    const stored = await h.everythingStored();
    for (const secret of [...h.resend.keys.keys(), h.railway.token, h.github.token]) expect(stored).not.toContain(secret);
  });

  it('legt bei erneuter Ausführung nichts doppelt an', async () => {
    const before = { ...h.railway.calls };
    const again = await started(h, { title: 'Zweiter Auftrag' });
    expect((await h.drive(again.id)).status).toBe('done');
    expect(h.railway.projects).toHaveLength(1);
    expect(h.railway.projects[0]!.services).toHaveLength(1);
    expect(h.railway.calls.ProjectCreate).toBe(before.ProjectCreate);
    expect(h.railway.calls.ServiceCreate).toBe(before.ServiceCreate);
    expect(h.resend.calls.api_key).toBe(1);
    const step = (await h.steps(again.id)).find((s) => s.kind === 'hosting')!;
    expect(step.result!.zusammenfassung_schritt).toBe('Projekt, Umgebung und Dienst bestehen bereits; nichts angelegt.');
  });
});

describe('Abnahmeszenario: Testumgebung ohne Resend-Schlüssel und ohne Verwaltungsrecht', () => {
  const h = new TestLead();
  let orderId: string;
  beforeAll(async () => {
    await h.start();
    await h.register({ integrationen: ['resend'] });
    orderId = (await started(h)).id;
  });
  afterAll(() => h.stop());

  it('erkennt den fehlenden Zugang und übergibt die Anmeldung im Browser des Auftrags', async () => {
    const order = await h.drive(orderId);
    expect(order.status).toBe('waiting_user');
    const ho = (await h.handover(orderId))!;
    expect(ho).toMatchObject({ reason: 'login', provider: 'Resend', status: 'open' });
    expect(ho.detail).toMatchObject({ projekt: 'Testprodukt', umgebung: 'Abnahme', pruefung: 'Versandtest an delivered@resend.dev' });
    expect(ho.detail.erwartet_geheimnis).toMatchObject({ name: 'RESEND_API_KEY', env: 'acceptance' });
    expect(h.resend.calls.api_key).toBeUndefined();
  });

  it('legt den Schlüssel nach der Rückgabe selbst an, übernimmt ihn direkt in die Ablage und setzt den Auftrag fort', async () => {
    const { page } = await h.userTakesOver(orderId);
    expect(page.url()).toContain('/dashboard/login');
    await page.fill('input[name="password"]', h.resend.password);
    await page.click('button[type="submit"]');
    await h.userReturns(orderId);
    const order = await h.drive(orderId);
    expect(order.obstacle).toBeNull();
    expect(order.status).toBe('done');
    expect(h.resend.calls.api_key).toBe(1);
    const product = (await getProduct(h.t.db, 'testprodukt'))!;
    const key = (await h.vault.get({ productId: product.id, env: 'acceptance', name: 'RESEND_API_KEY' }))!;
    expect(h.resend.keys.get(key.reveal())).toMatchObject({ permission: 'sending_access' });
    expect(Object.values(h.railway.variables.values().next().value!)).toContain(key.reveal());
    expect([...h.resend.emails.values()]).toHaveLength(1);
    expect(await h.everythingStored()).not.toContain(key.reveal());
  });
});

describe('Abnahmeszenario: Meta fordert Anmeldung und Rechtefreigabe', () => {
  const h = new TestLead();
  let orderId: string;
  beforeAll(async () => {
    await h.start();
    await h.register({ integrationen: ['meta'] });
    orderId = (await started(h)).id;
  });
  afterAll(() => h.stop());

  it('legt neue Zugriffsrechte mit Projekt, Änderung und Rückweg zur Freigabe vor', async () => {
    const order = await h.drive(orderId);
    expect(order.status).toBe('waiting_approval');
    const ap = (await h.approval(orderId))!;
    expect(ap).toMatchObject({ action_class: 'rights_grant', project: 'Testprodukt (Abnahme)' });
    expect(ap.change).toContain('ads_read');
    expect(ap.rollback).toContain('widerrufen');
    expect(h.meta.calls.token).toBeUndefined();
  });

  it('übergibt nach der Freigabe den laufenden Tab für Anmeldung und Rechtefreigabe', async () => {
    await decideApproval(h.t.db, (await h.approval(orderId))!.id, true, 'Prüfperson');
    const order = await h.drive(orderId);
    expect(order.status).toBe('waiting_user');
    expect(await h.handover(orderId)).toMatchObject({ reason: 'login', provider: 'Meta' });
  });

  it('prüft den Zugang nach der Rückgabe mit einer autorisierten Abfrage und setzt den Auftrag fort', async () => {
    const { page } = await h.userTakesOver(orderId);
    await page.fill('input[name="password"]', h.meta.password);
    await page.click('button[type="submit"]');
    await page.click('button:has-text("Generate token")');
    await h.userReturns(orderId);
    const order = await h.drive(orderId);
    expect(order.obstacle).toBeNull();
    expect(order.status).toBe('done');
    expect(h.meta.calls.adaccounts).toBeGreaterThanOrEqual(1);
    const step = (await h.steps(orderId)).find((s) => s.kind === 'zugang')!;
    expect(step.result).toMatchObject({ variable: 'META_ACCESS_TOKEN', pruefung: expect.stringContaining('Abfrage me/adaccounts autorisiert') });
    const token = [...h.meta.tokens.keys()][0]!;
    expect(Object.values(h.railway.variables.values().next().value!)).toContain(token);
    expect(await h.everythingStored()).not.toContain(token);
  });

  it('meldet eine fehlende Berechtigung als erneuten Übergabepunkt statt den Auftrag fortzusetzen', async () => {
    const product = (await getProduct(h.t.db, 'testprodukt'))!;
    h.meta.tokens.get((await h.vault.get({ productId: product.id, env: 'acceptance', name: 'META_ACCESS_TOKEN' }))!.reveal())!.scopes = [];
    const second = await started(h, { title: 'Auftrag mit entzogener Berechtigung' });
    expect((await h.drive(second.id)).status).toBe('waiting_approval');
    await decideApproval(h.t.db, (await h.approval(second.id))!.id, true, 'Prüfperson');
    expect((await h.drive(second.id)).status).toBe('waiting_user');
    const ho = (await h.handover(second.id))!;
    expect(ho.reason).toBe('permission');
    expect(ho.detail.hinweis).toContain('mangels Berechtigung');
    // Der Nutzer hinterlegt den neuen Zugang im geschützten Feld der Übergabe.
    const fresh = `EAA${'b'.repeat(40)}`;
    h.meta.tokens.set(fresh, { valid: true, scopes: ['ads_read'] });
    await storeHandoverSecret(h.t.db, h.vault, ho.id, new SecretValue(fresh), 'Prüfperson');
    await h.userReturns(second.id);
    expect((await h.drive(second.id)).status).toBe('done');
    expect(await h.everythingStored()).not.toContain(fresh);
  });
});

describe('Abnahmeszenario: Die Einrichtung erfordert einen kostenpflichtigen Tarif', () => {
  const h = new TestLead();
  let orderId: string;
  beforeAll(async () => {
    await h.start();
    h.railway.plan = 'FREE';
    h.railway.projectRequiresPlan = 'HOBBY';
    await h.register();
    orderId = (await started(h)).id;
  });
  afterAll(() => h.stop());

  it('pausiert vor der Buchung und zeigt Projekt, Anbieter, Aktion, Preis, Währung und Intervall', async () => {
    const order = await h.drive(orderId);
    expect(order.status).toBe('waiting_user');
    const ho = (await h.handover(orderId))!;
    expect(ho).toMatchObject({ reason: 'payment', provider: 'Railway', price_amount: 5, price_currency: '$', billing_interval: 'monatlich', status: 'open' });
    expect(ho.detail).toMatchObject({ projekt: 'Testprodukt', umgebung: 'Abnahme' });
    expect(ho.action).toContain('upgrade');
    expect(h.railway.plan).toBe('FREE');
    expect(h.railway.calls.upgrade).toBeUndefined();
    expect(h.railway.projects).toHaveLength(0);
    const event = (await getEvents(h.t.db, orderId)).find((e) => e.kind === 'uebergabe')!;
    expect(event.message).toContain('Pausiert vor der Aktion – Testprodukt (Abnahme), Railway');
    expect(event.message).toContain('5 $ monatlich');
  });

  it('lässt den Agenten die kostenpflichtige Schaltfläche nicht betätigen, auch nicht über eine direkte Anfrage', async () => {
    const ho = (await h.handover(orderId))!;
    const agent = await h.browser.agent(ho.browser_session_id!);
    await expect(agent.click('#upgrade')).rejects.toBeInstanceOf(PaymentBoundaryError);
    // Unverdächtige Bedienelemente derselben Seite bleiben für den Agenten nutzbar.
    expect(await agent.click('#docs')).toBe(true);
    await agent.goto(`${h.railway.url}/workspace/plans`);
    const live = (await h.browser.live(ho.browser_session_id!))!;
    await live.page.evaluate(() => fetch('/workspace/plans/upgrade', { method: 'POST' }).catch(() => undefined));
    expect(h.railway.plan).toBe('FREE');
    expect(h.railway.calls.upgrade).toBeUndefined();
    await expect(agent.visible('#upgrade')).resolves.toBe(true);
    await expect(agent.click('#docs')).rejects.toBeInstanceOf(PaymentBoundaryError);
  });

  it('sperrt Eingaben und Schritte des Agenten, solange der Nutzer denselben Tab steuert', async () => {
    const before = (await h.handover(orderId))!;
    const { handover, page } = await h.userTakesOver(orderId);
    expect(handover.browser_session_id).toBe(before.browser_session_id);
    expect(page.url()).toBe(`${h.railway.url}/workspace/plans`);
    const agent = await h.browser.agent(handover.browser_session_id!);
    await expect(agent.click('#docs')).rejects.toBeInstanceOf(ControlLockedError);
    await expect(agent.goto(`${h.railway.url}/docs`)).rejects.toBeInstanceOf(ControlLockedError);
    const calls = JSON.stringify(h.railway.calls);
    expect((await h.drive(orderId)).status).toBe('waiting_user');
    expect(JSON.stringify(h.railway.calls)).toBe(calls);
  });

  it('prüft nach der Rückgabe den Tarifstatus und setzt den ursprünglichen Auftrag fort', async () => {
    const ho = (await h.handover(orderId))!;
    const live = (await h.browser.live(ho.browser_session_id!))!;
    await live.page.click('#upgrade');
    expect(h.railway.plan).toBe('HOBBY');
    await h.userReturns(orderId);
    const order = await h.drive(orderId);
    expect(order.obstacle).toBeNull();
    expect(order.status).toBe('done');
    expect(h.railway.calls.upgrade).toBe(1);
    expect(h.railway.projects).toHaveLength(1);
    const events = (await getEvents(h.t.db, orderId)).map((e) => `${e.kind}: ${e.message}`);
    expect(events).toContain('tarifstatus: Tarifstatus nach Rückgabe: HOBBY.');
  });

  it('bricht ohne Buchung ab, wenn der Nutzer die Übergabe abbricht', async () => {
    h.railway.plan = 'FREE';
    h.railway.projectRequiresPlan = 'PRO';
    h.railway.projects.length = 0;
    await h.t.db.query(`update product set hosting_project_ref = null`);
    await h.t.db.query(`update product_env set hosting_env_ref = null, service_ref = null`);
    const second = await started(h, { title: 'Auftrag mit Abbruch' });
    expect((await h.drive(second.id)).status).toBe('waiting_user');
    const upgrades = h.railway.calls.upgrade;
    await cancelOrder(h.t.db, second.id, 'Prüfperson', 'Buchung nicht gewünscht');
    const order = await h.drive(second.id);
    expect(order.status).toBe('cancelled');
    expect(h.railway.calls.upgrade).toBe(upgrades);
    expect(h.railway.projects).toHaveLength(0);
    expect(await h.handover(second.id)).toBeNull();
  });
});

describe('Abnahmeszenario: Der Agent startet während einer Übernahme neu', () => {
  const h = new TestLead();
  let orderId: string;
  beforeAll(async () => {
    await h.start();
    h.railway.plan = 'FREE';
    h.railway.projectRequiresPlan = 'HOBBY';
    await h.register();
    orderId = (await started(h)).id;
    await h.drive(orderId);
  });
  afterAll(() => h.stop());

  it('hält den Auftrag über den Neustart hinweg pausiert und behält Tab und Übergabe', async () => {
    const { handover, page } = await h.userTakesOver(orderId);
    await page.evaluate(() => {
      document.title = 'vom Nutzer berührt';
    });
    await h.restart();
    expect((await h.drive(orderId)).status).toBe('waiting_user');
    const after = (await h.handover(orderId))!;
    expect(after).toMatchObject({ id: handover.id, status: 'user_controlling', browser_session_id: handover.browser_session_id });
    const live = (await h.browser.live(after.browser_session_id!))!;
    expect(await live.page.title()).toBe('vom Nutzer berührt');
    await expect((await h.browser.agent(after.browser_session_id!)).click('#docs')).rejects.toBeInstanceOf(ControlLockedError);
    expect(h.railway.projects).toHaveLength(0);
  });

  it('prüft nach der Rückgabe den gespeicherten Schritt und setzt ohne doppelte Ressourcen fort', async () => {
    const ho = (await h.handover(orderId))!;
    const live = (await h.browser.live(ho.browser_session_id!))!;
    await live.page.click('#upgrade');
    await h.userReturns(orderId);
    await h.restart();
    const order = await h.drive(orderId);
    expect(order.obstacle).toBeNull();
    expect(order.status).toBe('done');
    expect(h.railway.calls.upgrade).toBe(1);
    expect(h.railway.projects).toHaveLength(1);
    expect(h.railway.projects[0]!.services).toHaveLength(1);
    expect(h.railway.calls.Deploy).toBe(1);
    expect(h.github.calls.pull_request).toBe(1);
    expect(h.code.runs).toHaveLength(1);
    const handovers = await h.t.db.query(`select status from handover where order_id = $1`, [orderId]);
    expect(handovers.rows).toEqual([{ status: 'returned' }]);
  });

  it('legt bei verlorener Sitzung einen neuen Übergabepunkt für denselben offenen Schritt an', async () => {
    h.railway.plan = 'FREE';
    h.railway.projectRequiresPlan = 'PRO';
    h.railway.projects.length = 0;
    await h.t.db.query(`update product set hosting_project_ref = null`);
    await h.t.db.query(`update product_env set hosting_env_ref = null, service_ref = null`);
    const second = await started(h, { title: 'Auftrag mit verlorener Sitzung' });
    expect((await h.drive(second.id)).status).toBe('waiting_user');
    const first = (await h.handover(second.id))!;
    await h.userTakesOver(second.id);
    const session = (await h.browser.get(first.browser_session_id!))!;
    await h.browser.detachAll();
    process.kill(session.pid!, 'SIGKILL');
    await new Promise((r) => setTimeout(r, 300));
    await h.restart();
    await h.t.db.query(`select 1`);
    const { enqueueAdvance } = await import('../../src/lead/orders.js');
    await enqueueAdvance(h.t.db, second.id);
    expect((await h.drive(second.id)).status).toBe('waiting_user');
    const next = (await h.handover(second.id))!;
    expect(next.id).not.toBe(first.id);
    expect(next).toMatchObject({ status: 'open', reason: 'payment', step_id: first.step_id });
    expect(next.browser_session_id).not.toBe(first.browser_session_id);
    const rows = await h.t.db.query(`select status from handover where order_id = $1 order by opened_at`, [second.id]);
    expect(rows.rows).toEqual([{ status: 'superseded' }, { status: 'open' }]);
    expect((await h.browser.get(first.browser_session_id!))!.status).toBe('lost');
    expect(h.railway.projects).toHaveLength(0);
  });
});

describe('Abnahmeszenario: Deployment erfolgreich, Funktionstest scheitert', () => {
  const h = new TestLead();
  beforeAll(async () => {
    await h.start();
    await h.register();
  });
  afterAll(() => h.stop());

  it('untersucht den Fehler, lässt ihn im Auftragsumfang beheben und schließt erst nach bestandener Prüfung ab', async () => {
    // Der erste Stand ist fachlich fehlerhaft, die Nachbesserung behebt ihn.
    h.code = Object.assign(h.code, {});
    const original = h.code.run.bind(h.code);
    h.code.run = async (task) => {
      const result = await original(task);
      if (h.code.runs.length === 1) h.app.broken.add(result.commit!);
      return result;
    };
    const order = await started(h);
    const finished = await h.drive(order.id);
    expect(finished.obstacle).toBeNull();
    expect(finished.status).toBe('done');
    expect(finished.fix_attempts).toBe(1);
    expect(h.code.runs).toHaveLength(2);
    const fix = h.code.runs[1]!;
    expect(fix.resumeSessionId).toBe('sitzung-1');
    expect(fix.prompt).toContain('Funktionstest: Berechnung');
    expect(fix.prompt).toContain('HTTP 500');
    expect(fix.prompt).toContain('Prüffall, der ein Wiederauftreten erkennt');
    expect(h.railway.deployments.map((d) => d.status)).toEqual(['REMOVED', 'SUCCESS']);
    const events = (await getEvents(h.t.db, order.id)).map((e) => e.kind);
    expect(events).toContain('nachbesserung');
    expect(h.app.broken.has(h.app.version)).toBe(false);
    expect(finished.report!.hinweise).toContain('Der Auftrag brauchte 1 Nachbesserungsrunde(n).');
  });

  it('bleibt mit konkret benanntem Hindernis offen, wenn die Nachbesserung den Fehler nicht behebt', async () => {
    h.code.run = async (task) => {
      h.code.runs.push(task);
      const commit = h.github.commit(task.branch);
      h.app.broken.add(commit);
      return { status: 'ok', sessionId: 'sitzung-2', commit, changed: true, summary: 'ohne Wirkung', costUsd: 0.1 };
    };
    const order = await started(h, { title: 'Auftrag mit hartnäckigem Fehler' });
    const stuck = await h.drive(order.id, 300);
    expect(stuck.status).toBe('blocked');
    expect(stuck.finished_at).toBeNull();
    expect(stuck.fix_attempts).toBe(3);
    expect(stuck.obstacle).toContain('Abnahme nicht bestanden: Funktionstest: Berechnung');
    expect(stuck.obstacle).toContain('Nach 3 Nachbesserungsrunden besteht der Fehler weiter.');
    const step = (await h.steps(order.id)).find((s) => s.status === 'blocked')!;
    expect(step.kind).toBe('abnahme');
    // Nach Behebung der Ursache lässt sich der Auftrag am offenen Schritt wieder aufnehmen.
    h.app.broken.clear();
    await retryOrder(h.t.db, order.id, 'Prüfperson');
    expect((await h.drive(order.id)).status).toBe('done');
  });

  it('erkennt ein ungültiges Zertifikat und eine nicht ausgelieferte Version', async () => {
    const { checkHttps, checkVersion } = await import('../../src/lead/verify.js');
    expect(await checkHttps(fetch, h.app.url)).toMatchObject({ ok: true, tatsaechlich: 'HTTP 200' });
    expect(await checkHttps(fetch, h.app.url.replace('https://localhost', 'https://127.0.0.2'))).toMatchObject({ ok: false });
    expect(await checkHttps(fetch, h.app.url.replace('https://', 'http://'))).toMatchObject({ ok: false, tatsaechlich: 'Die Adresse verwendet kein HTTPS.' });
    expect(await checkVersion(fetch, h.app.url, '/healthz', 'f'.repeat(40))).toMatchObject({ ok: false });
    expect(await checkVersion(fetch, h.app.url, '/healthz', h.app.version)).toMatchObject({ ok: true });
  });
});

describe('Freigaben für die Produktion', () => {
  const h = new TestLead();
  let orderId: string;
  beforeAll(async () => {
    await h.start();
    await h.register({ production: true });
    orderId = (await started(h, { targetEnv: 'production' })).id;
  });
  afterAll(() => h.stop());

  it('durchläuft zuerst die Abnahmeumgebung und legt die Live-Schaltung mit Rückweg vor', async () => {
    const order = await h.drive(orderId);
    expect(order.status).toBe('waiting_approval');
    expect(h.app.version).toBe(h.github.branches.get(order.branch!));
    expect(h.appProd.version).toBe('nicht ausgeliefert');
    const ap = (await h.approval(orderId))!;
    expect(ap).toMatchObject({ action_class: 'deploy', project: 'Testprodukt (Produktion)' });
    expect(ap.change).toContain('nach main zusammenführen und in die Produktion');
    expect(ap.rollback).toContain('kein früheres Deployment');
    expect(h.github.calls.merge).toBeUndefined();
  });

  it('bindet die Freigabe an den angezeigten Stand: Ein geänderter Branch braucht eine neue Freigabe', async () => {
    const first = (await h.approval(orderId))!;
    await decideApproval(h.t.db, first.id, true, 'Prüfperson');
    h.github.commit((await h.order(orderId)).branch!);
    expect((await h.drive(orderId)).status).toBe('waiting_approval');
    const second = (await h.approval(orderId))!;
    expect(second.id).not.toBe(first.id);
    expect(second.payload_hash).not.toBe(first.payload_hash);
    const states = await h.t.db.query(`select status from approval where order_id = $1 order by requested_at`, [orderId]);
    expect(states.rows).toEqual([{ status: 'void' }, { status: 'pending' }]);
    expect(h.github.calls.merge).toBeUndefined();
    expect(h.appProd.version).toBe('nicht ausgeliefert');
  });

  it('führt nach der Freigabe zusammen, liefert aus und prüft die Produktion', async () => {
    await decideApproval(h.t.db, (await h.approval(orderId))!.id, true, 'Prüfperson');
    const order = await h.drive(orderId);
    expect(order.obstacle).toBeNull();
    expect(order.status).toBe('done');
    expect(h.github.calls.merge).toBe(1);
    expect(h.appProd.version).toBe(h.github.branches.get('main'));
    expect(order.report!.adressen.map((a) => a.umgebung)).toEqual(['Abnahme', 'Produktion']);
  });

  it('setzt die Produktion bei nicht bestandener Abnahme auf den freigegebenen Rückweg zurück', async () => {
    const good = h.appProd.version;
    const second = await started(h, { targetEnv: 'production', title: 'Fehlerhafte Live-Schaltung' });
    expect((await h.drive(second.id)).status).toBe('waiting_approval');
    const ap = (await h.approval(second.id))!;
    expect(ap.rollback).toContain('Rückkehr auf das Deployment');
    // Der zusammengeführte Stand ist nur in der Produktion fehlerhaft.
    const mergeBefore = h.github.branches.get('main');
    await decideApproval(h.t.db, ap.id, true, 'Prüfperson');
    const watcher = setInterval(() => {
      const main = h.github.branches.get('main')!;
      if (main !== mergeBefore) h.appProd.broken.add(main);
    }, 1);
    const order = await h.drive(second.id, 300);
    clearInterval(watcher);
    const events = (await getEvents(h.t.db, second.id)).map((e) => e.kind);
    expect(events).toContain('zurueckgesetzt');
    expect(h.appProd.version).toBe(good);
    expect(order.status).not.toBe('done');
  });

  it('meldet eine abgelehnte Freigabe als Hindernis und führt nichts aus', async () => {
    const third = await started(h, { targetEnv: 'production', title: 'Abgelehnte Live-Schaltung' });
    await h.drive(third.id, 300);
    const merges = h.github.calls.merge;
    const ap = (await h.approval(third.id))!;
    await decideApproval(h.t.db, ap.id, false, 'Prüfperson');
    const order = await h.drive(third.id);
    expect(order.status).toBe('blocked');
    expect(order.obstacle).toContain('Freigabe abgelehnt durch Prüfperson');
    expect(h.github.calls.merge).toBe(merges);
  });
});

describe('Rücknahme eines Releases', () => {
  const h = new TestLead();
  let first: string;
  let second: string;
  const released = async (title: string) => {
    const order = await started(h, { targetEnv: 'production', title });
    expect((await h.drive(order.id, 300)).status).toBe('waiting_approval');
    await decideApproval(h.t.db, (await h.approval(order.id))!.id, true, 'Prüfperson');
    expect((await h.drive(order.id, 300)).status).toBe('done');
    return { id: order.id, version: h.appProd.version };
  };
  const checks = async () => {
    await h.t.db.query(`update job set run_at = now() where kind = 'lead.rollback_check' and status = 'queued'`);
    await h.worker.drain();
  };
  let versions: { first: string; second: string };
  beforeAll(async () => {
    await h.start();
    await h.register({ production: true });
    const a = await released('Erstes Release');
    const b = await released('Zweites Release');
    first = a.id;
    second = b.id;
    versions = { first: a.version, second: b.version };
  }, 120_000);
  afterAll(() => h.stop());

  it('nennt Projekt, konkrete Änderung und Rückweg, bevor etwas geändert wird', async () => {
    expect(versions.second).not.toBe(versions.first);
    const plan = await h.agent.planReleaseRollback(second);
    expect(plan.project).toBe('Testprodukt (Produktion)');
    expect(plan.change).toContain(`(Stand ${versions.second.slice(0, 7)}, Auftrag ${(await h.order(second)).no}) auf das frühere Deployment ${plan.target.id} (Stand ${versions.first.slice(0, 7)}) zurücksetzen`);
    expect(plan.rollback).toBe(`Deployment ${plan.live.id} (Stand ${versions.second.slice(0, 7)}) beim Hosting-Anbieter erneut ausliefern`);
    expect(h.appProd.version).toBe(versions.second);
  });

  it('nimmt nur das zuletzt ausgelieferte Release zurück und verlangt Grund und angezeigten Stand', async () => {
    // Das erste Release ist nicht mehr live; vor ihm gab es keinen Stand.
    await expect(h.agent.planReleaseRollback(first)).rejects.toThrow(/bestand in der Produktion von Testprodukt kein Deployment/);
    const plan = await h.agent.planReleaseRollback(second);
    await expect(h.agent.rollbackRelease(second, 'Prüfperson', ' ', plan.hash)).rejects.toThrow('Für die Rücknahme eines Releases wird ein Grund gebraucht.');
    await expect(h.agent.rollbackRelease(second, 'Prüfperson', 'Fehler in der Berechnung', 'anderer-stand')).rejects.toThrow('Der Stand der Produktion hat sich seit der Anzeige geändert.');
    // Ein Auftrag ohne Release in die Produktion hat nichts zurückzunehmen.
    const acceptanceOnly = await started(h, { title: 'Nur Abnahme' });
    expect((await h.drive(acceptanceOnly.id, 300)).status).toBe('done');
    await expect(h.agent.planReleaseRollback(acceptanceOnly.id)).rejects.toThrow(/hat kein Release in die Produktion ausgeliefert/);
    expect(h.appProd.version).toBe(versions.second);
  });

  it('setzt die Produktion auf den Stand vor dem Auftrag zurück und prüft Status, HTTPS und Funktionstest', async () => {
    const plan = await h.agent.planReleaseRollback(second);
    await h.agent.rollbackRelease(second, 'Prüfperson', 'Fehler in der Berechnung', plan.hash);
    expect(h.appProd.version).toBe(versions.first);
    await checks();
    const events = await getEvents(h.t.db, second);
    const taken = events.find((e) => e.kind === 'release_zurueckgenommen')!;
    expect(taken.actor).toBe('Prüfperson');
    expect(taken.message).toContain('Grund: Fehler in der Berechnung');
    const checked = events.find((e) => e.kind === 'ruecknahme_geprueft')!;
    expect(checked.message).toContain(`Rücknahme geprüft: Stand ${versions.first.slice(0, 7)} ist live`);
    expect(checked.data).toMatchObject({ bestanden: true });
    expect((checked.data as { pruefungen: { name: string; ok: boolean }[] }).pruefungen.map((c) => c.name)).toEqual(expect.arrayContaining(['Deployment-Status', 'HTTPS', 'Ausgelieferte Version']));
    // Der Auftrag bleibt abgeschlossen; ein zweiter Versuch ändert nichts mehr.
    expect((await h.order(second)).status).toBe('done');
    await expect(h.agent.rollbackRelease(second, 'Prüfperson', 'Fehler in der Berechnung')).rejects.toThrow(/läuft bereits auf dem Deployment .* dem Stand vor Auftrag/);
  });

  it('benennt, wenn der frühere Stand nach der Rücknahme nicht fehlerfrei läuft', async () => {
    const third = await released('Drittes Release');
    h.appProd.broken.add(versions.first);
    await h.agent.rollbackRelease(third.id, 'Prüfperson', 'Probe mit fehlerhaftem Altstand');
    for (let i = 0; i < 25; i += 1) await checks();
    const checked = (await getEvents(h.t.db, third.id)).find((e) => e.kind === 'ruecknahme_geprueft')!;
    expect(checked.message).toContain('Rücknahme nicht bestätigt:');
    expect(checked.message).toContain('Bitte den Stand beim Hosting-Anbieter prüfen.');
    expect(checked.data).toMatchObject({ bestanden: false });
    h.appProd.broken.delete(versions.first);
  });
});

describe('Eigene Domain: DNS-Einträge abgleichen und beim Nutzer anfordern', () => {
  const h = new TestLead();
  let orderId: string;
  beforeAll(async () => {
    await h.start();
    await h.register({ domain: 'app.beispiel.test' });
    orderId = (await started(h)).id;
  });
  afterAll(() => h.stop());

  it('nennt die zu setzenden Einträge und pausiert, statt eine DNS-Änderung selbst vorzunehmen', async () => {
    const order = await h.drive(orderId);
    expect(order.status).toBe('waiting_user');
    const ho = (await h.handover(orderId))!;
    expect(ho).toMatchObject({ reason: 'user_action', provider: 'DNS-Anbieter (manuell)', browser_session_id: null });
    expect(ho.detail.eintraege).toEqual([
      'CNAME app.beispiel.test → ziel.up.railway.app (Weiterleitung auf den Dienst)',
      expect.stringMatching(/^TXT _railway-verify\.app\.beispiel\.test → railway-verify=[0-9a-f]+ \(Besitznachweis\)$/),
    ]);
    expect(h.railway.customDomains).toHaveLength(1);
  });

  it('prüft nach der Rückgabe die öffentlichen Einträge und wartet, bis der Anbieter die Domain bestätigt', async () => {
    await h.userReturns(orderId);
    await h.t.db.query(`update job set run_at = now() where status = 'queued'`);
    await h.worker.drain();
    // Die Einträge fehlen noch: Der Auftrag bleibt beim selben Schritt und legt nichts doppelt an.
    let step = (await h.steps(orderId)).find((s) => s.kind === 'domain')!;
    expect(step.status).toBe('running');
    expect(step.state._wartet_auf).toContain('noch nicht sichtbar');
    const custom = h.railway.customDomains[0]!;
    h.dns.set('CNAME', 'app.beispiel.test', 'ziel.up.railway.app');
    h.dns.set('TXT', '_railway-verify.app.beispiel.test', `railway-verify=${custom.token}`);
    await h.t.db.query(`update job set run_at = now() where status = 'queued'`);
    await h.worker.drain();
    step = (await h.steps(orderId)).find((s) => s.kind === 'domain')!;
    expect(step.state._wartet_auf).toContain('der Anbieter prüft Domain und Zertifikat');
    custom.verified = true;
    // Die Testanwendung ist unter der eigenen Domain nicht erreichbar; maßgeblich ist hier der Domain-Schritt.
    await h.drive(orderId);
    step = (await h.steps(orderId)).find((s) => s.kind === 'domain')!;
    expect(step.status).toBe('done');
    expect(step.result).toMatchObject({ adresse: 'https://app.beispiel.test' });
    expect(h.railway.customDomains).toHaveLength(1);
    expect(h.railway.calls.CustomDomainCreate).toBe(1);
  });

  it('meldet die nicht erreichbare Adresse als konkret benanntes Hindernis der Abnahme', async () => {
    const order = await h.drive(orderId, 300);
    expect(order.status).toBe('blocked');
    expect(order.obstacle).toContain('Abnahme nicht bestanden: HTTPS');
  });

  it('verlangt für die Änderung eines bestehenden Eintrags eine Freigabe mit bisherigem Stand als Rückweg', async () => {
    const other = new TestLead();
    await other.start();
    try {
      await other.register({ domain: 'alt.beispiel.test' });
      other.dns.set('CNAME', 'alt.beispiel.test', 'bisher.example.net');
      const order = await started(other);
      expect((await other.drive(order.id)).status).toBe('waiting_approval');
      const ap = (await other.approval(order.id))!;
      expect(ap.action_class).toBe('dns_change');
      expect(ap.change).toContain('CNAME alt.beispiel.test → ziel.up.railway.app');
      expect(ap.rollback).toContain('CNAME alt.beispiel.test = bisher.example.net');
    } finally {
      await other.stop();
    }
  });
});

describe('Hindernisse werden konkret benannt', () => {
  const h = new TestLead();
  beforeAll(async () => {
    await h.start();
    await h.register();
  });
  afterAll(() => h.stop());

  it('lässt fehlgeschlagene Prüfungen des Pull Requests nachbessern, bevor etwas ausgeliefert wird', async () => {
    const original = h.code.run.bind(h.code);
    h.code.run = async (task) => {
      const result = await original(task);
      if (h.code.runs.length === 1) h.github.checkState.set(result.commit!, 'failure');
      return result;
    };
    const order = await started(h);
    const finished = await h.drive(order.id);
    h.code.run = original;
    expect(finished.status).toBe('done');
    expect(finished.fix_attempts).toBe(1);
    expect(h.code.runs[1]!.prompt).toContain('Automatische Prüfungen fehlgeschlagen: ci');
    expect(h.railway.calls.Deploy).toBe(1);
  });

  it('benennt den fehlenden Zugang zu Claude Code und setzt nach dem Hinterlegen am selben Schritt fort', async () => {
    h.code.unavailable = 'Für die Übergabe an Claude Code fehlt der Zugang ANTHROPIC_API_KEY in der geschützten Ablage (übergreifend).';
    const order = await started(h, { title: 'Auftrag ohne Claude-Code-Zugang' });
    const stuck = await h.drive(order.id);
    expect(stuck.status).toBe('blocked');
    expect(stuck.obstacle).toContain('ANTHROPIC_API_KEY');
    const runs = h.code.runs.length;
    h.code.unavailable = null;
    await retryOrder(h.t.db, order.id, 'Prüfperson');
    expect((await h.drive(order.id)).status).toBe('done');
    expect(h.code.runs).toHaveLength(runs + 1);
  });

  it('benennt einen abgelehnten Hosting-Zugang statt wiederholt anzufragen', async () => {
    await h.vault.put({ productId: null, env: 'global', name: 'RAILWAY_API_TOKEN' }, new SecretValue('rwy_falscher-zugang-0000000000000000'));
    const order = await started(h, { title: 'Auftrag mit ungültigem Hosting-Zugang' });
    const stuck = await h.drive(order.id);
    expect(stuck.status).toBe('blocked');
    expect(stuck.obstacle).toMatch(/Railway.*(Zugang|Token)/);
    expect((await h.steps(order.id)).find((s) => s.status === 'blocked')!.kind).toBe('hosting');
    await h.vault.put({ productId: null, env: 'global', name: 'RAILWAY_API_TOKEN' }, new SecretValue(h.railway.token));
    await retryOrder(h.t.db, order.id, 'Prüfperson');
    expect((await h.drive(order.id)).status).toBe('done');
  });

  it('meldet ein Produkt ohne Funktionstest als nicht fachlich prüfbar', async () => {
    const other = new TestLead();
    await other.start();
    try {
      await other.register({ ohneFunktionstest: true });
      const order = await started(other);
      const stuck = await other.drive(order.id);
      expect(stuck.status).toBe('blocked');
      expect(stuck.obstacle).toContain('kein Funktionstest beschrieben');
    } finally {
      await other.stop();
    }
  });

  it('nimmt nach einem Neustart liegengebliebene Aufträge wieder auf und macht einen gescheiterten Lauf sichtbar', async () => {
    const order = await started(h, { title: 'Auftrag mit verlorenem Lauf' });
    await h.t.db.query(`delete from job where dedupe_key = $1`, [`lead:${order.id}`]);
    expect(await h.agent.reconcile()).toMatchObject({ aufgenommen: 1, hindernisse: 0 });
    expect((await h.drive(order.id)).status).toBe('done');

    const second = await started(h, { title: 'Auftrag mit endgültig gescheitertem Lauf' });
    await h.t.db.query(`update job set status = 'dead', last_error = 'Verbindung zur Datenbank verloren', finished_at = now() + interval '1 second' where dedupe_key = $1`, [`lead:${second.id}`]);
    expect(await h.agent.reconcile()).toMatchObject({ hindernisse: 1 });
    const blockedOrder = await h.order(second.id);
    expect(blockedOrder.status).toBe('blocked');
    expect(blockedOrder.obstacle).toContain('Verbindung zur Datenbank verloren');
    await retryOrder(h.t.db, second.id, 'Prüfperson');
    expect((await h.drive(second.id)).status).toBe('done');
  });

  it('führt einen Einrichtungsauftrag ohne Codeänderung aus dem Hauptbranch aus', async () => {
    const runs = h.code.runs.length;
    const order = await started(h, { title: 'Umgebung einrichten', kind: 'setup' });
    const finished = await h.drive(order.id);
    expect(finished.status).toBe('done');
    expect(finished.branch).toBeNull();
    expect(h.code.runs).toHaveLength(runs);
    expect((await h.steps(order.id)).map((s) => s.kind)).toEqual(['hosting', 'variablen', 'domain', 'bereitstellung', 'abnahme', 'abschluss']);
    expect(h.app.version).toBe(h.github.branches.get('main'));
  });
});

describe('Abbruch einer Übergabe durch den Nutzer', () => {
  const h = new TestLead();
  beforeAll(async () => {
    await h.start();
    h.railway.plan = 'FREE';
    h.railway.projectRequiresPlan = 'HOBBY';
    await h.register();
  });
  afterAll(() => h.stop());

  it('beendet den Auftrag ohne Buchung und schließt die Browser-Sitzung samt Anmeldung', async () => {
    const order = await started(h);
    expect((await h.drive(order.id)).status).toBe('waiting_user');
    const { handover } = await h.userTakesOver(order.id);
    const session = (await h.browser.get(handover.browser_session_id!))!;
    await cancelHandover(h.t.db, handover.id, 'Prüfperson');
    const finished = await h.drive(order.id);
    expect(finished.status).toBe('cancelled');
    expect(finished.obstacle).toContain('Übergabe abgebrochen');
    expect(h.railway.calls.upgrade).toBeUndefined();
    expect(h.railway.projects).toHaveLength(0);
    const after = (await h.browser.get(session.id))!;
    expect(after).toMatchObject({ status: 'closed', controller: 'agent' });
    const { existsSync } = await import('node:fs');
    expect(existsSync(session.user_data_dir)).toBe(false);
  });
});
