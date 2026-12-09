import { type RadarDeps, collectSource } from '../../src/radar/collect.js';
import { PageFetcher } from '../../src/radar/fetcher.js';
import { evaluateAll } from '../../src/radar/pipeline.js';
import { type LoadedRuleset, loadLatestRuleset } from '../../src/radar/rules.js';
import { type Db } from '../../src/db.js';
import { createLogger } from '../../src/util/log.js';
import { FILLER, TestServer } from './http.js';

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

const DAY = 86_400_000;

/**
 * Legt einen kleinen Marktstand an, wie ihn eine frisch eingerichtete Instanz nach den ersten Erhebungen hat:
 * zwölf beobachtete Anbieter, drei Erhebungen über fünf Monate (die Verbreitung eines Merkmals steigt),
 * Bewertungen, Empfehlungen und offener Datenbedarf. Die Zeitpunkte liegen relativ zum Ausführungszeitpunkt.
 */
export async function seedMarket(db: Db): Promise<void> {
  const web = await new TestServer().start();
  const now = Date.now();
  try {
    for (let i = 0; i < 12; i += 1) {
      await addProvider(db, `anbieter${String(i).padStart(2, '0')}.example`, ['ki'], [{ url: `${web.url}/p${i}/leistungen`, role: 'offer' }], new Date(now - 300 * DAY));
    }
    const round = async (at: Date, withAgents: number): Promise<void> => {
      const radar = await testRadar(db, { now: () => at });
      for (let i = 0; i < 12; i += 1) {
        web.page(`/p${i}/leistungen`, `<p>Softwareentwicklung und Chatbots.${i < withAgents ? ' Wir entwickeln KI-Agenten.' : ''} Stand ${at.toISOString().slice(0, 7)}.</p>${FILLER}`);
      }
      const sources = await db.query<{ id: string }>(`select id from source where kind = 'web_page' order by locator`);
      for (const s of sources.rows) await collectSource(radar, s.id);
    };
    await round(new Date(now - 150 * DAY), 2);
    await round(new Date(now - 80 * DAY), 2);
    await round(new Date(now - 5 * DAY), 7);
    await evaluateAll(await testRadar(db), { asOf: new Date(now), trigger: 'manuell' });
  } finally {
    await web.stop();
  }
}
