import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, type BrowserContext, type Page, chromium } from 'playwright';
import { type Config, loadConfig } from '../../src/config.js';
import { type LeadDeps } from '../../src/lead/types.js';
import { type Service, startService } from '../../src/service.js';
import { type Role, type User, upsertUser } from '../../src/users.js';
import { createLogger } from '../../src/util/log.js';
import { type TestDb, createTestDb } from './db.js';

export const PASSWORD = 'Pruefkennwort-2026!';

export interface SiteOptions {
  simulation?: boolean;
  /** Bereits angelegte Datenbank (z. B. die der Prüfumgebung des Leitagenten). */
  db?: TestDb;
  /** Abweichende Bausteine des Leitagenten (nachgebildete Anbieter des Tests). */
  lead?: Partial<LeadDeps>;
  env?: Record<string, string>;
  extend?: Parameters<typeof startService>[3]['extend'];
}

/** Antwort eines Aufrufs ohne Browser. */
export interface Reply {
  status: number;
  body: string;
  location: string | null;
  headers: Record<string, string | string[] | number | undefined>;
  json<T = Record<string, unknown>>(): T;
}

/** Sitzung ohne Browser: führt Cookies und den Formularschutz wie ein Browser mit. */
export class Client {
  cookies = new Map<string, string>();
  csrf = '';

  constructor(private readonly site: TestSite) {}

  private async send(method: 'GET' | 'POST', url: string, form?: Record<string, string>, headers: Record<string, string> = {}): Promise<Reply> {
    const res = await this.site.service.web!.app.inject({
      method,
      url,
      headers: {
        cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '),
        ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        ...headers,
      },
      payload: form ? new URLSearchParams(form).toString() : undefined,
    });
    for (const c of res.cookies) {
      if (c.value === '' || (c.expires && c.expires.getTime() < Date.now())) this.cookies.delete(c.name);
      else this.cookies.set(c.name, c.value);
    }
    const csrf = /name="_csrf" value="([^"]+)"/.exec(res.body)?.[1];
    if (csrf) this.csrf = csrf;
    const location = typeof res.headers.location === 'string' ? res.headers.location : null;
    return { status: res.statusCode, body: res.body, location, headers: res.headers, json: () => JSON.parse(res.body) };
  }

  get(url: string, headers?: Record<string, string>): Promise<Reply> {
    return this.send('GET', url, undefined, headers);
  }

  /** Sendet ein Formular mit dem Formularschutz der Sitzung (csrf: false lässt ihn weg). */
  post(url: string, form: Record<string, string> = {}, opts: { csrf?: boolean | string } = {}): Promise<Reply> {
    const token: Record<string, string> = opts.csrf === false ? {} : { _csrf: typeof opts.csrf === 'string' ? opts.csrf : this.csrf };
    return this.send('POST', url, { ...token, ...form });
  }

  /** Folgt der Weiterleitung nach einer Aktion und liefert die Zielseite (mit dem Hinweis der Aktion). */
  async postAndFollow(url: string, form: Record<string, string> = {}): Promise<Reply> {
    const res = await this.post(url, form);
    return res.location ? this.get(res.location) : res;
  }

  async login(email: string, password = PASSWORD): Promise<Reply> {
    const page = await this.get('/anmelden');
    const pre = /name="_vor" value="([^"]+)"/.exec(page.body)?.[1] ?? '';
    const res = await this.send('POST', '/anmelden', { _vor: pre, email, kennwort: password, weiter: '/' });
    if (res.status === 303 && res.location === '/') await this.get('/');
    return res;
  }
}

/** Die vollständige Anwendung für Prüfungen: Oberfläche, Hintergrundaufgaben, Leitagent, auf Wunsch Simulation. */
export class TestSite {
  t!: TestDb;
  cfg!: Config;
  service!: Service;
  base = '';
  users: Partial<Record<'admin' | 'operator' | 'viewer' | 'test', User>> = {};
  dataDir = mkdtempSync(join(tmpdir(), 'okun-site-'));
  private browser: Browser | null = null;
  private contexts: BrowserContext[] = [];
  private ownsDb = true;
  private opts: SiteOptions = {};

  async start(opts: SiteOptions = {}): Promise<this> {
    this.opts = opts;
    this.ownsDb = !opts.db;
    this.t = opts.db ?? (await createTestDb());
    await this.boot();
    await this.user('admin', 'admin');
    await this.user('operator', 'operator');
    await this.user('viewer', 'viewer');
    await this.user('test', 'operator', true);
    return this;
  }

  /** Startet Oberfläche und Hintergrundaufgaben (auch erneut, nach stopService – Neustart der Anwendung). */
  async boot(): Promise<void> {
    this.cfg = loadConfig({
      NODE_ENV: 'test',
      OKUN_ENV: 'local',
      DATABASE_URL: this.t.url,
      PORT: '0',
      HOST: '127.0.0.1',
      OKUN_DATA_DIR: this.dataDir,
      OKUN_VAULT_KEY: Buffer.alloc(32, 9).toString('base64'),
      OKUN_SIMULATION: this.opts.simulation === false ? '0' : '1',
      OKUN_VERSION: 'pruefstand-1',
      LOG_LEVEL: 'silent',
      ...this.opts.env,
    });
    this.service = await startService(this.cfg, this.t.db, createLogger((process.env.OKUN_TEST_LOG as 'debug' | undefined) ?? 'silent'), { web: true, worker: true, lead: this.opts.lead, extend: this.opts.extend, pollMs: 100, tickSeconds: 2 });
    this.base = this.service.address!.replace('[::1]', '127.0.0.1');
  }

