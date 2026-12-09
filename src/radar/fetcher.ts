import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { errorMessage } from '../util/log.js';
import { RobotsCache } from './robots.js';

export type FetchFailure =
  | 'http_error'
  | 'network_error'
  | 'timeout'
  | 'robots_blocked'
  | 'tdm_reserved'
  | 'too_large'
  | 'unsupported_content'
  | 'error';

export type FetchOutcome =
  | {
      status: 'ok';
      httpStatus: number;
      finalUrl: string;
      html: string;
      etag: string | null;
      lastModified: string | null;
      rendered: boolean;
    }
  | { status: 'not_modified'; httpStatus: 304 }
  | { status: FetchFailure; httpStatus?: number; message: string };

export interface FetcherOptions {
  userAgent: string;
  /** Kurzname, mit dem robots.txt-Gruppen abgeglichen werden. */
  userAgentToken?: string;
  timeoutMs?: number;
  maxBytes?: number;
  /** Mindestabstand zwischen zwei Abrufen desselben Hosts. */
  minDelayMs?: number;
  /** Vorbehalte gegen maschinelle Auswertung (TDM-Reservation) beachten. */
  respectTdmReservation?: boolean;
  fetchImpl?: typeof fetch;
  /** Optionale Darstellung im Browser für Seiten, deren Inhalt erst per Skript entsteht. */
  renderer?: PageRenderer;
  /** Erlaubt Abrufe privater Adressen (nur für Tests gegen lokale Server). */
  allowPrivateHosts?: boolean;
}

export interface PageRenderer {
  render(url: string, userAgent: string, timeoutMs: number): Promise<{ html: string; finalUrl: string; httpStatus: number }>;
}

const DEFAULTS = { timeoutMs: 20_000, maxBytes: 3_000_000, minDelayMs: 5_000 };
const MAX_REDIRECTS = 5;

/**
 * Ruft öffentliche Seiten zurückhaltend ab: robots.txt und TDM-Vorbehalte werden beachtet,
 * je Host gilt ein Mindestabstand, Größe und Dauer sind begrenzt. Jeder Fehlschlag wird als
 * Abrufstatus klassifiziert.
 */
export class PageFetcher {
  private robots: RobotsCache;
  private tdm = new Map<string, { patterns: string[]; expires: number }>();
  private nextSlot = new Map<string, number>();
  private fetchImpl: typeof fetch;
  private opts: Required<Pick<FetcherOptions, 'timeoutMs' | 'maxBytes' | 'minDelayMs'>> & FetcherOptions;

  constructor(options: FetcherOptions) {
    this.opts = { ...DEFAULTS, ...options };
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.robots = new RobotsCache(
      async (url) => {
        const res = await this.rawFetch(url, {});
        if (res.kind !== 'response') return null;
        return { status: res.response.status, body: res.response.ok ? await res.response.text() : '' };
      },
      options.userAgentToken ?? 'OKUN-Intelligence-Radar',
    );
  }

  async fetch(
    rawUrl: string,
    conditional: { etag?: string | null; lastModified?: string | null } = {},
    renderMode: 'static' | 'browser' | 'auto' = 'auto',
  ): Promise<FetchOutcome> {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return { status: 'error', message: `Ungültige Adresse: ${rawUrl}` };
    }

    let response: Response | undefined;
    // Weiterleitungen werden einzeln verfolgt, damit jede Station dieselben Prüfungen durchläuft.
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const blocked = await this.checkAllowed(url);
      if (blocked) return blocked;
      const policy = await this.robots.policyFor(url);
      await this.waitForSlot(url.host, policy.crawlDelaySeconds);

      if (renderMode === 'browser') return this.renderInBrowser(url);

      const headers: Record<string, string> = {};
      if (hop === 0 && conditional.etag) headers['if-none-match'] = conditional.etag;
      if (hop === 0 && conditional.lastModified) headers['if-modified-since'] = conditional.lastModified;
      const res = await this.rawFetch(url.toString(), headers);
      if (res.kind === 'timeout') return { status: 'timeout', message: `Keine Antwort innerhalb von ${this.opts.timeoutMs} ms.` };
      if (res.kind === 'network') return { status: 'network_error', message: res.message };

