import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Page } from 'playwright';
import { Worker } from '../../src/jobs.js';
import { BrowserHost } from '../../src/lead/browser.js';
import { LeadAgent } from '../../src/lead/engine.js';
import { type Handover, type Order, type Step, activeHandover, getOrder, getSteps, pendingApproval, returnControl, takeOver } from '../../src/lead/orders.js';
import { parseProduct, registerProduct } from '../../src/lead/products.js';
import { GitHubHost } from '../../src/lead/providers/github.js';
import { MetaClient } from '../../src/lead/providers/meta.js';
import { RailwayProvider } from '../../src/lead/providers/railway.js';
import { ResendClient } from '../../src/lead/providers/resend.js';
import { type LeadDeps } from '../../src/lead/types.js';
import { Vault } from '../../src/lead/vault.js';
import { createLogger } from '../../src/util/log.js';
import { SecretValue } from '../../src/util/redact.js';
import { type TestDb, createTestDb } from './db.js';
import { FakeApp, FakeCodeRunner, FakeDns, FakeGitHub, FakeMeta, FakeRailway, FakeResend } from './fakes.js';

export interface ProductOptions {
  integrationen?: ('resend' | 'meta')[];
  production?: boolean;
  domain?: string;
  mindesttarif?: 'HOBBY' | 'PRO';
  ohneFunktionstest?: boolean;
}

/** Vollständige Prüfumgebung des Leitagenten: Datenbank, nachgebildete Anbieter, Browser, Warteschlange. */
export class TestLead {
  t!: TestDb;
  railway = new FakeRailway();
  github = new FakeGitHub();
  resend = new FakeResend();
  meta = new FakeMeta();
  dns = new FakeDns();
  app = new FakeApp();
  appProd = new FakeApp();
  code!: FakeCodeRunner;
  vault!: Vault;
  browser!: BrowserHost;
  agent!: LeadAgent;
  worker!: Worker;
  deps!: LeadDeps;
  dataDir = mkdtempSync(join(tmpdir(), 'okun-lead-'));
  private readonly log = createLogger('silent');
  private readonly key = Buffer.alloc(32, 7);

  async start(): Promise<this> {
    this.t = await createTestDb();
    await Promise.all([this.railway.start(), this.github.start(), this.resend.start(), this.meta.start(), this.app.start(), this.appProd.start()]);
    this.railway.domainFor = (env) => new URL(env === 'production' ? this.appProd.url : this.app.url).host;
    this.railway.onLive = (env, commit) => {
      (env === 'production' ? this.appProd : this.app).version = commit;
    };
    this.code = new FakeCodeRunner(this.github);
    this.vault = new Vault(this.t.db, this.key);
    await this.vault.put({ productId: null, env: 'global', name: 'RAILWAY_API_TOKEN' }, new SecretValue(this.railway.token));
    await this.vault.put({ productId: null, env: 'global', name: 'GITHUB_TOKEN' }, new SecretValue(this.github.token));
    this.boot();
    return this;
  }

  /** Startet Agent, Browser-Anbindung und Warteschlange neu; Datenbank und laufende Browser bleiben bestehen. */
  boot(): void {
    const db = this.t.db;
    this.browser = new BrowserHost({ db, log: this.log, dataDir: this.dataDir, allowInsecureLocal: true });
    this.deps = {
      db,
      log: this.log,
      vault: this.vault,
      hosting: async () => new RailwayProvider({ token: (await this.vault.get({ productId: null, env: 'global', name: 'RAILWAY_API_TOKEN' }))!, endpoint: `${this.railway.url}/graphql/v2`, dashboardBase: this.railway.url }),
      git: async () => new GitHubHost({ token: (await this.vault.get({ productId: null, env: 'global', name: 'GITHUB_TOKEN' }))!, baseUrl: this.github.url }),
      code: this.code,
      resend: (apiKey) => new ResendClient({ apiKey, baseUrl: this.resend.url }),
      meta: new MetaClient({ baseUrl: this.meta.url }),
      dns: this.dns,
      browser: this.browser,
      flows: {
        resend: {
          apiKeysUrl: `${this.resend.url}/dashboard/api-keys`,
          billingUrl: `${this.resend.url}/dashboard/billing`,
          tokenPattern: /\bre_[A-Za-z0-9_]{16,}\b/,
          create: [{ klick: ['a:has-text("Create API Key")'] }, { eingabe: ['input[name="name"]'], wert: 'name' }, { auswahl: ['select[name="permission"]'], wert: 'berechtigung' }, { klick: ['button:has-text("Add")'] }],
        },
        meta: { systemUsersUrl: `${this.meta.url}/business/system-users`, tokenPattern: /\bEAA[A-Za-z0-9]{30,}\b/ },
      },
      fetchImpl: fetch,
      limits: { maxFixAttempts: 3, maxStepAttempts: 3, pollSeconds: 0 },
    };
    this.agent = new LeadAgent(this.deps);
    this.worker = new Worker(db, this.log);
    this.agent.registerJobs(this.worker);
  }

  /** Simuliert einen Neustart des Agenten: Verbindungen dieses Prozesses enden, die Browser laufen weiter. */
  async restart(): Promise<void> {
    await this.browser.detachAll();
    this.boot();
  }

