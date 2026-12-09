import { type Db, many, one } from '../db.js';
import { errorMessage } from '../util/log.js';
import { type RadarDeps, ensureExtraction, recomputeSignals } from './collect.js';
import { addDays } from './stats.js';
import { htmlToText } from './text.js';

/**
 * Historische Stände aus dem Internet Archive (Wayback Machine).
 *
 * Eine Archivkopie belegt den öffentlichen Zustand einer Seite zum Zeitpunkt der Aufnahme.
 * Sie wird als Prüfung mit Herkunft „wayback“ gespeichert; Prüf- und Verfügbarkeitszeitpunkt
 * sind der Aufnahmezeitpunkt. Rücktests sehen damit nur, was damals öffentlich sichtbar war.
 */

export interface Capture {
  /** Aufnahmezeitpunkt, 14-stellig (yyyyMMddHHmmss, UTC). */
  timestamp: string;
  original: string;
}

export interface WaybackOptions {
  userAgent: string;
  fetchImpl?: typeof fetch;
  /** Mindestabstand zwischen zwei Anfragen an das Archiv. */
  minDelayMs?: number;
  timeoutMs?: number;
  maxBytes?: number;
  cdxUrl?: string;
  availabilityUrl?: string;
  replayBase?: string;
}

export function captureDate(timestamp: string): Date {
  const t = timestamp.padEnd(14, '0');
  return new Date(Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 1, +t.slice(6, 8), +t.slice(8, 10), +t.slice(10, 12), +t.slice(12, 14)));
}

const stamp = (d: Date) => d.toISOString().replace(/[-:T]/g, '').slice(0, 14);

export class WaybackClient {
  private next = 0;
  private fetchImpl: typeof fetch;
  private o: Required<Omit<WaybackOptions, 'fetchImpl'>>;

  constructor(options: WaybackOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.o = {
      minDelayMs: 2500,
      timeoutMs: 30_000,
      maxBytes: 3_000_000,
      cdxUrl: 'https://web.archive.org/cdx/search/cdx',
      availabilityUrl: 'https://archive.org/wayback/available',
      replayBase: 'https://web.archive.org/web',
      ...options,
    };
  }

