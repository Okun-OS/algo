import { type RadarDeps } from '../../src/radar/collect.js';
import { PageFetcher } from '../../src/radar/fetcher.js';
import { type LoadedRuleset, loadLatestRuleset } from '../../src/radar/rules.js';
import { type Db } from '../../src/db.js';
import { createLogger } from '../../src/util/log.js';

let cached: LoadedRuleset | undefined;

export async function ruleset(): Promise<LoadedRuleset> {
  cached ??= await loadLatestRuleset();
  return cached;
}

/** Radar-Abhängigkeiten für Tests gegen lokale Server (keine Wartezeiten, private Adressen erlaubt). */
export async function testRadar(db: Db, opts: { now?: () => Date; fetchImpl?: typeof fetch } = {}): Promise<RadarDeps> {
  return {
    db,
    log: createLogger('silent'),
    ruleset: await ruleset(),
    fetcher: new PageFetcher({ userAgent: 'radar-test/1.0', userAgentToken: 'radar-test', minDelayMs: 0, allowPrivateHosts: true, fetchImpl: opts.fetchImpl }),
    now: opts.now,
  };
}

export async function addProvider(db: Db, domain: string, segments: string[], pages: { url: string; role: string }[], firstSeen?: Date): Promise<{ providerId: string; sourceIds: string[] }> {
  const p = await db.query<{ id: string }>(
    `insert into provider (name, domain, segments, status, discovered_via, first_seen_at) values ($1, $2, $3, 'watched', 'test', coalesce($4, now())) returning id`,
    [domain, domain, segments, firstSeen ?? null],
  );
  const providerId = p.rows[0]!.id;
  const sourceIds: string[] = [];
  for (const page of pages) {
    const s = await db.query<{ id: string }>(
      `insert into source (kind, role, provider_id, locator, render_mode, fetch_interval_minutes, max_age_minutes)
       values ('web_page', $1, $2, $3, 'static', 1440, 4320) returning id`,
      [page.role, providerId, page.url],
    );
    sourceIds.push(s.rows[0]!.id);
  }
  return { providerId, sourceIds };
}
