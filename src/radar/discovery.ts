import * as cheerio from 'cheerio';
import { type Db, many, maybeOne, one } from '../db.js';
import { sha256 } from '../util/canonical.js';
import { errorMessage } from '../util/log.js';
import { type RadarDeps } from './collect.js';

/**
 * Anbieter-Entdeckung. Neue Anbieter entstehen als Kandidaten und werden erst nach Bestätigung
 * beobachtet. Zwei Wege:
 *  - Verzeichnisquelle: eine öffentliche Seite, die Anbieter verlinkt (Verband, Partnerliste, Messe).
 *  - Suchquelle: eine gespeicherte Suchanfrage über eine Suchschnittstelle (benötigt einen Schlüssel).
 * Gefundene Inhalte sind Daten: Sie legen ausschließlich Kandidaten an.
 */

export interface SearchHit {
  url: string;
  title: string;
}

export interface ProviderSearch {
  readonly name: string;
  search(query: string, opts: { country?: string; language?: string; count?: number }): Promise<SearchHit[]>;
}

/** Brave Search API (Web Search). Nicht mit echtem Schlüssel geprüft; Schnittstelle laut Anbieterdokumentation. */
export class BraveSearch implements ProviderSearch {
  readonly name = 'brave';

  constructor(
    private apiKey: { reveal(): string },
    private fetchImpl: typeof fetch = fetch,
    private endpoint = 'https://api.search.brave.com/res/v1/web/search',
  ) {}

  async search(query: string, opts: { country?: string; language?: string; count?: number } = {}): Promise<SearchHit[]> {
    const q = new URLSearchParams({ q: query, count: String(Math.min(opts.count ?? 20, 20)) });
    if (opts.country) q.set('country', opts.country);
    if (opts.language) q.set('search_lang', opts.language);
    const res = await this.fetchImpl(`${this.endpoint}?${q.toString()}`, {
      signal: AbortSignal.timeout(20_000),
      headers: { accept: 'application/json', 'x-subscription-token': this.apiKey.reveal() },
    });
    if (!res.ok) throw new Error(`Suchschnittstelle: HTTP ${res.status}`);
    const json = (await res.json()) as { web?: { results?: { url?: unknown; title?: unknown }[] } };
    return (json.web?.results ?? [])
      .filter((r): r is { url: string; title: string } => typeof r.url === 'string')
      .map((r) => ({ url: r.url, title: typeof r.title === 'string' ? r.title : '' }));
  }
}

/** Plattformen und Dienste, die keine Anbieter im Sinne des Radars sind. */
const NOT_A_PROVIDER = [
  'linkedin.com', 'facebook.com', 'instagram.com', 'twitter.com', 'x.com', 'youtube.com', 'youtu.be', 'xing.com', 'tiktok.com',
  'google.com', 'google.de', 'goo.gl', 'apple.com', 'microsoft.com', 'github.com', 'wikipedia.org', 'kununu.com', 'glassdoor.de',
  'whatsapp.com', 'wa.me', 't.me', 'pinterest.com', 'vimeo.com', 'medium.com', 'amazon.de', 'amazon.com', 'archive.org',
  'cookiebot.com', 'usercentrics.com', 'onetrust.com', 'trustpilot.com', 'provenexpert.com', 'indeed.com', 'stepstone.de',
];