      const location = res.response.headers.get('location');
      if (res.response.status >= 300 && res.response.status < 400 && res.response.status !== 304 && location) {
        await res.response.body?.cancel().catch(() => undefined);
        try {
          url = new URL(location, url);
        } catch {
          return { status: 'error', message: 'Ungültige Weiterleitung.' };
        }
        continue;
      }
      response = res.response;
      break;
    }
    if (!response) return { status: 'error', message: `Mehr als ${MAX_REDIRECTS} Weiterleitungen.` };

    if (response.status === 304) return { status: 'not_modified', httpStatus: 304 };
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { status: 'http_error', httpStatus: response.status, message: `HTTP ${response.status}` };
    }
    if (this.opts.respectTdmReservation !== false && response.headers.get('tdm-reservation') === '1') {
      await response.body?.cancel().catch(() => undefined);
      return { status: 'tdm_reserved', httpStatus: response.status, message: 'Der Betreiber hat die maschinelle Auswertung vorbehalten (TDM-Reservation).' };
    }
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (contentType && !contentType.includes('html') && !contentType.includes('text/plain')) {
      await response.body?.cancel().catch(() => undefined);
      return { status: 'unsupported_content', httpStatus: response.status, message: `Inhaltstyp ${contentType}` };
    }
    let body: string | null;
    try {
      body = await readLimited(response, this.opts.maxBytes);
    } catch (err) {
      return { status: 'network_error', httpStatus: response.status, message: `Übertragung abgebrochen: ${errorMessage(err)}` };
    }
    if (body === null) return { status: 'too_large', httpStatus: response.status, message: `Antwort größer als ${this.opts.maxBytes} Byte.` };
    if (this.opts.respectTdmReservation !== false && /<meta[^>]+name=["']tdm-reservation["'][^>]+content=["']1["']/i.test(body)) {
      return { status: 'tdm_reserved', httpStatus: response.status, message: 'Der Betreiber hat die maschinelle Auswertung vorbehalten (Meta-Angabe).' };
    }

    return {
      status: 'ok',
      httpStatus: response.status,
      finalUrl: url.toString(),
      html: body,
      etag: response.headers.get('etag'),
      lastModified: response.headers.get('last-modified'),
      rendered: false,
    };
  }

  /**
   * Prüft ohne Abruf der Seite, ob eine Adresse ausgewertet werden darf (robots.txt, TDM-Vorbehalt).
   * Wird auch vor der Auswertung von Archivkopien derselben Adresse verwendet.
   */
  async checkPermitted(rawUrl: string): Promise<{ status: FetchFailure; message: string } | null> {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return { status: 'error', message: `Ungültige Adresse: ${rawUrl}` };
    }
    const blocked = await this.checkAllowed(url);
    return blocked && blocked.status !== 'ok' && blocked.status !== 'not_modified' ? { status: blocked.status, message: blocked.message } : null;
  }

  /** Prüft Protokoll, Zieladresse, robots.txt und TDM-Vorbehalt für eine Adresse. */
  private async checkAllowed(url: URL): Promise<FetchOutcome | null> {
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      return { status: 'error', message: `Nicht unterstütztes Protokoll: ${url.protocol}` };
    }
    if (!this.opts.allowPrivateHosts && (await resolvesToPrivateAddress(url.hostname))) {
      return { status: 'error', message: 'Private oder lokale Adressen werden nicht abgerufen.' };
    }
    const policy = await this.robots.policyFor(url);
    if (policy.unavailable) {
      return { status: 'network_error', message: `robots.txt nicht abrufbar (${policy.unavailable}); ohne sie wird die Seite nicht abgerufen.` };
    }
    if (!policy.isAllowed(url.pathname + url.search)) {
      return { status: 'robots_blocked', message: 'Abruf laut robots.txt nicht erlaubt.' };
    }
    if (this.opts.respectTdmReservation !== false && (await this.tdmReserved(url))) {
      return { status: 'tdm_reserved', message: 'Der Betreiber hat die maschinelle Auswertung vorbehalten (tdmrep.json).' };
    }
    return null;
  }

  /** Zweiter Versuch im Browser, wenn der statische Abruf kaum sichtbaren Text enthält. */
  async renderInBrowser(url: URL): Promise<FetchOutcome> {
    if (!this.opts.renderer) {
      return { status: 'unsupported_content', message: 'Inhalt entsteht erst per Skript; Browser-Darstellung ist nicht eingerichtet.' };
    }
    try {
      const r = await this.opts.renderer.render(url.toString(), this.opts.userAgent, this.opts.timeoutMs);
      if (r.httpStatus >= 400) return { status: 'http_error', httpStatus: r.httpStatus, message: `HTTP ${r.httpStatus}` };
      return { status: 'ok', httpStatus: r.httpStatus, finalUrl: r.finalUrl, html: r.html, etag: null, lastModified: null, rendered: true };
    } catch (err) {
      return { status: 'error', message: `Browser-Darstellung fehlgeschlagen: ${errorMessage(err)}` };
    }
  }

  private async rawFetch(
    url: string,
    headers: Record<string, string>,
  ): Promise<{ kind: 'response'; response: Response } | { kind: 'timeout' } | { kind: 'network'; message: string }> {
    try {
      const response = await this.fetchImpl(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(this.opts.timeoutMs),
        headers: {
          'user-agent': this.opts.userAgent,
          accept: 'text/html,application/xhtml+xml;q=0.9,text/plain;q=0.5',
          'accept-language': 'de-DE,de;q=0.9,en;q=0.6',
          ...headers,
        },
      });
      return { kind: 'response', response };
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      if (name === 'TimeoutError' || name === 'AbortError') return { kind: 'timeout' };
      const cause = err instanceof Error && err.cause instanceof Error ? `: ${err.cause.message}` : '';
      return { kind: 'network', message: `${errorMessage(err)}${cause}` };
    }
  }

  private async waitForSlot(host: string, crawlDelaySeconds: number | null): Promise<void> {
    const delay = Math.max(this.opts.minDelayMs, Math.min(60, crawlDelaySeconds ?? 0) * 1000);
    const now = Date.now();
    const slot = Math.max(now, this.nextSlot.get(host) ?? 0);
    this.nextSlot.set(host, slot + delay);
    if (slot > now) await new Promise((r) => setTimeout(r, slot - now));
  }

  /** Prüft /.well-known/tdmrep.json (TDM Reservation Protocol) je Ursprung. */
  private async tdmReserved(url: URL): Promise<boolean> {
    let entry = this.tdm.get(url.origin);
    if (!entry || entry.expires < Date.now()) {
      const patterns: string[] = [];
      const res = await this.rawFetch(`${url.origin}/.well-known/tdmrep.json`, {});
      if (res.kind === 'response' && res.response.ok) {
        try {
          const json: unknown = JSON.parse((await readLimited(res.response, 200_000)) ?? '[]');
          if (Array.isArray(json)) {
            for (const item of json) {
              if (item && typeof item === 'object' && (item as Record<string, unknown>)['tdm-reservation'] === 1) {
                const location = (item as Record<string, unknown>).location;
                patterns.push(typeof location === 'string' ? location : '/*');
              }
            }
          }
        } catch {
          // Kein gültiges JSON: kein erklärter Vorbehalt.
        }
      } else if (res.kind === 'response') {
        await res.response.body?.cancel().catch(() => undefined);
      }
      entry = { patterns, expires: Date.now() + 6 * 60 * 60 * 1000 };
      this.tdm.set(url.origin, entry);
    }
    return entry.patterns.some((p) => globMatch(p, url.pathname));
  }
}

