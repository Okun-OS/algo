import { spawn } from 'node:child_process';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { type Browser, type CDPSession, type Dialog, type Locator, type Page, chromium } from 'playwright';
import { type Db, maybeOne, one } from '../db.js';
import { type Log } from '../util/log.js';
import { inPage } from '../util/inpage.js';
import { SecretValue } from '../util/redact.js';
import { type Offer, PaymentBoundaryError, type PaymentFinding, isPaymentControl, isPaymentRequest, parseOffer } from './guard.js';

/** Der Nutzer steuert die Sitzung: Eingaben des Agenten sind gesperrt. */
export class ControlLockedError extends Error {
  constructor() {
    super('Die Browser-Sitzung wird gerade vom Nutzer gesteuert; Eingaben des Agenten sind gesperrt.');
    this.name = 'ControlLockedError';
  }
}

export interface SessionRow {
  id: string;
  order_id: string | null;
  purpose: string;
  user_data_dir: string;
  cdp_endpoint: string | null;
  pid: number | null;
  status: 'starting' | 'live' | 'lost' | 'closed';
  controller: 'agent' | 'user';
  controller_id: string | null;
  current_url: string | null;
}

export interface BrowserHostOptions {
  db: Db;
  log: Log;
  dataDir: string;
  executablePath?: string;
  proxy?: string;
  /** Nur für Prüfungen gegen lokale Testseiten. */
  allowInsecureLocal?: boolean;
}

export const VIEWPORT = { width: 1280, height: 800 };

interface Attached {
  browser: Browser;
  page: Page;
  /** Vom Netzwerkwächter abgewiesene Zahlungsanfrage, die der nächste Agentenschritt melden muss. */
  tripped: PaymentFinding | null;
}

/**
 * Browser-Sitzungen des Leitagenten. Je Auftrag läuft ein eigener Chromium-Prozess mit eigenem
 * Profilverzeichnis. Der Prozess ist vom Agenten entkoppelt gestartet und über seine
 * Debugging-Schnittstelle erreichbar: Startet der Agent neu, bleiben Tab, Anmeldung und Zustand
 * erhalten, und Agent wie Nutzer verbinden sich wieder mit genau diesem Tab.
 */
/** Nimmt einen Dialog der Seite für den steuernden Nutzer an (true) oder lässt ihn anderen (false). */
export type DialogSink = (dialog: Dialog) => Promise<boolean>;

export class BrowserHost {
  private readonly attached = new Map<string, Attached>();
  private readonly dialogSinks = new Map<string, Set<DialogSink>>();
  /** Lokale Adressen ohne HTTPS, die ausdrücklich zugelassen sind (nachgebildete Anbieter der Simulation). */
  private readonly localOrigins = new Set<string>();

  constructor(private readonly opts: BrowserHostOptions) {}

  async get(sessionId: string): Promise<SessionRow | null> {
    return (await maybeOne<SessionRow>(this.opts.db, 'select * from browser_session where id = $1', [sessionId])) ?? null;
  }