export function candidateDomain(rawUrl: string, baseUrl?: string): string | null {
  let url: URL;
  try {
    url = new URL(rawUrl, baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) return null;
  if (NOT_A_PROVIDER.some((d) => host === d || host.endsWith(`.${d}`))) return null;
  return host;
}

/** Externe Domains, auf die eine Verzeichnisseite verlinkt (mit Linktext als vorläufigem Namen). */
export function extractLinkedDomains(html: string, pageUrl: string): { domain: string; name: string }[] {
  const own = candidateDomain(pageUrl);
  const $ = cheerio.load(html);
  const found = new Map<string, string>();
  $('a[href]').each((_, el) => {
    const domain = candidateDomain($(el).attr('href') ?? '', pageUrl);
    if (!domain || domain === own || (own && (domain.endsWith(`.${own}`) || own.endsWith(`.${domain}`)))) return;
    const text = $(el).text().replace(/\s+/g, ' ').trim();
    if (!found.has(domain) || (found.get(domain) === '' && text)) found.set(domain, text.slice(0, 120));
  });
  return [...found.entries()].map(([domain, name]) => ({ domain, name })).sort((a, b) => a.domain.localeCompare(b.domain));
}

interface DiscoverySource {
  id: string;
  locator: string;
  config: { segmente?: string[]; land?: string; sprache?: string };
}

export interface DiscoveryResult {
  status: string;
  found: number;
  newCandidates: string[];
  message: string | null;
}

export const SEARCH_PREFIX = 'suche:';

/** Legt eine Verzeichnis- oder Suchquelle an (wiederholbar). */
export async function registerDiscoverySource(
  db: Db,
  input: { url?: string; query?: string; segments: string[]; country?: string; language?: string; intervalMinutes?: number },
): Promise<string> {
  const locator = input.url ?? `${SEARCH_PREFIX}${input.query ?? ''}`;
  if (locator === SEARCH_PREFIX) throw new Error('Verzeichnisadresse oder Suchanfrage fehlt.');
  const row = await one<{ id: string }>(
    db,
    `insert into source (kind, role, locator, perspective, render_mode, fetch_interval_minutes, max_age_minutes, access, config)
     values ('feed', 'feed', $1, 'public', 'static', $2, $3, $4, $5)
     on conflict (kind, locator, perspective) do update set config = excluded.config,
       fetch_interval_minutes = excluded.fetch_interval_minutes, max_age_minutes = excluded.max_age_minutes, enabled = true
     returning id`,
    [
      locator,
      input.intervalMinutes ?? 10_080,
      (input.intervalMinutes ?? 10_080) * 3,
      input.url ? 'public' : 'api_key',
      JSON.stringify({ segmente: input.segments, land: input.country, sprache: input.language }),
    ],
  );
  return row.id;
}

/** Wertet eine Entdeckungsquelle aus und legt neue Anbieter als Kandidaten an. */
export async function discover(deps: RadarDeps & { search?: ProviderSearch }, sourceId: string): Promise<DiscoveryResult> {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());
  const src = await one<DiscoverySource & { kind: string }>(db, 'select id, kind, locator, config from source where id = $1', [sourceId]);
  if (src.kind !== 'feed') throw new Error(`Quelle ${src.locator} ist keine Entdeckungsquelle.`);
  const run = await one<{ id: number }>(db, `insert into fetch_run (source_id, origin, status, started_at) values ($1, 'live', 'running', $2) returning id`, [
    sourceId,
    now(),
  ]);
  const fail = async (status: string, message: string, httpStatus?: number): Promise<DiscoveryResult> => {
    await db.query('update fetch_run set status = $2, http_status = $3, error_message = $4, finished_at = $5 where id = $1', [
      run.id,
      status,
      httpStatus ?? null,
      message.slice(0, 500),
      now(),
    ]);
    return { status, found: 0, newCandidates: [], message };
  };

  let found: { domain: string; name: string }[];
  let finalUrl: string | null = null;
  if (src.locator.startsWith(SEARCH_PREFIX)) {
    if (!deps.search) return fail('error', 'Keine Suchschnittstelle eingerichtet (Schlüssel fehlt).');
    try {
      const hits = await deps.search.search(src.locator.slice(SEARCH_PREFIX.length), { country: src.config.land, language: src.config.sprache });
      const map = new Map<string, string>();
      for (const h of hits) {
        const d = candidateDomain(h.url);
        if (d && !map.has(d)) map.set(d, h.title.slice(0, 120));
      }
      found = [...map.entries()].map(([domain, name]) => ({ domain, name })).sort((a, b) => a.domain.localeCompare(b.domain));
    } catch (err) {
      return fail('error', errorMessage(err));
    }
  } else {
    const outcome = await deps.fetcher.fetch(src.locator, {}, 'static');
    if (outcome.status === 'not_modified') return fail('error', 'Unerwartete Antwort 304.');
    if (outcome.status !== 'ok') return fail(outcome.status, outcome.message, outcome.httpStatus);
    finalUrl = outcome.finalUrl;
    found = extractLinkedDomains(outcome.html, outcome.finalUrl);
  }

  const text = found.map((f) => f.domain).join('\n');
  const at = now();
  const newCandidates: string[] = [];
  await db.tx(async (q) => {
    const previous = await maybeOne<{ snapshot_id: string }>(
      q,
      `select snapshot_id from fetch_run where source_id = $1 and status in ('ok', 'unchanged') order by checked_at desc, id desc limit 1`,
      [sourceId],
    );
    const snapshot = await one<{ id: string }>(
      q,
      `insert into snapshot (source_id, content_hash, first_seen_at, final_url, http_status, text_content, meta)
       values ($1, $2, $3, $4, 200, $5, $6)
       on conflict (source_id, content_hash) do update set meta = excluded.meta returning id`,
      [sourceId, sha256(text), at, finalUrl, text, JSON.stringify({ gefunden: found.length })],
    );
    await q.query(
      `update fetch_run set status = $2, http_status = 200, snapshot_id = $3, checked_at = $4, available_at = $4, finished_at = $4 where id = $1`,
      [run.id, previous?.snapshot_id === snapshot.id ? 'unchanged' : 'ok', snapshot.id, at],
    );
    for (const f of found) {
      const created = await maybeOne<{ id: string }>(
        q,
        `insert into provider (name, domain, segments, status, discovered_via, first_seen_at)
         values ($1, $2, $3, 'candidate', $4, $5) on conflict (domain) do nothing returning id`,
        [f.name || f.domain, f.domain, src.config.segmente ?? [], src.locator, at],
      );
      if (!created) continue;
      newCandidates.push(f.domain);
      await q.query(
        `insert into signal (kind, provider_id, effective_at, available_at, detail) values ('provider_new', $1, $2, $2, $3)
         on conflict do nothing`,
        [created.id, at, JSON.stringify({ quelle: src.locator })],
      );
    }
  });
  return { status: 'ok', found: found.length, newCandidates, message: null };
}

