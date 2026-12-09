import { request as httpsRequest } from 'node:https';
import { type Db } from '../db.js';
import { type BrowserHost } from '../lead/browser.js';
import { cancelOrder } from '../lead/orders.js';
import { type Product, getProduct, isSimulated, listProducts, parseProduct, registerProduct } from '../lead/products.js';
import { GitHubHost } from '../lead/providers/github.js';
import { MetaClient } from '../lead/providers/meta.js';
import { RailwayProvider } from '../lead/providers/railway.js';
import { ResendClient } from '../lead/providers/resend.js';
import { type LeadDeps, type LeadLimits, type SimulatedDeps } from '../lead/types.js';
import { type Log } from '../util/log.js';
import { SecretValue } from '../util/redact.js';
import { FakeApp, FakeCodeRunner, FakeDns, FakeGitHub, FakeMeta, FakeRailway, FakeResend, setSimulationNotice, testCertificate } from './providers.js';

/* Simulation: Produkte mit dem Hosting-Anbieter „simulation“ arbeiten mit nachgebildeten Anbietern
 * (Hosting, Repository, Resend, Meta, ausgelieferte Anwendung) im selben Prozess. Damit lassen sich
 * die Übernahme im selben Tab, die Zahlungsgrenze, Freigaben und die Nachbesserung vollständig
 * durchspielen, ohne dass echte Zugänge, Buchungen oder Kosten entstehen. Die Prüfinstanz nutzt
 * dieselben Produkte für vollständige Abläufe in der Abnahmeumgebung.
 *
 * Aktiv nur mit OKUN_SIMULATION=1 und nie in der Produktion (die Konfiguration lehnt das ab). */

export const SIMULATION_PASSWORD = 'simulation';

export const SIMULATION_NOTICE =
  'Simulation – nachgebildeter Anbieter von OKUN Intelligence. Hier entstehen keine echten Zugänge, Buchungen oder Kosten. Anmeldung: beliebige E-Mail-Adresse, Kennwort „simulation“.';

/** Merker im Ziel eines Auftrags, mit denen sich Fehlerfälle durchspielen lassen. */
export const SIMULATION_MARKERS = {
  '[sim:funktionstest-fehler]': 'Der erste Stand besteht den Funktionstest nicht; die Nachbesserung behebt ihn.',
  '[sim:pruefungen-fehler]': 'Die automatischen Prüfungen des ersten Standes schlagen fehl; die Nachbesserung behebt sie.',
} as const;

const seed = (lines: string[]) => lines.join('\n');

/** Mitgelieferte Simulationsprodukte: je eines für Zugang mit Anmeldung, Zahlungsgrenze und Berechtigung. */
export const SIMULATION_PRODUCTS: string[] = [
  seed([
    'schluessel: simulation-portal',
    'name: Simulation · Kundenportal',
    'repository: simulation/kundenportal',
    'verantwortlich: Prüfinstanz',
    'hosting: { anbieter: simulation, dienstname: web }',
    'umgebungen:',
    '  acceptance: {}',
    '  production: {}',
    'variablen:',
    '  - { name: BETRIEBSART, quelle: wert, wert: abnahme, umgebungen: [acceptance] }',
    '  - { name: BETRIEBSART_LIVE, quelle: wert, wert: produktion, umgebungen: [production] }',
    '  - { name: RESEND_API_KEY, quelle: ablage }',
    'integrationen:',
    "  - { art: resend, zweck: Transaktionsmails, variable: RESEND_API_KEY, absender: 'Simulation <simulation@beispiel.test>' }",
    'funktionstest:',
    '  schritte:',
    '    - { name: Berechnung, pfad: /api/funktion, erwartet: { status: 200, json: { ok: true } } }',
    'versionspfad: /healthz',
    'testprodukt: true',
  ]),
  seed([
    'schluessel: simulation-tarif',
    'name: Simulation · Tarifgrenze',
    'repository: simulation/tarifgrenze',
    'verantwortlich: Prüfinstanz',
    'hosting: { anbieter: simulation, dienstname: web, mindesttarif: HOBBY }',
    'umgebungen:',
    '  acceptance: {}',
    'variablen:',
    '  - { name: BETRIEBSART, quelle: wert, wert: abnahme }',
    'funktionstest:',
    '  schritte:',
    '    - { name: Berechnung, pfad: /api/funktion, erwartet: { status: 200, json: { ok: true } } }',
    'versionspfad: /healthz',
    'testprodukt: true',
  ]),
  seed([
    'schluessel: simulation-kampagnen',
    'name: Simulation · Kampagnenauswertung',
    'repository: simulation/kampagnen',
    'verantwortlich: Prüfinstanz',
    'hosting: { anbieter: simulation, dienstname: web }',
    'umgebungen:',
    '  acceptance: {}',
    'variablen:',
    '  - { name: META_ACCESS_TOKEN, quelle: ablage }',
    'integrationen:',
    '  - { art: meta, zweck: Kampagnenauswertung, variable: META_ACCESS_TOKEN, berechtigungen: [ads_read], pruefabfrage: me/adaccounts }',
    'funktionstest:',
    '  schritte:',
    '    - { name: Berechnung, pfad: /api/funktion, erwartet: { status: 200, json: { ok: true } } }',
    'versionspfad: /healthz',
    'testprodukt: true',
  ]),
];