  /** Liefert die laufende Sitzung des Auftrags oder startet eine neue. */
  async ensure(orderId: string, purpose: string): Promise<string> {
    const existing = await maybeOne<SessionRow>(this.opts.db, `select * from browser_session where order_id = $1 and status in ('starting', 'live')`, [orderId]);
    if (existing) {
      if (existing.status === 'live' && (await this.attach(existing.id))) return existing.id;
      await this.markLost(existing.id);
    }
    const row = await one<{ id: string }>(
      this.opts.db,
      `insert into browser_session (order_id, purpose, user_data_dir, status) values ($1, $2, '', 'starting') returning id`,
      [orderId, purpose],
    );
    const dir = join(this.opts.dataDir, 'browser', row.id);
    await mkdir(dir, { recursive: true });
    const args = [
      `--user-data-dir=${dir}`,
      '--remote-debugging-port=0',
      '--remote-debugging-address=127.0.0.1',
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-dev-shm-usage',
      '--disable-background-networking',
      `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
      ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
      ...(this.opts.proxy ? [`--proxy-server=${this.opts.proxy}`] : []),
      'about:blank',
    ];
    const child = spawn(this.opts.executablePath ?? chromium.executablePath(), args, { detached: true, stdio: 'ignore' });
    child.unref();
    const endpoint = await this.waitForEndpoint(dir);
    if (!endpoint || !child.pid) {
      await this.opts.db.query(`update browser_session set status = 'lost' where id = $1`, [row.id]);
      throw new Error('Der Browser für den Auftrag ließ sich nicht starten.');
    }
    await this.opts.db.query(`update browser_session set user_data_dir = $2, cdp_endpoint = $3, pid = $4, status = 'live', last_seen_at = now() where id = $1`, [row.id, dir, endpoint, child.pid]);
    if (!(await this.attach(row.id))) throw new Error('Der Browser für den Auftrag ist nicht erreichbar.');
    return row.id;
  }

  private async waitForEndpoint(dir: string): Promise<string | null> {
    for (let i = 0; i < 100; i += 1) {
      try {
        const port = Number((await readFile(join(dir, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
        if (port > 0) return `http://127.0.0.1:${port}`;
      } catch {
        /* noch nicht gestartet */
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  }

  /** Verbindet sich mit dem bestehenden Tab der Sitzung. null: Die Sitzung ist verloren. */
  async attach(sessionId: string): Promise<Page | null> {
    const known = this.attached.get(sessionId);
    if (known?.browser.isConnected() && !known.page.isClosed()) return known.page;
    this.attached.delete(sessionId);
    const row = await this.get(sessionId);
    if (!row || row.status !== 'live' || !row.cdp_endpoint) return null;
    try {
      const browser = await chromium.connectOverCDP(row.cdp_endpoint, { timeout: 5000 });
      const context = browser.contexts()[0];
      const page = context?.pages()[0] ?? (await context?.newPage());
      if (!context || !page) throw new Error('kein Tab');
      await page.setViewportSize(VIEWPORT).catch(() => undefined);
      const entry: Attached = { browser, page, tripped: null };
      // Netzwerkwächter: Solange der Agent steuert, verlässt keine Zahlungsanfrage den Browser.
      await context.route('**/*', async (route) => {
        const req = route.request();
        if (isPaymentRequest(req.method(), req.url()) && (await this.controller(sessionId)) === 'agent') {
          entry.tripped = { action: `Anfrage an ${new URL(req.url()).host}${new URL(req.url()).pathname}`, offer: null, url: page.url() };
          this.opts.log.warn({ session: sessionId, host: new URL(req.url()).host }, 'Zahlungsanfrage des Agenten abgewiesen');
          await route.abort('blockedbyclient');
          return;
        }
        await route.continue();
      });
      context.on('dialog', (dialog) => {
        void this.onDialog(sessionId, dialog);
      });
      this.attached.set(sessionId, entry);
      await this.opts.db.query('update browser_session set last_seen_at = now() where id = $1', [sessionId]);
      return page;
    } catch {
      return null;
    }
  }

  /**
   * Dialoge der Seite (Hinweis, Rückfrage, Eingabe): Der Agent bestätigt nie etwas. Steuert der Nutzer,
   * beantwortet er den Dialog in der Live-Ansicht; ohne Antwort verfällt der Dialog nach gut zwei Minuten.
   */
  private async onDialog(sessionId: string, dialog: Dialog): Promise<void> {
    const dismiss = () => {
      void dialog.dismiss().catch(() => undefined);
    };
    if ((await this.controller(sessionId)) !== 'user') return dismiss();
    for (const sink of this.dialogSinks.get(sessionId) ?? []) {
      if (await sink(dialog).catch(() => false)) return;
    }
    // Keine Live-Ansicht des steuernden Nutzers in diesem Prozess: Der Dialog bleibt für die Ansicht eines
    // anderen Prozesses offen; ist er dort bereits beantwortet, bleibt das spätere Verwerfen ohne Wirkung.
    setTimeout(dismiss, 130_000).unref();
  }

  /** Meldet eine Live-Ansicht für Dialoge der Sitzung an; der Rückgabewert meldet sie wieder ab. */
  onUserDialog(sessionId: string, sink: DialogSink): () => void {
    const sinks = this.dialogSinks.get(sessionId) ?? new Set<DialogSink>();
    sinks.add(sink);
    this.dialogSinks.set(sessionId, sinks);
    return () => {
      sinks.delete(sink);
      if (sinks.size === 0) this.dialogSinks.delete(sessionId);
    };
  }

  /** Adressen, die im Browser eines Auftrags geöffnet werden dürfen: HTTPS, für Prüfungen auch lokale Testseiten. */
  mayOpen(url: string): boolean {
    try {
      const u = new URL(url);
      const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
      return u.protocol === 'https:' || (u.protocol === 'http:' && local && (Boolean(this.opts.allowInsecureLocal) || this.localOrigins.has(u.origin)));
    } catch {
      return false;
    }
  }

  /** Lässt eine lokale Adresse ohne HTTPS zu; nur für die nachgebildeten Anbieter der Simulation. */
  allowLocalOrigin(url: string): void {
    const u = new URL(url);
    if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') throw new Error('Nur lokale Adressen lassen sich ohne HTTPS zulassen.');
    this.localOrigins.add(u.origin);
  }

  async isAlive(sessionId: string): Promise<boolean> {
    return (await this.attach(sessionId)) !== null;
  }

  async controller(sessionId: string): Promise<'agent' | 'user' | null> {
    const row = await maybeOne<{ controller: 'agent' | 'user' }>(this.opts.db, `select controller from browser_session where id = $1 and status = 'live'`, [sessionId]);
    return row?.controller ?? null;
  }

  /** Gibt eine nicht mehr erreichbare Sitzung auf: Ein noch laufender Prozess endet, sein Profil wird gelöscht. */
  async markLost(sessionId: string): Promise<void> {
    const entry = this.attached.get(sessionId);
    this.attached.delete(sessionId);
    const res = await this.opts.db.query<{ pid: number | null; user_data_dir: string }>(
      `update browser_session set status = 'lost', controller = 'agent', controller_id = null where id = $1 and status in ('starting', 'live') returning pid, user_data_dir`,
      [sessionId],
    );
    await entry?.browser.close().catch(() => undefined);
    const row = res.rows[0];
    if (!row) return;
    if (row.pid && (await ownsProcess(row.pid, row.user_data_dir))) await terminate(row.pid);
    if (row.user_data_dir) await rm(row.user_data_dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
  }

  /** Geführter Zugriff des Agenten auf den Tab (mit Steuerungssperre und Zahlungsgrenze). */
  async agent(sessionId: string): Promise<AgentPage> {
    const page = await this.attach(sessionId);
    if (!page) throw new Error('Die Browser-Sitzung ist nicht mehr erreichbar.');
    return new AgentPage(this, sessionId, page, this.attached.get(sessionId)!, this.opts);
  }

  /** Rohzugriff für die Live-Ansicht (Bildübertragung und Eingaben des Nutzers). */
  async live(sessionId: string): Promise<{ page: Page; client: CDPSession } | null> {
    const page = await this.attach(sessionId);
    if (!page) return null;
    return { page, client: await page.context().newCDPSession(page) };
  }

  async touch(sessionId: string, url: string): Promise<void> {
    await this.opts.db.query('update browser_session set current_url = $2, last_seen_at = now() where id = $1', [sessionId, url.slice(0, 2000)]);
  }

  /** Beendet den Browser und löscht sein Profil (Anmeldungen der Sitzung verfallen damit). */
  async close(sessionId: string): Promise<void> {
    const row = await this.get(sessionId);
    const entry = this.attached.get(sessionId);
    this.attached.delete(sessionId);
    await entry?.browser.close().catch(() => undefined);
    if (row?.pid && (await ownsProcess(row.pid, row.user_data_dir))) await terminate(row.pid);
    // Das Profil enthält die Anmeldungen der Sitzung; es wird erst nach dem Ende des Prozesses gelöscht.
    if (row?.user_data_dir) {
      await rm(row.user_data_dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch((err: unknown) => {
        this.opts.log.warn({ session: sessionId, err: String(err) }, 'Das Browser-Profil ließ sich nicht löschen');
      });
    }
    await this.opts.db.query(`update browser_session set status = 'closed', controller = 'agent', controller_id = null where id = $1`, [sessionId]);
  }

  async closeForOrder(orderId: string): Promise<void> {
    const rows = await this.opts.db.query<{ id: string }>(`select id from browser_session where order_id = $1 and status in ('starting', 'live')`, [orderId]);
    for (const r of rows.rows) await this.close(r.id);
  }

  /** Trennt die Verbindungen dieses Prozesses; die Browser laufen weiter (Neustart des Agenten). */
  async detachAll(): Promise<void> {
    const entries = [...this.attached.values()];
    this.attached.clear();
    // Das Browser-Objekt einer CDP-Verbindung zu schließen trennt nur die Verbindung.
    for (const e of entries) await e.browser.close().catch(() => undefined);
  }
}

/** Gehört der Prozess noch zu dieser Sitzung? Schützt davor, nach einer Neuvergabe der Prozessnummer Fremdes zu beenden. */
async function ownsProcess(pid: number, userDataDir: string): Promise<boolean> {
  if (!alive(pid)) return false;
  try {
    return (await readFile(`/proc/${pid}/cmdline`, 'utf8')).includes(`--user-data-dir=${userDataDir}`);
  } catch {
    // Ohne /proc (Entwicklung außerhalb von Linux) gilt die gespeicherte Prozessnummer.
    return process.platform !== 'linux';
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Beendet den Browser-Prozess samt seiner Unterprozesse und wartet auf das Ende. */
async function terminate(pid: number): Promise<void> {
  const signal = (sig: NodeJS.Signals) => {
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, sig);
        return;
      } catch {
        /* Prozessgruppe oder Prozess besteht nicht mehr */
      }
    }
  };
  signal('SIGTERM');
  for (let i = 0; i < 50 && alive(pid); i += 1) await new Promise((r) => setTimeout(r, 100));
  if (alive(pid)) {
    signal('SIGKILL');
    for (let i = 0; i < 20 && alive(pid); i += 1) await new Promise((r) => setTimeout(r, 100));
  }
}

export interface PageState {
  url: string;
  needs: 'login' | 'two_factor' | null;
  offer: Offer | null;
}

export class AgentPage {
  constructor(
    private readonly host: BrowserHost,
    readonly sessionId: string,
    private readonly page: Page,
    private readonly entry: Attached,
    private readonly opts: BrowserHostOptions,
  ) {}

  private async guard(): Promise<void> {
    if ((await this.host.controller(this.sessionId)) !== 'agent') throw new ControlLockedError();
    if (this.entry.tripped) {
      const finding = this.entry.tripped;
      this.entry.tripped = null;
      throw new PaymentBoundaryError(finding);
    }
  }

  private async first(selectors: string | string[], timeoutMs = 4000): Promise<Locator | null> {
    const list = Array.isArray(selectors) ? selectors : [selectors];
    const deadline = Date.now() + timeoutMs;
    do {
      for (const s of list) {
        const loc = this.page.locator(s).first();
        if (await loc.isVisible().catch(() => false)) return loc;
      }
      await this.page.waitForTimeout(100);
    } while (Date.now() < deadline);
    return null;
  }

  async goto(url: string): Promise<void> {
    await this.guard();
    if (!this.host.mayOpen(url)) throw new Error('Der Agent öffnet nur HTTPS-Adressen.');
    await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await this.host.touch(this.sessionId, this.page.url());
  }

  url(): string {
    return this.page.url();
  }

  async visible(selectors: string | string[], timeoutMs = 2000): Promise<boolean> {
    return (await this.first(selectors, timeoutMs)) !== null;
  }

  /** Klick des Agenten. Bedienelemente, die eine Zahlung oder Buchung auslösen könnten, werden nicht betätigt. */
  async click(selectors: string | string[]): Promise<boolean> {
    await this.guard();
    const loc = await this.first(selectors);
    if (!loc) return false;
    const control = await loc.evaluate(
      inPage((el: Element) => {
        const e = el as HTMLElement & { value?: string; form?: HTMLFormElement | null; href?: string };
        return {
          text: [e.innerText, e.getAttribute('aria-label'), e.getAttribute('title'), e.value, e.getAttribute('name')].filter(Boolean).join(' ').slice(0, 300),
          href: e.getAttribute('href'),
          formAction: e.getAttribute('formaction') ?? ((e.getAttribute('type') ?? '').toLowerCase() === 'submit' || e.tagName === 'BUTTON' ? (e.form?.getAttribute('action') ?? null) : null),
        };
      }),
    );
    if (isPaymentControl(control)) {
      throw new PaymentBoundaryError({ action: control.text.trim().slice(0, 120) || 'kostenpflichtige Aktion', offer: await this.offerNear(loc), url: this.page.url() });
    }
    await loc.click({ timeout: 10_000 });
    await this.page.waitForLoadState('domcontentloaded').catch(() => undefined);
    await this.host.touch(this.sessionId, this.page.url());
    await this.guard();
    return true;
  }

  /** Eingabe des Agenten. Geheimniswerte erscheinen in keinem Protokoll. */
  async fill(selectors: string | string[], value: string | SecretValue): Promise<boolean> {
    await this.guard();
    const loc = await this.first(selectors);
    if (!loc) return false;
    await loc.fill(typeof value === 'string' ? value : value.reveal());
    return true;
  }

  async select(selectors: string | string[], value: string): Promise<boolean> {
    await this.guard();
    const loc = await this.first(selectors);
    if (!loc) return false;
    await loc.selectOption(value).catch(async () => loc.selectOption({ label: value }));
    return true;
  }

  private async offerNear(loc: Locator): Promise<Offer | null> {
    const texts = await loc.evaluate(
      inPage((el: Element) => {
        const out: string[] = [];
        let node: HTMLElement | null = el as HTMLElement;
        for (let i = 0; i < 6 && node; i += 1) {
          out.push(node.innerText ?? '');
          node = node.parentElement;
        }
        return out;
      }),
    );
    for (const t of texts) {
      const offer = parseOffer(t);
      if (offer) return offer;
    }
    return null;
  }

  /** Zustand der Seite: Anmeldung oder Zwei-Faktor-Abfrage nötig? Sichtbarer Preis (optional nahe einem Stichwort)? */
  async state(hint?: string): Promise<PageState> {
    const url = this.page.url();
    const probe = await this.page.evaluate(
      inPage((h: string | null) => {
        const text = document.body?.innerText ?? '';
        const visible = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)].some((e) => e.offsetParent !== null);
        let near = '';
        if (h) {
          const i = text.toLowerCase().indexOf(h.toLowerCase());
          if (i >= 0) near = text.slice(i, i + 400);
        }
        return {
          password: visible('input[type="password"]'),
          otp: visible('input[autocomplete="one-time-code"], input[name*="otp" i], input[name*="totp" i], input[name*="2fa" i]'),
          text: text.slice(0, 6000),
          near,
        };
      }),
      hint ?? null,
    );
    const needs = probe.otp || /two[- ]factor|zwei[- ]faktor|verification code|bestätigungscode|authenticator/i.test(probe.text.slice(0, 1500)) ? 'two_factor' : probe.password || /\/(login|signin|sign-in|sso|auth)(\/|\?|$)/i.test(new URL(url).pathname) ? 'login' : null;
    return { url, needs, offer: parseOffer(probe.near) ?? (hint ? null : parseOffer(probe.text)) };
  }

  /**
   * Übernimmt einen auf der Seite angezeigten Zugang (z. B. einen nur einmal sichtbaren Schlüssel).
   * Der Wert geht aus dem Browser direkt in eine SecretValue-Hülle und von dort in die Ablage.
   */
  async captureSecret(pattern: RegExp): Promise<SecretValue | null> {
    await this.guard();
    const found = await this.page.evaluate(
      inPage((source: string) => {
        const re = new RegExp(source);
        for (const el of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')) {
          const m = el.value?.match(re);
          if (m) return m[0];
        }
        return (document.body?.innerText ?? '').match(re)?.[0] ?? null;
      }),
      pattern.source,
    );
    return found ? new SecretValue(found) : null;
  }
}
