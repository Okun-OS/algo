import { type Browser, type BrowserContext, type Locator, type Page, chromium } from 'playwright';
import { inPage } from '../util/inpage.js';
import { type Log, errorMessage } from '../util/log.js';
import { type SecretValue, globalRedactor } from '../util/redact.js';
import { type Catalog, type QaCase, type QaEnv, type Step, type Target } from './catalog.js';
import { compareImages, imageSize } from './visual.js';

/* Ausführung der Prüffälle im Browser und über Schnittstellen. Neben den beschriebenen Schritten laufen
 * auf jeder besuchten Seite allgemeine Prüfungen: Fehler in der Konsole, fehlgeschlagene Abrufe,
 * Darstellung (horizontales Scrollen, abgeschnittene Inhalte, überlappende oder verdeckte Bedienelemente),
 * unbeschriftete Eingabefelder und Verweise ins Leere. Ein Fehler gilt als bestätigt, wenn er sich in
 * der sofortigen Wiederholung erneut zeigt. */

export interface Account {
  email: string;
  password: SecretValue;
}

export interface Failure {
  /** schritt | status | konsole | netz | ueberlauf | abgeschnitten | verdeckt | ueberlappung | beschriftung | verweis | darstellung | schnittstelle */
  kind: string;
  /** Nummer des Schritts (ab 1), bei dem der Fehler auftrat. */
  step: number | null;
  message: string;
  expected?: string;
  actual?: string;
  url?: string;
}

export interface Shot {
  name: string;
  image: Buffer;
  width: number;
  height: number;
  /** gleich: entspricht der Referenz; abweichung: weicht ab; ohne_referenz: noch keine freigegebene Referenzansicht. */
  state: 'gleich' | 'abweichung' | 'ohne_referenz';
  ratio: number | null;
  diff: Buffer | null;
}

export interface CaseResult {
  caseId: string;
  title: string;
  functions: string[];
  viewport: string;
  browser: string;
  status: 'pass' | 'fail' | 'error' | 'skipped';
  attempts: number;
  /** In der Wiederholung bestanden: kein bestätigter Fehler, aber auffällig. */
  unstable: boolean;
  durationMs: number;
  message: string | null;
  failures: Failure[];
  /** Schritte zur Reproduktion in Worten. */
  steps: string[];
  url: string | null;
  /** Bereinigte Konsolen- und Netzwerkzeilen. */
  logs: string[];
  shots: Shot[];
  /** Bildschirmfoto zum Zeitpunkt des Fehlers. */
  screenshot: Buffer | null;
}

export interface ShotKey {
  caseId: string;
  shot: string;
  viewport: string;
  browser: string;
}

export interface RunnerOptions {
  catalog: Catalog;
  env: QaEnv;
  baseUrl: string;
  cases: QaCase[];
  /** Testkonto für eine Rolle; null: keines hinterlegt (der Fall wird als nicht geprüft gemeldet). */
  accounts: (role: string) => Promise<Account | null>;
  /** Freigegebene Referenzansicht (PNG) oder null. */
  reference: (key: ShotKey) => Promise<Buffer | null>;
  log: Log;
  fetchImpl?: typeof fetch;
  executablePath?: string;
  proxy?: string;
  /** Kennung des Laufs; steht Prüffällen als $lauf für eindeutige Testdaten zur Verfügung. */
  runToken?: string;
  onResult?: (result: CaseResult) => Promise<void>;
  /** Zeit je Schritt in Millisekunden. */
  stepTimeoutMs?: number;
}