/** Die nachgebildeten Anbieter eines Simulationsprodukts. */
export interface SimWorld {
  railway: FakeRailway;
  github: FakeGitHub;
  resend: FakeResend;
  meta: FakeMeta;
  dns: FakeDns;
  app: FakeApp;
  appProd: FakeApp;
  code: FakeCodeRunner;
  deps: Partial<LeadDeps>;
}

/**
 * Abruf, der dem selbst signierten Zertifikat der nachgebildeten Anwendung vertraut – ausschließlich für
 * deren Adressen. Alle anderen Adressen gehen unverändert an den gewöhnlichen Abruf; das Vertrauen des
 * Prozesses in Zertifikate bleibt unberührt.
 */
export function trustingFetch(cert: string, origins: () => string[]): typeof fetch {
  return async (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
    if (!origins().includes(url.origin)) return fetch(input, init);
    return new Promise<Response>((resolve, reject) => {
      const headers = Object.fromEntries(new Headers(init?.headers));
      const req = httpsRequest(url, { method: init?.method ?? 'GET', headers, ca: cert, signal: init?.signal ?? undefined }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => {
          const out = new Headers();
          for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) out.set(k, Array.isArray(v) ? v.join(', ') : v);
          const status = res.statusCode ?? 502;
          resolve(new Response(status === 204 || status === 304 ? null : Buffer.concat(chunks), { status, headers: out }));
        });
      });
      req.on('error', reject);
      if (typeof init?.body === 'string') req.write(init.body);
      req.end();
    });
  };
}

export interface SimulationOptions {
  db: Db;
  log: Log;
  browser: BrowserHost;
  limits: LeadLimits;
}

export class Simulation {
  private readonly worlds = new Map<string, Promise<SimWorld>>();
  private started = false;

  constructor(private readonly opts: SimulationOptions) {}

  /** Läuft die Simulation in diesem Prozess (dem Prozess der Hintergrundaufgaben)? */
  get active(): boolean {
    return this.started;
  }

  /** Bausteine des Leitagenten für ein Simulationsprodukt. */
  readonly deps: SimulatedDeps = async (product) => (await this.world(product)).deps;

  /** Die nachgebildeten Anbieter eines Produkts; sie entstehen beim ersten Zugriff. */
  world(product: Pick<Product, 'key' | 'spec'>): Promise<SimWorld> {
    let world = this.worlds.get(product.key);
    if (!world) {
      world = this.createWorld(product);
      this.worlds.set(product.key, world);
      world.catch(() => this.worlds.delete(product.key));
    }
    return world;
  }