function globMatch(pattern: string, path: string): boolean {
  const re = new RegExp('^' + pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
  return re.test(path) || (!pattern.includes('*') && path.startsWith(pattern));
}

async function readLimited(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const buf = Buffer.concat(chunks);
  const charset = (response.headers.get('content-type') ?? '').match(/charset=([^;]+)/i)?.[1]?.trim().toLowerCase();
  try {
    return new TextDecoder(charset || 'utf-8').decode(buf);
  } catch {
    return new TextDecoder('utf-8').decode(buf);
  }
}

export function isPrivateAddress(address: string): boolean {
  const a = address.toLowerCase();
  if (isIP(a) === 4) {
    if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(a)) return true;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(a)) return true;
    if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a)) return true;
    return false;
  }
  if (isIP(a) === 6) {
    if (a === '::1' || a === '::') return true;
    if (a.startsWith('fc') || a.startsWith('fd') || a.startsWith('fe80')) return true;
    const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]!);
    return false;
  }
  return false;
}

/**
 * Schutz vor Abrufen interner Ziele: Hostnamen werden aufgelöst und jede Adresse geprüft.
 * Nicht auflösbare Namen gelten nicht als privat; der Abruf scheitert dann als Netzfehler.
 */
export async function resolvesToPrivateAddress(hostname: string): Promise<boolean> {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (isIP(h)) return isPrivateAddress(h);
  try {
    const addresses = await lookup(h, { all: true });
    return addresses.some((a) => isPrivateAddress(a.address));
  } catch {
    return false;
  }
}