// Ohne Steuerzeichen der Konsole (Farben in Meldungen des Browser-Werkzeugs), ohne Geheimnisse, auf eine Zeile gekürzt.
// eslint-disable-next-line no-control-regex
const clean = (text: string): string => globalRedactor.redact(text.replace(/\u001b\[[0-9;]*m/g, '').replace(/\s+/g, ' ').trim()).slice(0, 400);

const quote = (text: string): string => `„${text}“`;

function describeTarget(t: Target): string {
  if (t.knopf) return `Schaltfläche ${quote(t.knopf)}`;
  if (t.link) return `Verweis ${quote(t.link)}`;
  if (t.text) return `Text ${quote(t.text)}`;
  return `Element ${t.auswahl ?? ''}`;
}

/**
 * Ein Schritt in Worten – für die Schritte zur Reproduktion im Fehlerbericht. `v` setzt die Werte des Laufs
 * ein (Kennung des Laufs, gemerkte Werte); Zugangsdaten des Testkontos bleiben Platzhalter.
 */
export function describeStep(step: Step, v: (text: string) => string = (text) => text): string {
  const value = (text: string): string => {
    const flat = v(text).replace(/\s+/g, ' ').trim();
    return quote(flat.length > 300 ? `${flat.slice(0, 300)} …` : flat);
  };
  if ('anmelden' in step) return `Mit dem Testkonto der Rolle ${quote(step.anmelden)} anmelden.`;
  if ('oeffne' in step) return `Seite ${v(step.oeffne)} öffnen.`;
  if ('klick' in step) return `${describeTarget(step.klick)} anklicken.`;
  if ('fuelle' in step) return `Feld ${quote(step.fuelle.feld ?? step.fuelle.auswahl ?? '')} ausfüllen${step.fuelle.wert.includes('$konto.kennwort') ? ' (Kennwort des Testkontos)' : `: ${value(step.fuelle.wert)}`}.`;
  if ('waehle' in step) return `Im Feld ${quote(step.waehle.feld ?? step.waehle.auswahl ?? '')} ${value(step.waehle.wert)} auswählen.`;
  if ('haken' in step) return `Kästchen ${quote(step.haken.feld ?? step.haken.auswahl ?? '')} ${step.haken.an ? 'ankreuzen' : 'leeren'}.`;
  if ('tippe' in step) return `Über die Tastatur eingeben: ${value(step.tippe)}.`;
  if ('taste' in step) return `Taste ${step.taste} drücken.`;
  if ('erwarte_text' in step) return `Erwartung: Die Seite zeigt ${value(step.erwarte_text)}.`;
  if ('erwarte_kein_text' in step) return `Erwartung: Die Seite zeigt nicht ${value(step.erwarte_kein_text)}.`;
  if ('erwarte_sichtbar' in step) return `Erwartung: ${describeTarget(step.erwarte_sichtbar)} ist sichtbar.`;
  if ('erwarte_nicht_sichtbar' in step) return `Erwartung: ${describeTarget(step.erwarte_nicht_sichtbar)} ist nicht sichtbar.`;
  if ('erwarte_url' in step) return `Erwartung: Die Adresse lautet ${v(step.erwarte_url)}.`;
  if ('erwarte_status' in step) return `Erwartung: Die Seite antwortet mit HTTP ${step.erwarte_status}.`;
  if ('warte_auf' in step) return `Warten, bis ${step.warte_auf.text ? value(step.warte_auf.text) : step.warte_auf.auswahl} erscheint (höchstens ${step.warte_auf.sekunden} Sekunden).`;
  if ('merke' in step) return `Wert ${step.merke.name} aus der Adresse übernehmen.`;
  if ('aufnahme' in step) return `Ansicht ${quote(typeof step.aufnahme === 'string' ? step.aufnahme : step.aufnahme.name)} mit der freigegebenen Referenzansicht vergleichen.`;
  if ('anfrage' in step) return `${step.anfrage.methode} ${step.anfrage.pfad} aufrufen.`;
  const e = step.erwarte;
  return `Erwartung: ${[e.status !== undefined ? `HTTP ${e.status}` : '', e.enthaelt ? `Antwort enthält ${quote(e.enthaelt)}` : '', e.json ? `JSON ${JSON.stringify(e.json)}` : ''].filter(Boolean).join(', ')}.`;
}

class StepFailure extends Error {
  constructor(
    message: string,
    readonly expected?: string,
    readonly actual?: string,
  ) {
    super(message);
  }
}

/** Übersetzt eine Meldung des Browser-Werkzeugs in eine Aussage über die geprüfte Seite. */
function stepFailure(err: unknown): StepFailure {
  if (err instanceof StepFailure) return err;
  const text = clean(errorMessage(err)).replace(/^(locator|page)\.\w+: /, '');
  const timeout = /Timeout (\d+)ms exceeded/.exec(text);
  if (!timeout) return new StepFailure(text);
  const wanted = /waiting for (.+?)(?: - |$)/.exec(text)?.[1]?.trim();
  return new StepFailure(`Das Bedienelement war nach ${Math.round(Number(timeout[1]) / 1000)} Sekunden nicht bedienbar (nicht vorhanden, nicht sichtbar oder gesperrt)${wanted ? `; gesucht: ${wanted}` : ''}.`, 'vorhandenes, sichtbares und bedienbares Element');
}

/** Ziel nicht erreichbar – kein Fehler der geprüften Software. */
class Unreachable extends Error {}

/** Die Prüfung selbst ließ sich technisch nicht ausführen – ebenfalls kein Fehler der geprüften Software. */
class Technical extends Error {}

interface PageProbe {
  problems: { kind: string; message: string }[];
  links: string[];
}

/** Allgemeine Prüfungen einer Seite; läuft im Browser. */
function probePage(): PageProbe {
  const out: { kind: string; message: string }[] = [];
  const vw = document.documentElement.clientWidth;
  const sw = document.documentElement.scrollWidth;
  if (sw > vw + 1) out.push({ kind: 'ueberlauf', message: `Die Seite ist ${sw - vw} Bildpunkte breiter als der Bildschirm (horizontales Scrollen).` });
  const visible = (el: Element): boolean => {
    // Inhalte zugeklappter Bereiche (details) haben Maße, werden aber nicht dargestellt.
    if (typeof el.checkVisibility === 'function' && !el.checkVisibility()) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05;
  };
  const label = (el: Element): string => {
    const e = el as HTMLElement & { value?: string; name?: string };
    return (e.innerText || e.getAttribute('aria-label') || e.querySelector('img')?.getAttribute('alt') || e.value || e.name || e.tagName).replace(/\s+/g, ' ').trim().slice(0, 60);
  };
  // Inhalte in einem eigenen Rollbereich (z. B. breite Tabellen) sind durch Rollen erreichbar.
  const inScroller = (el: Element): boolean => {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (/(auto|scroll)/.test(s.overflowX) && p.scrollWidth > p.clientWidth) return true;
    }
    return false;
  };
  // Ein Verweis im Fließtext kann über mehrere Zeilen laufen. Maßgeblich sind dann seine Zeilenkästen: Das
  // umschließende Rechteck überdeckt auch fremden Text dieser Zeilen und meldete sonst Überlappungen, die es nicht gibt.
  const rectsOf = (el: Element): DOMRect[] => {
    const rects = [...el.getClientRects()].filter((r) => r.width > 1 && r.height > 1);
    return rects.length ? rects : [el.getBoundingClientRect()];
  };
  const interactive = [...document.querySelectorAll('button, a[href], input:not([type=hidden]), select, textarea, [role=button]')].filter((el) => visible(el) && !inScroller(el));
  const scrolled = { x: window.scrollX, y: window.scrollY };
  for (const el of interactive) {
    const r = el.getBoundingClientRect();
    // Bewusst aus dem Bild geschobene Elemente (z. B. Sprungverweise, die erst mit Fokus erscheinen) liegen ganz links außerhalb.
    if (r.right > vw + 1 || (r.left < -1 && r.right > 1)) out.push({ kind: 'abgeschnitten', message: `„${label(el)}“ ragt über den Bildschirmrand hinaus.` });
    if (r.right <= 1) continue;
    // Verdeckt ist ein Bedienelement, wenn an seiner Stelle etwas anderes liegt – auch nachdem es in den sichtbaren Bereich gerollt wurde (z. B. unter einer fest stehenden Leiste).
    if (r.top < 0 || r.bottom > window.innerHeight) el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const first = rectsOf(el)[0]!;
    const cx = first.left + first.width / 2;
    const cy = first.top + first.height / 2;
    if (cx >= 0 && cx <= vw && cy >= 0 && cy <= window.innerHeight) {
      const top = document.elementFromPoint(cx, cy);
      const wrapping = top?.closest('label');
      if (top && top !== el && !el.contains(top) && !top.contains(el) && !(wrapping && wrapping.contains(el))) {
        out.push({ kind: 'verdeckt', message: `„${label(el)}“ wird von einem anderen Element verdeckt (${top.tagName.toLowerCase()}${typeof top.className === 'string' && top.className ? `.${top.className.split(' ')[0]}` : ''}).` });
      }
    }
  }
  window.scrollTo({ left: scrolled.x, top: scrolled.y, behavior: 'instant' });
  for (const el of document.querySelectorAll('h1, h2, h3, p, td, th, dd, dt, li, label, button, a')) {
    if (!visible(el)) continue;
    const s = getComputedStyle(el);
    if (s.overflowX === 'hidden' && el.scrollWidth > el.clientWidth + 1 && s.textOverflow !== 'ellipsis') out.push({ kind: 'abgeschnitten', message: `Der Text „${label(el)}“ ist abgeschnitten.` });
  }
  const boxes = interactive.slice(0, 200).map((el) => ({ el, rects: rectsOf(el) }));
  const intersects = (x: DOMRect, y: DOMRect): boolean => Math.min(x.right, y.right) - Math.max(x.left, y.left) > 4 && Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top) > 4;
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i]!;
      const b = boxes[j]!;
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      if (a.rects.some((x) => b.rects.some((y) => intersects(x, y)))) out.push({ kind: 'ueberlappung', message: `„${label(a.el)}“ und „${label(b.el)}“ überlappen sich.` });
    }
  }
  for (const el of document.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]), select, textarea')) {
    if (!visible(el)) continue;
    // Maßgeblich ist die Zuordnung, die der Browser selbst herstellt (umschließende oder per „for“ verbundene Beschriftung).
    const named = el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || el.getAttribute('title') || ((el as HTMLInputElement).labels?.length ?? 0) > 0;
    if (!named) out.push({ kind: 'beschriftung', message: `Eingabefeld ohne Beschriftung (${el.getAttribute('name') || el.getAttribute('type') || el.tagName.toLowerCase()}).` });
  }
  const ids = new Map<string, number>();
  for (const el of document.querySelectorAll('[id]')) if (el.id) ids.set(el.id, (ids.get(el.id) ?? 0) + 1);
  for (const [id, n] of ids) {
    if (n > 1) out.push({ kind: 'kennung', message: `Die Kennung „${id}“ ist auf der Seite ${n}-mal vergeben; Beschriftungen, Sprungziele und Skripte treffen nur das erste Element.` });
  }
  return { problems: out.slice(0, 12), links: [...document.querySelectorAll<HTMLAnchorElement>('a[href]')].map((a) => a.href) };
}