  private async createWorld(product: Pick<Product, 'key' | 'spec'>): Promise<SimWorld> {
    setSimulationNotice(SIMULATION_NOTICE);
    const railway = new FakeRailway();
    const github = new FakeGitHub();
    const resend = new FakeResend();
    const meta = new FakeMeta();
    const dns = new FakeDns();
    const app = new FakeApp();
    const appProd = new FakeApp();
    // Die Anwendung erhält kein prozessweites Vertrauen: Nur der Abruf dieser Simulation kennt ihr Zertifikat.
    await Promise.all([railway.start(), github.start(), resend.start(), meta.start(), app.start(false), appProd.start(false)]);
    railway.domainFor = (env) => new URL(env === 'production' ? appProd.url : app.url).host;
    railway.onLive = (env, commit) => {
      (env === 'production' ? appProd : app).version = commit;
    };
    // Mit einem Mindesttarif beginnt das nachgebildete Konto darunter, damit die Zahlungsgrenze erreicht wird.
    if (product.spec.hosting.mindesttarif) railway.plan = 'FREE';
    resend.password = SIMULATION_PASSWORD;
    meta.password = SIMULATION_PASSWORD;
    for (const fake of [railway, resend, meta]) this.opts.browser.allowLocalOrigin(fake.url);

    const failedOnce = new Set<string>();
    const once = (marker: keyof typeof SIMULATION_MARKERS, orderNo: number, prompt: string): boolean => {
      const key = `${marker}|${orderNo}`;
      if (!prompt.includes(marker) || failedOnce.has(key)) return false;
      failedOnce.add(key);
      return true;
    };
    const code = new FakeCodeRunner(github, (commit, task) => {
      if (once('[sim:funktionstest-fehler]', task.orderNo, task.prompt)) {
        app.broken.add(commit);
        appProd.broken.add(commit);
      }
      if (once('[sim:pruefungen-fehler]', task.orderNo, task.prompt)) github.checkState.set(commit, 'failure');
    });

    const railwayToken = new SecretValue(railway.token);
    const githubToken = new SecretValue(github.token);
    const metaAppToken = new SecretValue(meta.appToken);
    const deps: Partial<LeadDeps> = {
      hosting: async () => new RailwayProvider({ token: railwayToken, endpoint: `${railway.url}/graphql/v2`, dashboardBase: railway.url }),
      git: async () => new GitHubHost({ token: githubToken, baseUrl: github.url }),
      code,
      resend: (apiKey) => new ResendClient({ apiKey, baseUrl: resend.url }),
      meta: new MetaClient({ baseUrl: meta.url }),
      dns,
      flows: {
        resend: {
          apiKeysUrl: `${resend.url}/dashboard/api-keys`,
          billingUrl: `${resend.url}/dashboard/billing`,
          tokenPattern: /\bre_[A-Za-z0-9_]{16,}\b/,
          create: [{ klick: ['a:has-text("Create API Key")'] }, { eingabe: ['input[name="name"]'], wert: 'name' }, { auswahl: ['select[name="permission"]'], wert: 'berechtigung' }, { klick: ['button:has-text("Add")'] }],
        },
        meta: { systemUsersUrl: `${meta.url}/business/system-users`, tokenPattern: /\bEAA[A-Za-z0-9]{30,}\b/ },
      },
      fetchImpl: trustingFetch(testCertificate().cert, () => [new URL(app.url).origin, new URL(appProd.url).origin]),
      limits: { ...this.opts.limits, pollSeconds: Math.min(this.opts.limits.pollSeconds, 2) },
      // Ohne Verwaltungsschlüssel für Resend führt der Weg über die Oberfläche – dort lässt sich die Übernahme zeigen.
      globalSecret: async (name) => (name === 'META_APP_TOKEN' ? metaAppToken : null),
    };
    return { railway, github, resend, meta, dns, app, appProd, code, deps };
  }

  /**
   * Start im Prozess der Hintergrundaufgaben: Die mitgelieferten Simulationsprodukte werden angelegt und
   * alle Simulationsprodukte zurückgesetzt, weil die nachgebildeten Anbieter ihren Zustand mit dem Prozess verlieren.
   */
  async start(): Promise<void> {
    for (const body of SIMULATION_PRODUCTS) await registerProduct(this.opts.db, parseProduct(body));
    for (const product of await listProducts(this.opts.db)) {
      if (isSimulated(product)) await this.reset(product.key, 'simulation', 'Simulation neu gestartet: Die nachgebildeten Anbieter beginnen mit leerem Zustand.');
    }
    this.started = true;
    this.opts.log.info({ produkte: SIMULATION_PRODUCTS.length }, 'Simulation aktiv: Simulationsprodukte arbeiten mit nachgebildeten Anbietern');
  }

  /**
   * Setzt ein Simulationsprodukt auf den Anfang: offene Aufträge enden, Verweise und hinterlegte Zugänge
   * des Produkts verfallen, die nachgebildeten Anbieter beginnen neu (z. B. wieder im kostenlosen Tarif).
   */
  async reset(productKey: string, by: string, reason = 'Simulation zurückgesetzt.'): Promise<void> {
    const { db } = this.opts;
    const product = await getProduct(db, productKey);
    if (!product || !isSimulated(product)) throw new Error('Zurücksetzen ist nur für Simulationsprodukte möglich.');
    const open = await db.query<{ id: string }>(`select id from orders where product_id = $1 and status not in ('draft', 'done', 'cancelled')`, [product.id]);
    for (const row of open.rows) {
      await cancelOrder(db, row.id, by, reason);
      await this.opts.browser.closeForOrder(row.id).catch(() => undefined);
    }
    await db.query('update product set hosting_project_ref = null where id = $1', [product.id]);
    await db.query('update product_env set hosting_env_ref = null, service_ref = null, base_url = null where product_id = $1', [product.id]);
    await db.query('delete from secret where product_id = $1', [product.id]);
    const world = this.worlds.get(product.key);
    this.worlds.delete(product.key);
    if (world) await world.then((w) => stopWorld(w)).catch(() => undefined);
  }

  async stop(): Promise<void> {
    const worlds = [...this.worlds.values()];
    this.worlds.clear();
    this.started = false;
    for (const world of worlds) await world.then((w) => stopWorld(w)).catch(() => undefined);
  }
}

async function stopWorld(w: SimWorld): Promise<void> {
  await Promise.all([w.railway.stop(), w.github.stop(), w.resend.stop(), w.meta.stop(), w.app.stop(), w.appProd.stop()]);
}