  private async request(url: string): Promise<Response> {
    let lastError = 'unbekannt';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const now = Date.now();
      const slot = Math.max(now, this.next);
      this.next = slot + this.o.minDelayMs;
      if (slot > now) await new Promise((r) => setTimeout(r, slot - now));
      try {
        const res = await this.fetchImpl(url, {
          signal: AbortSignal.timeout(this.o.timeoutMs),
          headers: { 'user-agent': this.o.userAgent, accept: 'application/json,text/html;q=0.9' },
        });
        if (res.status === 429 || res.status >= 500) {
          await res.body?.cancel().catch(() => undefined);
          const retryAfter = Number(res.headers.get('retry-after'));
          const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 120) * 1000 : this.o.minDelayMs * 4 ** (attempt + 1);
          this.next = Date.now() + wait;
          lastError = `HTTP ${res.status}`;
          continue;
        }
        return res;
      } catch (err) {
        lastError = errorMessage(err);
        this.next = Date.now() + this.o.minDelayMs * 2 ** (attempt + 1);
      }
    }
    throw new Error(`Internet Archive nicht erreichbar (${lastError}).`);
  }

  /** Alle Aufnahmen einer Adresse im Zeitraum, höchstens eine je Monat (CDX-Schnittstelle). */
  async listCaptures(url: string, from: Date, to: Date): Promise<Capture[]> {
    const q = new URLSearchParams({ url, output: 'json', fl: 'timestamp,original', from: stamp(from).slice(0, 8), to: stamp(to).slice(0, 8), collapse: 'timestamp:6' });
    q.append('filter', 'statuscode:200');
    q.append('filter', 'mimetype:text/html');
    const res = await this.request(`${this.o.cdxUrl}?${q.toString()}`);
    if (!res.ok) throw new Error(`CDX-Abfrage: HTTP ${res.status}`);
    const body = (await res.text()).trim();
    if (!body) return [];
    const rows: unknown = JSON.parse(body);
    if (!Array.isArray(rows)) return [];
    const out: Capture[] = [];
    for (const row of rows.slice(1)) {
      if (Array.isArray(row) && typeof row[0] === 'string' && typeof row[1] === 'string' && /^\d{14}$/.test(row[0])) {
        out.push({ timestamp: row[0], original: row[1] });
      }
    }
    return out.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }

  /** Die einer Zielzeit nächste Aufnahme (Verfügbarkeits-Schnittstelle; Ausweichweg ohne CDX). */
  async closestCapture(url: string, target: Date): Promise<Capture | null> {
    const q = new URLSearchParams({ url, timestamp: stamp(target) });
    const res = await this.request(`${this.o.availabilityUrl}?${q.toString()}`);
    if (!res.ok) throw new Error(`Verfügbarkeitsabfrage: HTTP ${res.status}`);
    const json = (await res.json()) as {
      error?: { code?: string; message?: string };
      archived_snapshots?: { closest?: { available?: boolean; status?: string; timestamp?: string; url?: string } };
    };
    // Eine Störung des Archivs ist keine Aussage über den Bestand.
    if (json.error) throw new Error(`Verfügbarkeitsabfrage: ${json.error.code ?? 'Fehler'} ${json.error.message ?? ''}`.trim());
    const c = json.archived_snapshots?.closest;
    if (!c?.available || c.status !== '200' || !c.timestamp || !/^\d{14}$/.test(c.timestamp)) return null;
    const original = c.url?.replace(/^https?:\/\/web\.archive\.org\/web\/\d+(?:[a-z]{2}_)?\//, '') ?? url;
    return { timestamp: c.timestamp, original };
  }

  /** Lädt die unveränderte Archivkopie (Kennung „id_“: ohne Umschreibungen des Archivs). */
  async fetchCapture(capture: Capture): Promise<string> {
    const res = await this.request(`${this.o.replayBase}/${capture.timestamp}id_/${capture.original}`);
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`Archivkopie ${capture.timestamp}: HTTP ${res.status}`);
    }
    const type = (res.headers.get('content-type') ?? '').toLowerCase();
    if (type && !type.includes('html')) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`Archivkopie ${capture.timestamp}: Inhaltstyp ${type}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > this.o.maxBytes) throw new Error(`Archivkopie ${capture.timestamp}: größer als ${this.o.maxBytes} Byte`);
    const charset = type.match(/charset=([^;]+)/i)?.[1]?.trim();
    try {
      return new TextDecoder(charset || 'utf-8').decode(buf);
    } catch {
      return buf.toString('utf8');
    }
  }
}

export interface CaptureTarget {
  at: Date;
  /** Eine Aufnahme zählt nur, wenn sie höchstens so viele Tage vor dem Zieltermin liegt. */
  maxAgeDays: number;
}

/** Wählt je Zieltermin die letzte Aufnahme davor (innerhalb des zulässigen Alters), ohne Doppelungen. */
export function selectCaptures(captures: Capture[], targets: CaptureTarget[]): Capture[] {
  const chosen = new Map<string, Capture>();
  for (const target of targets) {
    const t = stamp(target.at);
    const oldest = stamp(new Date(target.at.getTime() - target.maxAgeDays * 86_400_000));
    let best: Capture | undefined;
    for (const c of captures) {
      if (c.timestamp > t) break;
      if (c.timestamp >= oldest) best = c;
    }
    if (best) chosen.set(best.timestamp, best);
  }
  return [...chosen.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

export interface BackfillOptions {
  /** Zieltermine, zu denen ein historischer Stand gebraucht wird (Standard: laut Regelparametern). */
  targets?: CaptureTarget[];
  now?: Date;
}

export interface BackfillResult {
  status: 'ok' | 'nicht_erlaubt' | 'archiv_nicht_erreichbar';
  message: string | null;
  available: number;
  stored: number;
  alreadyStored: number;
  unusable: number;
  failed: number;
}

/**
 * Zieltermine: die Stichtage der Zeitreihe (rückwärts im Schrittabstand der Regelparameter)
 * und der Stichtag der Vorperiode, damit die Veränderung schon beim ersten Lauf vorliegt.
 */
export function historyTargets(deps: Pick<RadarDeps, 'ruleset'>, now: Date): CaptureTarget[] {
  const p = deps.ruleset.rules.parameter;
  const steps = Math.floor((p.historie_jahre.wert * 365) / p.historie_schritt_tage.wert);
  const out: CaptureTarget[] = [];
  for (let k = steps; k >= 1; k -= 1) {
    out.push({ at: new Date(addDays(now.toISOString(), -k * p.historie_schritt_tage.wert)), maxAgeDays: p.historie_fenster_tage.wert });
  }
  out.push({ at: new Date(addDays(now.toISOString(), -p.zeitfenster_tage.wert)), maxAgeDays: p.zeitfenster_tage.wert });
  return out.sort((a, b) => a.at.getTime() - b.at.getTime());
}

/**
 * Ergänzt die Historie einer Quelle aus dem Internet Archive. Wiederholbar: bereits gespeicherte
 * Aufnahmen werden übersprungen. Vorbehalte des Seitenbetreibers (robots.txt, TDM) gelten auch
 * für Archivkopien seiner Seite.
 */
export async function backfillSource(deps: RadarDeps & { wayback: WaybackClient }, sourceId: string, opts: BackfillOptions = {}): Promise<BackfillResult> {
  const { db, wayback, ruleset } = deps;
  const now = opts.now ?? deps.now?.() ?? new Date();
  const result: BackfillResult = { status: 'ok', message: null, available: 0, stored: 0, alreadyStored: 0, unusable: 0, failed: 0 };
  const src = await one<{ id: string; kind: string; locator: string; provider_id: string | null }>(
    db,
    'select id, kind, locator, provider_id from source where id = $1',
    [sourceId],
  );
  if (src.kind !== 'web_page') throw new Error(`Quelle ${src.locator}: Historie ist nur für Webseiten verfügbar.`);

  const denied = await deps.fetcher.checkPermitted(src.locator);
  if (denied && (denied.status === 'robots_blocked' || denied.status === 'tdm_reserved')) {
    return { ...result, status: 'nicht_erlaubt', message: denied.message };
  }

  const targets = opts.targets ?? historyTargets(deps, now);
  if (targets.length === 0) return result;
  let selected: Capture[];
  try {
    const from = new Date(Math.min(...targets.map((x) => x.at.getTime() - x.maxAgeDays * 86_400_000)));
    const to = new Date(Math.max(...targets.map((x) => x.at.getTime())));
    selected = selectCaptures(await wayback.listCaptures(src.locator, from, to), targets);
  } catch (cdxError) {
    // Ausweichweg: je Zieltermin die nächstgelegene Aufnahme erfragen.
    try {
      const found = new Map<string, Capture>();
      for (const target of targets) {
        const c = await wayback.closestCapture(src.locator, target.at);
        if (!c) continue;
        const age = (target.at.getTime() - captureDate(c.timestamp).getTime()) / 86_400_000;
        if (age >= 0 && age <= target.maxAgeDays) found.set(c.timestamp, c);
      }
      selected = [...found.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    } catch (err) {
      return { ...result, status: 'archiv_nicht_erreichbar', message: `${errorMessage(cdxError)} / ${errorMessage(err)}` };
    }
  }
  result.available = selected.length;

  const have = new Set(
    (await many<{ checked_at: Date }>(db, `select checked_at from fetch_run where source_id = $1 and origin = 'wayback'`, [sourceId])).map((r) =>
      r.checked_at.toISOString(),
    ),
  );
  const minText = deps.minTextLength ?? 300;
  for (const capture of selected) {
    const at = captureDate(capture.timestamp);
    if (have.has(at.toISOString())) {
      result.alreadyStored += 1;
      continue;
    }
    let html: string;
    try {
      html = await wayback.fetchCapture(capture);
    } catch (err) {
      result.failed += 1;
      deps.log.warn({ quelle: src.locator, aufnahme: capture.timestamp, err: errorMessage(err) }, 'Archivkopie nicht abrufbar');
      continue;
    }
    const page = htmlToText(html);
    if (page.text.length < minText) {
      result.unusable += 1;
      continue;
    }
    await storeCapture(db, deps, sourceId, capture, at, page);
    result.stored += 1;
  }
  if (result.stored > 0 && src.provider_id) await recomputeSignals(db, src.provider_id, ruleset);
  return result;
}

async function storeCapture(
  db: Db,
  deps: Pick<RadarDeps, 'ruleset'>,
  sourceId: string,
  capture: Capture,
  at: Date,
  page: ReturnType<typeof htmlToText>,
): Promise<void> {
  await db.tx(async (q) => {
    const snapshot = await one<{ id: string }>(
      q,
      `insert into snapshot (source_id, content_hash, first_seen_at, final_url, http_status, title, text_content, meta)
       values ($1, $2, $3, $4, 200, $5, $6, $7)
       on conflict (source_id, content_hash) do update set first_seen_at = least(snapshot.first_seen_at, excluded.first_seen_at)
       returning id`,
      [sourceId, page.contentHash, at, capture.original, page.title, page.text, JSON.stringify({ wayback: capture.timestamp, description: page.description })],
    );
    await q.query(
      `insert into fetch_run (source_id, origin, started_at, finished_at, status, http_status, snapshot_id, checked_at, available_at)
       values ($1, 'wayback', $2, now(), 'ok', 200, $3, $2, $2)
       on conflict (source_id, checked_at) where origin = 'wayback' do nothing`,
      [sourceId, at, snapshot.id],
    );
    await ensureExtraction(q, snapshot.id, page.text, deps.ruleset);
  });
}