  async stopService(): Promise<void> {
    await this.service.stop();
  }

  email(key: string): string {
    return `${key}@pruefung.test`;
  }

  private async user(key: 'admin' | 'operator' | 'viewer' | 'test', role: Role, isTestAccount = false): Promise<void> {
    this.users[key] = await upsertUser(this.t.db, { email: this.email(key), displayName: `Prüfperson ${key}`, role, password: PASSWORD, isTestAccount });
  }

  client(): Client {
    return new Client(this);
  }

  async loggedIn(key: 'admin' | 'operator' | 'viewer' | 'test'): Promise<Client> {
    const c = this.client();
    const res = await c.login(this.email(key));
    if (res.status !== 303 || res.location !== '/') throw new Error(`Anmeldung von ${key} fehlgeschlagen (${res.status}).`);
    return c;
  }

  /** Echter Browser mit angemeldeter Person. Rückfragen der Oberfläche („Wirklich …?“) werden bestätigt. */
  async page(key: 'admin' | 'operator' | 'viewer' | 'test', viewport = { width: 1440, height: 900 }): Promise<Page> {
    this.browser ??= await chromium.launch();
    const context = await this.browser.newContext({ viewport });
    this.contexts.push(context);
    const page = await context.newPage();
    page.on('dialog', (d) => void d.accept().catch(() => undefined));
    if (process.env.OKUN_TEST_LOG) page.on('console', (m) => process.stderr.write(`[browser ${m.type()}] ${m.text()}\n`));
    await page.goto(`${this.base}/anmelden`);
    await page.fill('#email', this.email(key));
    await page.fill('#kennwort', PASSWORD);
    await page.click('button[type=submit]');
    await page.waitForURL(`${this.base}/`);
    return page;
  }

  /** Wartet, bis eine Bedingung in der Datenbank erfüllt ist (die Hintergrundaufgaben laufen selbständig). */
  async until<T>(what: string, probe: () => Promise<T | null | undefined | false>, timeoutMs = 30_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await probe();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`Zeitüberschreitung: ${what}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /** Wartet auf einen Status des Auftrags. */
  async orderStatus(no: number, ...status: string[]): Promise<{ id: string; status: string; obstacle: string | null }> {
    return this.until(`Auftrag ${no} erreicht ${status.join(' oder ')}`, async () => {
      const row = (await this.t.db.query<{ id: string; status: string; obstacle: string | null }>('select id, status, obstacle from orders where no = $1', [no])).rows[0];
      if (row && row.status === 'blocked' && !status.includes('blocked')) throw new Error(`Auftrag ${no} meldet ein Hindernis: ${row.obstacle}`);
      return row && status.includes(row.status) ? row : null;
    });
  }

  async stop(): Promise<void> {
    for (const c of this.contexts) await c.close().catch(() => undefined);
    await this.browser?.close().catch(() => undefined);
    const sessions = await this.t.db.query<{ id: string }>(`select id from browser_session where status in ('starting', 'live')`);
    for (const s of sessions.rows) await this.service.lead.browser.close(s.id).catch(() => undefined);
    await this.service.stop();
    if (this.ownsDb) await this.t.drop();
    await rm(this.dataDir, { recursive: true, force: true });
  }
}

/** Lässt einen Schritt scheitern, der nicht rechtzeitig fertig wird – die Meldung nennt den Schritt. */
export async function deadline<T>(what: string, ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Zeitüberschreitung: ${what} (${ms / 1000} s)`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Klickt in der Live-Ansicht auf ein Element der entfernten Seite (Koordinaten aus dem entfernten Tab). */
export async function clickRemote(site: TestSite, page: Page, sessionId: string, selector: string): Promise<void> {
  const remote = (await site.service.lead.browser.attach(sessionId))!;
  const box = (await remote.locator(selector).first().boundingBox())!;
  // Das Bild liegt unter der Meldung: erst in den sichtbaren Bereich holen, dann im Bild klicken.
  await page.locator('.live canvas').evaluate((el) => el.scrollIntoView({ block: 'start' }));
  const canvas = (await page.locator('.live canvas').boundingBox())!;
  const size = remote.viewportSize() ?? { width: 1280, height: 800 };
  const y = canvas.y + ((box.y + box.height / 2) / size.height) * canvas.height;
  if (y < 0 || y > (page.viewportSize()?.height ?? 0)) throw new Error('Das Ziel liegt außerhalb des sichtbaren Bereichs der Live-Ansicht.');
  await page.mouse.click(canvas.x + ((box.x + box.width / 2) / size.width) * canvas.width, canvas.y + ((box.y + box.height / 2) / size.height) * canvas.height);
}