/** Bestätigt einen Kandidaten: Er wird beobachtet und erhält seine Startseite als erste Quelle. */
export async function confirmCandidate(db: Db, providerId: string, segments: string[], actor: string, intervalMinutes = 1440): Promise<void> {
  await db.tx(async (q) => {
    const p = await one<{ domain: string }>(
      q,
      `update provider set status = 'watched', segments = $2 where id = $1 and status in ('candidate', 'ignored') returning domain`,
      [providerId, segments],
    );
    await q.query(
      `insert into source (kind, role, provider_id, locator, perspective, render_mode, fetch_interval_minutes, max_age_minutes)
       values ('web_page', 'home', $1, $2, 'public', 'auto', $3, $4) on conflict (kind, locator, perspective) do nothing`,
      [providerId, `https://${p.domain}/`, intervalMinutes, intervalMinutes * 3],
    );
    await q.query(`insert into audit_event (actor, action, subject_type, subject_id, detail) values ($1, 'radar.kandidat_bestaetigt', 'provider', $2, $3)`, [
      actor,
      providerId,
      JSON.stringify({ domain: p.domain, segments }),
    ]);
  });
}

export async function ignoreCandidate(db: Db, providerId: string, actor: string): Promise<void> {
  await db.query(`update provider set status = 'ignored' where id = $1 and status = 'candidate'`, [providerId]);
  await db.query(`insert into audit_event (actor, action, subject_type, subject_id) values ($1, 'radar.kandidat_ignoriert', 'provider', $2)`, [actor, providerId]);
}

export async function dueDiscoverySources(db: Db, limit = 20): Promise<string[]> {
  const rows = await many<{ id: string }>(
    db,
    `select s.id from source s
     left join lateral (select max(f.started_at) as last_attempt from fetch_run f where f.source_id = s.id) l on true
     where s.enabled and s.kind = 'feed' and s.fetch_interval_minutes is not null
       and (l.last_attempt is null or l.last_attempt < now() - make_interval(mins => s.fetch_interval_minutes))
     order by l.last_attempt nulls first limit $1`,
    [limit],
  );
  return rows.map((r) => r.id);
}