  productYaml(o: ProductOptions = {}): string {
    const integ = o.integrationen ?? [];
    const lines = [
      'schluessel: testprodukt',
      'name: Testprodukt',
      'bereich: systems',
      'repository: okun/testprodukt',
      'verantwortlich: Prüfperson',
      `hosting: { anbieter: railway, dienstname: web${o.mindesttarif ? `, mindesttarif: ${o.mindesttarif}` : ''} }`,
      'umgebungen:',
      `  acceptance: { ${o.domain ? `domain: ${o.domain}` : ''} }`,
      ...(o.production ? ['  production: {}'] : []),
      'variablen:',
      '  - { name: BETRIEBSART, quelle: wert, wert: abnahme, umgebungen: [acceptance] }',
      '  - { name: BETRIEBSART_LIVE, quelle: wert, wert: produktion, umgebungen: [production] }',
      ...(integ.includes('resend') ? ['  - { name: RESEND_API_KEY, quelle: ablage }'] : []),
      ...(integ.includes('meta') ? ['  - { name: META_ACCESS_TOKEN, quelle: ablage }'] : []),
      'integrationen:',
      ...(integ.includes('resend') ? ["  - { art: resend, zweck: Transaktionsmails, variable: RESEND_API_KEY, absender: 'Test <test@beispiel.test>' }"] : []),
      ...(integ.includes('meta') ? ['  - { art: meta, zweck: Kampagnenauswertung, variable: META_ACCESS_TOKEN, berechtigungen: [ads_read], pruefabfrage: me/adaccounts }'] : []),
      ...(integ.length === 0 ? ['  []'] : []),
      ...(o.ohneFunktionstest ? [] : ['funktionstest:', '  schritte:', '    - { name: Berechnung, pfad: /api/funktion, erwartet: { status: 200, json: { ok: true } } }']),
      'versionspfad: /healthz',
    ];
    return lines.join('\n');
  }

  async register(o: ProductOptions = {}) {
    return registerProduct(this.t.db, parseProduct(this.productYaml(o)));
  }

  /** Arbeitet die Warteschlange ab, bis der Auftrag wartet, ein Hindernis meldet oder abgeschlossen ist. */
  async drive(orderId: string, rounds = 80): Promise<Order> {
    for (let i = 0; i < rounds; i += 1) {
      await this.t.db.query(`update job set run_at = now() where kind = 'lead.advance' and status = 'queued'`);
      const ran = await this.worker.drain();
      const order = (await getOrder(this.t.db, orderId))!;
      const open = await this.t.db.query(`select 1 from job where kind = 'lead.advance' and status in ('queued', 'running')`);
      if (open.rowCount === 0 && (ran === 0 || ['waiting_approval', 'waiting_user', 'blocked', 'done', 'cancelled'].includes(order.status))) return order;
    }
    throw new Error('Der Auftrag kommt nicht zur Ruhe.');
  }

  order(id: string): Promise<Order> {
    return getOrder(this.t.db, id) as Promise<Order>;
  }

  steps(id: string): Promise<Step[]> {
    return getSteps(this.t.db, id);
  }

  handover(orderId: string): Promise<Handover | null> {
    return activeHandover(this.t.db, orderId);
  }

  approval(orderId: string) {
    return pendingApproval(this.t.db, orderId);
  }

  /** Der Nutzer klickt „Fenster übernehmen“ und erhält genau den laufenden Tab der Sitzung. */
  async userTakesOver(orderId: string): Promise<{ handover: Handover; page: Page }> {
    const open = (await this.handover(orderId))!;
    const handover = await takeOver(this.t.db, open.id, '00000000-0000-0000-0000-000000000001', 'Prüfperson');
    const live = await this.browser.live(handover.browser_session_id!);
    return { handover, page: live!.page };
  }

  async userReturns(orderId: string): Promise<void> {
    const ho = (await this.handover(orderId))!;
    await returnControl(this.t.db, ho.id, 'Prüfperson');
  }

  /** Alles, was der Leitagent zu einem Auftrag gespeichert hat – für die Prüfung auf Zugangsdaten. */
  async everythingStored(): Promise<string> {
    const parts: string[] = [];
    for (const table of ['orders', 'order_step', 'order_event', 'approval', 'handover', 'job', 'browser_session', 'product', 'product_env', 'audit_event']) {
      const rows = await this.t.db.query(`select row_to_json(x)::text as j from ${table} x`);
      parts.push(...rows.rows.map((r) => (r as { j: string }).j));
    }
    return parts.join('\n');
  }

  async stop(): Promise<void> {
    const sessions = await this.t.db.query<{ id: string }>(`select id from browser_session where status in ('starting', 'live')`);
    for (const s of sessions.rows) await this.browser.close(s.id).catch(() => undefined);
    await this.browser.detachAll();
    await Promise.all([this.railway.stop(), this.github.stop(), this.resend.stop(), this.meta.stop(), this.app.stop(), this.appProd.stop()]);
    await this.t.drop();
    await rm(this.dataDir, { recursive: true, force: true });
  }
}