interface RunState {
  /** Verweise, die in diesem Lauf bereits geprüft wurden (Adresse → Status und prüfender Durchlauf). */
  links: Map<string, { status: number; owner: string; pattern: string }>;
  /** Seiten, deren Darstellung je Bildschirmgröße bereits geprüft wurde (Schlüssel → prüfender Durchlauf). */
  probed: Map<string, string>;
}

const LINKS_PER_PATTERN = 3;

/** Fehlerarten der allgemeinen Seitenprüfungen: Sie hängen an der Seite, nicht am Prüffall, der sie zuerst besucht. */
export const PAGE_KINDS = new Set(['ueberlauf', 'abgeschnitten', 'verdeckt', 'ueberlappung', 'beschriftung', 'kennung', 'verweis']);

const PAGE_EXPECTED: Record<string, string> = {
  ueberlauf: 'Seite ohne horizontales Scrollen',
  beschriftung: 'jedes Eingabefeld hat eine Beschriftung',
  kennung: 'jede Kennung (id) kommt auf der Seite genau einmal vor',
};

/**
 * Trägt genau ein Element die Beschriftung im Wortlaut, ist es gemeint („Freigeben“ neben „Auftrag freigeben“);
 * sonst gilt das erste, dessen Beschriftung den Text enthält.
 */
async function preferExact(exact: Locator, loose: Locator): Promise<Locator> {
  return (await exact.count().catch(() => 0)) > 0 ? exact.first() : loose.first();
}

async function locate(page: Page, t: Target): Promise<Locator> {
  if (t.knopf) {
    const of = (exact: boolean) => page.getByRole('button', { name: t.knopf, exact }).or(page.getByRole('link', { name: t.knopf, exact }));
    return preferExact(of(true), of(false));
  }
  if (t.link) return preferExact(page.getByRole('link', { name: t.link, exact: true }), page.getByRole('link', { name: t.link }));
  if (t.text) return page.getByText(t.text).first();
  if (t.auswahl) return page.locator(t.auswahl).first();
  throw new StepFailure('Der Schritt nennt kein Ziel (knopf, link, text oder auswahl).');
}

async function locateField(page: Page, f: { feld?: string; auswahl?: string }): Promise<Locator> {
  if (f.feld) return preferExact(page.getByLabel(f.feld, { exact: true }), page.getByLabel(f.feld));
  if (f.auswahl) return page.locator(f.auswahl).first();
  throw new StepFailure('Der Schritt nennt kein Feld (feld oder auswahl).');
}

export class Runner {
  private browser: Browser | null = null;
  private readonly state: RunState = { links: new Map(), probed: new Map() };
  /** Der Durchlauf (Fall, Bildschirmgröße, Browser), der gerade prüft. */
  private owner = '';
  /** Aufeinanderfolgende Durchläufe, in denen das Ziel nicht erreichbar war. */
  private unreachable = 0;
  /** Angemeldete Sitzungen je Rolle (nur mit „pruefpfad“ in den Einstellungen). */
  private readonly sessions = new Map<string, Awaited<ReturnType<BrowserContext['storageState']>>>();
  private readonly timeout: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: RunnerOptions) {
    this.timeout = opts.stepTimeoutMs ?? 10_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async run(): Promise<CaseResult[]> {
    const { catalog, cases } = this.opts;
    const results: CaseResult[] = [];
    try {
      for (const c of cases) {
        const viewports = c.art === 'schnittstelle' ? ['-'] : (c.ansichten ?? Object.keys(catalog.settings.ansichten));
        for (const viewport of viewports) {
          for (const browser of c.art === 'schnittstelle' ? ['-'] : catalog.settings.browser) {
            const result = await this.withRetry(c, viewport, browser);
            results.push(result);
            await this.opts.onResult?.(result);
            // Ist das Ziel zweimal in Folge nicht erreichbar, endet der Lauf, statt jeden Fall auf die Zeitgrenze laufen zu lassen.
            if (this.unreachable >= 2) throw new Error(result.message ?? 'Das Ziel ist nicht erreichbar.');
          }
        }
      }
    } finally {
      await this.browser?.close().catch(() => undefined);
      this.browser = null;
    }
    return results;
  }

  /** Ein Fehler gilt als bestätigt, wenn er sich in der sofortigen Wiederholung erneut zeigt. */
  private async withRetry(c: QaCase, viewport: string, browser: string): Promise<CaseResult> {
    const first = await this.attempt(c, viewport, browser);
    if (first.status !== 'fail' && first.status !== 'error') return first;
    const second = await this.attempt(c, viewport, browser);
    return { ...second, attempts: 2, unstable: second.status === 'pass', durationMs: first.durationMs + second.durationMs, message: second.status === 'pass' ? `Erst in der Wiederholung bestanden; zuvor: ${first.message ?? ''}` : second.message };
  }

  private async attempt(c: QaCase, viewport: string, browser: string): Promise<CaseResult> {
    const started = Date.now();
    // Jede Seite wird je Lauf und Bildschirmgröße einmal allgemein geprüft. Wiederholt derselbe Durchlauf
    // (Bestätigung eines Fehlers), prüft er seine Seiten und Verweise erneut.
    this.owner = `${c.id}|${viewport}|${browser}`;
    for (const [key, owner] of this.state.probed) if (owner === this.owner) this.state.probed.delete(key);
    for (const [key, link] of this.state.links) if (link.owner === this.owner) this.state.links.delete(key);
    const base: CaseResult = { caseId: c.id, title: c.titel, functions: c.funktionen, viewport, browser, status: 'pass', attempts: 1, unstable: false, durationMs: 0, message: null, failures: [], steps: [], url: null, logs: [], shots: [], screenshot: null };
    try {
      const result = c.art === 'schnittstelle' ? await this.api(c, base) : await this.inBrowser(c, viewport, browser, base);
      this.unreachable = 0;
      result.durationMs = Date.now() - started;
      if (result.status === 'pass' && result.failures.length) result.status = 'fail';
      if (result.status === 'fail') result.message = result.failures[0]?.message ?? 'Fehlgeschlagen.';
      return result;
    } catch (err) {
      const unreachable = err instanceof Unreachable;
      this.unreachable = unreachable ? this.unreachable + 1 : 0;
      this.opts.log.warn({ fall: c.id, ansicht: viewport, err: errorMessage(err) }, 'Prüffall konnte nicht ausgeführt werden');
      return { ...base, status: 'error', durationMs: Date.now() - started, message: clean(unreachable ? err.message : `Die Prüfung konnte technisch nicht ausgeführt werden: ${errorMessage(err)}`) };
    }
  }

  private vars(text: string, account: Account | null, memory: Map<string, string>): string {
    return text.replace(/\$(konto\.email|konto\.kennwort|lauf|[a-z][a-z0-9_]*)/g, (whole, name: string) => {
      if (name === 'konto.email') return account?.email ?? whole;
      if (name === 'konto.kennwort') return account?.password.reveal() ?? whole;
      if (name === 'lauf') return this.opts.runToken ?? 'lauf';
      return memory.get(name) ?? whole;
    });
  }

  private async api(c: QaCase, result: CaseResult): Promise<CaseResult> {
    let last: { status: number; body: string } | null = null;
    for (const [i, step] of c.schritte.entries()) {
      result.steps.push(describeStep(step));
      if ('anfrage' in step) {
        const url = new URL(step.anfrage.pfad, this.opts.baseUrl);
        result.url = url.pathname;
        try {
          const res = await this.fetchImpl(url, {
            method: step.anfrage.methode,
            headers: { ...(step.anfrage.json !== undefined ? { 'content-type': 'application/json' } : {}), ...step.anfrage.kopfzeilen },
            body: step.anfrage.json !== undefined ? JSON.stringify(step.anfrage.json) : undefined,
            redirect: 'manual',
            signal: AbortSignal.timeout(20_000),
          });
          last = { status: res.status, body: await res.text() };
        } catch (err) {
          throw new Unreachable(`Das Ziel ${url.origin} ist nicht erreichbar (${errorMessage(err)}).`);
        }
      } else if ('erwarte' in step) {
        const e = step.erwarte;
        const fail = (expected: string, actual: string) => result.failures.push({ kind: 'schnittstelle', step: i + 1, message: `${result.url ?? ''}: erwartet ${expected}, erhalten ${actual}`, expected, actual: clean(actual), url: result.url ?? undefined });
        if (!last) throw new StepFailure('„erwarte“ ohne vorherige „anfrage“.');
        if (e.status !== undefined && last.status !== e.status) fail(`HTTP ${e.status}`, `HTTP ${last.status}`);
        if (e.enthaelt && !last.body.includes(e.enthaelt)) fail(`Antwort enthält ${quote(e.enthaelt)}`, last.body.slice(0, 200));
        if (e.json) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(last.body);
          } catch {
            parsed = undefined;
          }
          for (const [path, want] of Object.entries(e.json)) {
            const got = path.split('.').reduce<unknown>((acc, key) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[key] : undefined), parsed);
            if (JSON.stringify(got) !== JSON.stringify(want)) fail(`${path} = ${JSON.stringify(want)}`, `${path} = ${JSON.stringify(got) ?? 'nicht vorhanden'} (HTTP ${last.status})`);
          }
        }
      }
    }
    return result;
  }

  private async inBrowser(c: QaCase, viewport: string, browserName: string, result: CaseResult): Promise<CaseResult> {
    const { catalog, baseUrl } = this.opts;
    const size = catalog.settings.ansichten[viewport];
    if (!size) throw new Error(`Ansicht ${viewport} ist nicht beschrieben.`);
    const account = c.konto ? await this.opts.accounts(c.konto) : null;
    if (c.konto && !account) return { ...result, status: 'skipped', message: `Für die Rolle ${quote(c.konto)} ist in dieser Umgebung kein Testkonto hinterlegt.` };

    this.browser ??= await chromium.launch({ executablePath: this.opts.executablePath, proxy: this.opts.proxy ? { server: this.opts.proxy, bypass: '127.0.0.1,localhost' } : undefined });
    const checkPath = catalog.settings.anmeldung?.pruefpfad;
    const session = c.konto && checkPath ? this.sessions.get(c.konto) : undefined;
    const context = await this.browser.newContext({ viewport: { width: size.breite, height: size.hoehe }, locale: 'de-DE', timezoneId: 'Europe/Berlin', reducedMotion: 'reduce', storageState: session });
    context.setDefaultTimeout(this.timeout);
    const page = await context.newPage();
    const origin = new URL(baseUrl).origin;
    const expectsStatus = c.schritte.some((s) => 'erwarte_status' in s);
    let lastStatus: number | null = null;
    const noise: Failure[] = [];
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      const text = clean(m.text());
      result.logs.push(`Konsole: ${text}`);
      // Den Statuscode eines erwarteten Fehlers meldet der Browser auch in der Konsole; maßgeblich ist die Statusprüfung.
      if (/^Failed to load resource/.test(text)) return;
      noise.push({ kind: 'konsole', step: null, message: `Fehler in der Browser-Konsole: ${text}`, url: new URL(page.url()).pathname });
    });
    page.on('pageerror', (e) => {
      const text = clean(e.message);
      result.logs.push(`Skriptfehler: ${text}`);
      noise.push({ kind: 'konsole', step: null, message: `Skriptfehler auf der Seite: ${text}`, url: new URL(page.url()).pathname });
    });
    page.on('dialog', (d) => void d.accept().catch(() => undefined));
    page.on('response', (res) => {
      const req = res.request();
      let url: URL;
      try {
        url = new URL(res.url());
      } catch {
        return;
      }
      if (url.origin !== origin) return;
      if (req.isNavigationRequest() && req.frame() === page.mainFrame()) lastStatus = res.status();
      const bad = res.status() >= 500 || (res.status() >= 400 && !expectsStatus);
      if (!bad) return;
      result.logs.push(`Abruf: ${req.method()} ${url.pathname} → HTTP ${res.status()}`);
      noise.push({ kind: res.status() >= 500 ? 'netz' : 'status', step: null, message: `${req.method()} ${url.pathname} antwortet mit HTTP ${res.status()}.`, expected: 'erfolgreiche Antwort', actual: `HTTP ${res.status()}`, url: url.pathname });
    });

    const memory = new Map<string, string>();
    const v = (text: string) => this.vars(text, account, memory);
    // Für den Bericht: Werte des Laufs eingesetzt, Zugangsdaten des Testkontos nicht.
    const shown = (text: string) => this.vars(text, null, memory);
    let current = 0;
    try {
      if (account) {
        result.steps.push(`Mit dem Testkonto der Rolle ${quote(c.konto!)} anmelden.`);
        // Eine bestehende Sitzung der Rolle wird weiterverwendet, solange das Ziel sie noch anerkennt.
        const valid = session !== undefined && checkPath !== undefined && (await context.request.get(new URL(checkPath, baseUrl).toString(), { maxRedirects: 0, timeout: 15_000 }).then((r) => r.status() === 200, () => false));
        if (!valid) {
          if (session) await context.clearCookies();
          await this.login(page, account, memory);
          if (checkPath) this.sessions.set(c.konto!, await context.storageState());
        }
      }
      if (c.voraussetzung) {
        // Fehlt die Voraussetzung im geprüften System (z. B. noch keine Daten), ist der Fall nicht prüfbar – kein Fehler der Software.
        await this.step(page, { oeffne: c.voraussetzung.oeffne }, v, memory, c, viewport, browserName, result, () => lastStatus);
        const met = await (await locate(page, c.voraussetzung.sichtbar)).waitFor({ state: 'visible', timeout: Math.min(this.timeout, 3000) }).then(
          () => true,
          () => false,
        );
        if (!met) return await this.finish(context, { ...result, status: 'skipped', message: `Voraussetzung nicht erfüllt: ${c.voraussetzung.sonst}` });
      }
      for (const [i, step] of c.schritte.entries()) {
        current = i + 1;
        result.steps.push(describeStep(step, shown));
        if ('anmelden' in step) {
          const other = await this.opts.accounts(step.anmelden);
          if (!other) return await this.finish(context, { ...result, status: 'skipped', message: `Für die Rolle ${quote(step.anmelden)} ist in dieser Umgebung kein Testkonto hinterlegt.` });
          await context.clearCookies();
          await this.login(page, other, memory);
        } else await this.step(page, step, v, memory, c, viewport, browserName, result, () => lastStatus);
        if (!('erwarte_text' in step || 'erwarte_kein_text' in step || 'merke' in step)) await this.probe(page, viewport, result, current, origin);
      }
    } catch (err) {
      if (err instanceof Unreachable || err instanceof Technical) {
        await context.close().catch(() => undefined);
        throw err;
      }
      const failure = stepFailure(err);
      result.failures.unshift({ kind: 'schritt', step: current || null, message: `Schritt ${current} (${result.steps.at(-1) ?? ''}) ist fehlgeschlagen: ${clean(failure.message)}`, expected: failure.expected ?? c.erwartet, actual: failure.actual, url: safePath(page) });
    }
    // Allgemeine Befunde zählen erst nach dem beschriebenen Ablauf, damit der eigentliche Fehler vorn steht.
    result.failures.push(...dedupe(noise));
    result.url = safePath(page) ?? null;
    if (result.failures.length) result.screenshot = await page.screenshot({ fullPage: true, animations: 'disabled' }).catch(() => null);
    // Aufräumen läuft immer und zählt nicht zum Ergebnis: Was hier scheitert, steht im Protokoll des Durchlaufs.
    if (c.aufraeumen.length) {
      const scratch = { steps: [] as string[], shots: [], failures: [], logs: [] } as unknown as CaseResult;
      const kept = result.logs.length;
      let problem: string | null = null;
      for (const step of c.aufraeumen) {
        try {
          await this.step(page, step, v, memory, c, viewport, browserName, scratch, () => lastStatus);
        } catch (err) {
          problem = `Aufräumen unvollständig (${describeStep(step)}): ${clean(errorMessage(err)).split('\n')[0]}`;
          break;
        }
      }
      // Meldungen der Seite während des Aufräumens gehören nicht zu den Belegen des Ablaufs.
      result.logs.length = kept;
      if (problem) result.logs.push(problem);
    }
    return this.finish(context, result);
  }

  private async finish(context: BrowserContext, result: CaseResult): Promise<CaseResult> {
    await context.close().catch(() => undefined);
    return result;
  }

  private async login(page: Page, account: Account, memory: Map<string, string>): Promise<void> {
    const steps = this.opts.catalog.settings.anmeldung?.schritte ?? [];
    const v = (text: string) => this.vars(text, account, memory);
    const scratch = { steps: [] as string[], shots: [], failures: [], logs: [] } as unknown as CaseResult;
    for (const step of steps) {
      try {
        await this.step(page, step, v, memory, { id: 'anmeldung' } as QaCase, '-', '-', scratch, () => null);
      } catch (err) {
        if (err instanceof Unreachable) throw err;
        throw new StepFailure(`Die Anmeldung mit dem Testkonto ist fehlgeschlagen (${describeStep(step)}): ${clean(errorMessage(err))}`, 'Anmeldung gelingt');
      }
    }
  }

  private async step(page: Page, step: Step, v: (t: string) => string, memory: Map<string, string>, c: QaCase, viewport: string, browserName: string, result: CaseResult, status: () => number | null): Promise<void> {
    const { baseUrl } = this.opts;
    if ('oeffne' in step) {
      try {
        await page.goto(new URL(v(step.oeffne), baseUrl).toString(), { waitUntil: 'load', timeout: 30_000 });
      } catch (err) {
        const text = errorMessage(err);
        if (/ERR_CONNECTION|ERR_NAME_NOT_RESOLVED|ERR_ADDRESS_UNREACHABLE|ERR_TIMED_OUT|ERR_CERT|ERR_SSL|Timeout/i.test(text)) throw new Unreachable(`Das Ziel ${new URL(baseUrl).origin} ist nicht erreichbar (${clean(text.split('\n')[0] ?? text)}).`);
        throw err;
      }
    } else if ('klick' in step) {
      await (await locate(page, step.klick)).click();
      await page.waitForLoadState('load').catch(() => undefined);
    } else if ('fuelle' in step) await (await locateField(page, step.fuelle)).fill(v(step.fuelle.wert));
    else if ('waehle' in step) {
      // Der Wert bezeichnet die Auswahlmöglichkeit über ihre sichtbare Beschriftung oder ihren Wert.
      await (await locateField(page, step.waehle)).selectOption(v(step.waehle.wert));
    } else if ('haken' in step) await (await locateField(page, step.haken)).setChecked(step.haken.an);
    else if ('tippe' in step) await page.keyboard.type(v(step.tippe));
    else if ('taste' in step) {
      await page.keyboard.press(step.taste);
      await page.waitForLoadState('load').catch(() => undefined);
    } else if ('erwarte_text' in step) {
      const text = v(step.erwarte_text);
      await page.getByText(text).first().waitFor({ state: 'visible' }).catch(() => {
        throw new StepFailure(`Der erwartete Text ${quote(text)} erscheint nicht.`, `Die Seite zeigt ${quote(text)}`, 'Der Text fehlt.');
      });
    } else if ('erwarte_kein_text' in step) {
      const text = v(step.erwarte_kein_text);
      if (await page.getByText(text).first().isVisible().catch(() => false)) throw new StepFailure(`Der Text ${quote(text)} erscheint, obwohl er nicht erscheinen darf.`, `Die Seite zeigt nicht ${quote(text)}`, 'Der Text ist sichtbar.');
    } else if ('erwarte_sichtbar' in step) {
      const target = step.erwarte_sichtbar;
      const shown = await (await locate(page, target)).waitFor({ state: 'visible' }).then(
        () => true,
        // Ist das wörtlich beschriftete Element erst während des Wartens entstanden, zählt es ebenfalls.
        async () => (await locate(page, target)).isVisible().catch(() => false),
      );
      if (!shown) throw new StepFailure(`${describeTarget(target)} ist nicht sichtbar.`, `${describeTarget(target)} ist sichtbar`, 'Nicht sichtbar.');
    } else if ('erwarte_nicht_sichtbar' in step) {
      if (await (await locate(page, step.erwarte_nicht_sichtbar)).isVisible().catch(() => false)) throw new StepFailure(`${describeTarget(step.erwarte_nicht_sichtbar)} ist sichtbar, obwohl es nicht sichtbar sein darf.`);
    } else if ('erwarte_url' in step) {
      const want = v(step.erwarte_url);
      // „~“ leitet ein Muster ein; sonst gilt der Pfad, mit „?“ auch die Abfrage, im Wortlaut.
      const matches = (u: URL) => (want.startsWith('~') ? new RegExp(want.slice(1)).test(u.pathname + u.search) : want.includes('?') ? u.pathname + u.search === want : u.pathname === want);
      await page.waitForURL((u) => matches(u), { timeout: this.timeout }).catch(() => {
        throw new StepFailure(`Die Adresse lautet ${safePath(page)} statt ${want}.`, want, safePath(page) ?? '');
      });
    } else if ('erwarte_status' in step) {
      if (status() !== step.erwarte_status) throw new StepFailure(`Die Seite antwortet mit HTTP ${status() ?? 'unbekannt'} statt ${step.erwarte_status}.`, `HTTP ${step.erwarte_status}`, `HTTP ${status() ?? 'unbekannt'}`);
    } else if ('warte_auf' in step) {
      const w = step.warte_auf;
      const loc = w.text ? page.getByText(v(w.text)).first() : page.locator(w.auswahl ?? 'body').first();
      await loc.waitFor({ state: 'visible', timeout: w.sekunden * 1000 }).catch(() => {
        throw new StepFailure(`${w.text ? quote(v(w.text)) : w.auswahl} ist nach ${w.sekunden} Sekunden nicht erschienen.`);
      });
    } else if ('merke' in step) {
      const m = new RegExp(step.merke.aus_url).exec(page.url());
      if (!m?.[1]) throw new StepFailure(`Die Adresse ${safePath(page)} passt nicht zum Muster ${step.merke.aus_url}.`);
      // Der Wert steht den folgenden Schritten als $name zur Verfügung.
      memory.set(step.merke.name, m[1]);
    } else if ('aufnahme' in step) {
      const name = typeof step.aufnahme === 'string' ? step.aufnahme : step.aufnahme.name;
      const masks = [...this.opts.catalog.settings.maske, ...(typeof step.aufnahme === 'string' ? [] : step.aufnahme.maske)];
      await page.evaluate(inPage(() => document.fonts.ready.then(() => undefined))).catch(() => undefined);
      const image = await page.screenshot({ fullPage: true, animations: 'disabled', caret: 'hide', mask: masks.map((m) => page.locator(m)) });
      const reference = await this.opts.reference({ caseId: c.id, shot: name, viewport, browser: browserName });
      const size = imageSize(image);
      if (!reference) result.shots.push({ name, image, ...size, state: 'ohne_referenz', ratio: null, diff: null });
      else {
        const cmp = compareImages(reference, image);
        const changed = !cmp.sameSize || cmp.ratio > this.opts.catalog.settings.bildabweichung_max;
        result.shots.push({ name, image, ...size, state: changed ? 'abweichung' : 'gleich', ratio: cmp.ratio, diff: cmp.diff });
        if (changed) {
          const actual = cmp.sameSize ? `${(cmp.ratio * 100).toLocaleString('de-DE', { maximumFractionDigits: 2 })} % der Bildpunkte weichen ab` : 'Die Bildgröße weicht ab.';
          result.failures.push({ kind: 'darstellung', step: result.steps.length, message: `Die Ansicht ${quote(name)} weicht von der freigegebenen Referenzansicht ab (${actual}).`, expected: 'Darstellung wie in der freigegebenen Referenzansicht', actual, url: safePath(page) });
        }
      }
    }
  }

  /**
   * Ruft einen Verweis mit der Anmeldung der Seite ab, ohne deren Sitzung zu berühren: Cookies der Antwort
   * werden verworfen. Sonst könnte die Prüfung den geprüften Ablauf verändern (z. B. ein neu ausgestelltes Formular).
   */
  private async linkStatus(page: Page, address: string): Promise<number> {
    const cookies = await page.context().cookies(address).catch(() => []);
    try {
      const res = await this.fetchImpl(address, { headers: cookies.length ? { cookie: cookies.map((c) => `${c.name}=${c.value}`).join('; ') } : {}, redirect: 'manual', signal: AbortSignal.timeout(15_000) });
      await res.body?.cancel().catch(() => undefined);
      return res.status;
    } catch {
      return 0;
    }
  }

  /** Allgemeine Prüfungen der aktuellen Seite: Darstellung, Beschriftung, Verweise. */
  private async probe(page: Page, viewport: string, result: CaseResult, stepNo: number, origin: string): Promise<void> {
    let url: URL;
    try {
      url = new URL(page.url());
    } catch {
      return;
    }
    if (url.origin !== origin) return;
    const key = `${viewport}|${url.pathname}`;
    if (this.state.probed.has(key)) return;
    // Lädt die Seite gerade neu, gelingt die Auswertung im zweiten Anlauf. Scheitert sie weiter, gilt die Seite
    // nicht als geprüft: Der Durchlauf endet als „nicht ausführbar“ statt stillschweigend als bestanden.
    const probe = await page.evaluate(inPage(probePage)).catch(async () => {
      await page.waitForLoadState('domcontentloaded').catch(() => undefined);
      if (new URL(page.url()).pathname !== url.pathname) return null;
      return page.evaluate(inPage(probePage)).catch((err: unknown) => {
        throw new Technical(`Die allgemeinen Seitenprüfungen ließen sich auf ${url.pathname} nicht ausführen (${clean(errorMessage(err)).split('\n')[0]}).`);
      });
    });
    if (!probe) return;
    this.state.probed.set(key, this.owner);
    for (const p of probe.problems) result.failures.push({ kind: p.kind, step: stepNo, message: `${url.pathname}: ${p.message}`, expected: PAGE_EXPECTED[p.kind] ?? 'vollständig sichtbare, nicht überlappende Bedienelemente', actual: p.message, url: url.pathname });
    const skip = this.opts.catalog.settings.links_ausnehmen;
    for (const href of new Set(probe.links)) {
      let link: URL;
      try {
        link = new URL(href);
      } catch {
        continue;
      }
      link.hash = '';
      if (link.origin !== origin || skip.some((s) => link.pathname.startsWith(s))) continue;
      // Sprungziele auf derselben Seite sind kein Abruf.
      if (link.pathname === url.pathname && link.search === url.search) continue;
      const address = link.toString();
      let status = this.state.links.get(address)?.status;
      if (status === undefined) {
        // Gleichartige Verweise (z. B. Listeneinträge mit laufender Nummer) werden je Lauf stichprobenartig geprüft.
        const pattern = link.pathname.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, 'ID').replace(/\d+/g, 'N');
        let same = 0;
        for (const l of this.state.links.values()) if (l.pattern === pattern) same += 1;
        if (same >= LINKS_PER_PATTERN) continue;
        status = await this.linkStatus(page, address);
        this.state.links.set(address, { status, owner: this.owner, pattern });
      }
      if (status === 0 || status >= 400) {
        const actual = `Der Verweis ${link.pathname}${link.search} führt ins Leere (${status === 0 ? 'nicht erreichbar' : `HTTP ${status}`}).`;
        result.logs.push(`Verweis: ${link.pathname}${link.search} → ${status === 0 ? 'nicht erreichbar' : `HTTP ${status}`}`);
        result.failures.push({ kind: 'verweis', step: stepNo, message: `${url.pathname}: ${actual}`, expected: 'erreichbare Seite', actual, url: url.pathname });
      }
    }
  }
}

function safePath(page: Page): string | undefined {
  try {
    const u = new URL(page.url());
    return u.pathname + u.search;
  } catch {
    return undefined;
  }
}

function dedupe(failures: Failure[]): Failure[] {
  const seen = new Set<string>();
  return failures.filter((f) => {
    const key = `${f.kind}|${f.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function runCases(opts: RunnerOptions): Promise<CaseResult[]> {
  return new Runner(opts).run();
}
