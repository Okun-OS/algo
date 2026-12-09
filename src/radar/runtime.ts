import { type Config, radarUserAgent, userAgentToken } from '../config.js';
import { type Db } from '../db.js';
import { type Worker, PermanentJobError, enqueue } from '../jobs.js';
import { type Log } from '../util/log.js';
import { SecretValue } from '../util/redact.js';
import { type RadarDeps, collectSource, dueSources } from './collect.js';
import { type ProviderSearch, BraveSearch, discover, dueDiscoverySources } from './discovery.js';
import { PageFetcher } from './fetcher.js';
import { evaluateAll } from './pipeline.js';
import { BrowserRenderer } from './render.js';
import { type LoadedRuleset, loadLatestRuleset, registerRuleset } from './rules.js';
import { WaybackClient, backfillSource } from './wayback.js';

export interface Radar extends RadarDeps {
  wayback: WaybackClient | null;
  search: ProviderSearch | undefined;
  close(): Promise<void>;
}

export interface RadarOptions {
  ruleset?: LoadedRuleset;
  fetchImpl?: typeof fetch;
  allowPrivateHosts?: boolean;
  minDelayMs?: number;
  /** Browser-Darstellung für Skript-Seiten (Standard: an). */
  browser?: boolean;
}

/** Baut die Laufzeitumgebung des Radars aus der Konfiguration. */
export async function createRadar(cfg: Config, db: Db, log: Log, opts: RadarOptions = {}): Promise<Radar> {
  const ruleset = opts.ruleset ?? (await loadLatestRuleset());
  await registerRuleset(db, ruleset);
  const userAgent = radarUserAgent(cfg);
  const renderer =
    opts.browser === false
      ? undefined
      : new BrowserRenderer({
          executablePath: cfg.OKUN_CHROMIUM_PATH,
          allowPrivateHosts: opts.allowPrivateHosts,
          proxy: process.env.HTTPS_PROXY ?? process.env.https_proxy,
        });
  const fetcher = new PageFetcher({
    userAgent,
    userAgentToken: userAgentToken(userAgent),
    fetchImpl: opts.fetchImpl,
    allowPrivateHosts: opts.allowPrivateHosts,
    minDelayMs: opts.minDelayMs,
    renderer,
  });
  const wayback = cfg.OKUN_WAYBACK === '1' ? new WaybackClient({ userAgent, fetchImpl: opts.fetchImpl }) : null;
  const search = cfg.BRAVE_SEARCH_API_KEY ? new BraveSearch(new SecretValue(cfg.BRAVE_SEARCH_API_KEY), opts.fetchImpl) : undefined;
  return { db, log, fetcher, ruleset, wayback, search, close: async () => renderer?.close() };
}

const EVALUATE_DEBOUNCE_MS = 120_000;

/** Stößt eine Neubewertung an; mehrere Auslöser in kurzer Folge ergeben einen Lauf. */
export async function requestEvaluation(db: Db, trigger: string, delayMs = EVALUATE_DEBOUNCE_MS): Promise<void> {
  await enqueue(db, 'radar.evaluate', { trigger }, { dedupeKey: 'radar.evaluate', runAt: new Date(Date.now() + delayMs) });
}

/** Hintergrundaufgaben des Radars: fällige Abrufe, Entdeckung, Historie und Neubewertung. */
export function registerRadarJobs(worker: Worker, radar: Radar): void {
  const { db, log } = radar;

  worker.register('radar.tick', async () => {
    for (const id of await dueSources(db)) await enqueue(db, 'radar.fetch', { sourceId: id }, { dedupeKey: `radar.fetch:${id}`, maxAttempts: 1 });
    for (const id of await dueDiscoverySources(db)) await enqueue(db, 'radar.discover', { sourceId: id }, { dedupeKey: `radar.discover:${id}`, maxAttempts: 1 });
    // Tägliche Neubewertung: Zeitfenster verschieben sich auch ohne neue Beobachtung.
    const day = new Date().toISOString().slice(0, 10);
    const done = await db.query(`select 1 from job where kind = 'radar.evaluate' and payload->>'tag' = $1 limit 1`, [day]);
    if (done.rowCount === 0) await enqueue(db, 'radar.evaluate', { trigger: 'geplant', tag: day }, { dedupeKey: 'radar.evaluate' });
  });

  worker.register('radar.fetch', async (payload) => {
    const sourceId = String(payload.sourceId ?? '');
    if (!sourceId) throw new PermanentJobError('sourceId fehlt');
    const result = await collectSource(radar, sourceId);
    log.info({ quelle: sourceId, status: result.status, geaendert: result.changed }, 'Quelle abgerufen');
    if (result.changed) await requestEvaluation(db, 'neue_beobachtung');
  });

  worker.register('radar.discover', async (payload) => {
    const sourceId = String(payload.sourceId ?? '');
    if (!sourceId) throw new PermanentJobError('sourceId fehlt');
    const result = await discover(radar, sourceId);
    log.info({ quelle: sourceId, status: result.status, gefunden: result.found, neu: result.newCandidates.length }, 'Entdeckungsquelle ausgewertet');
  });

  worker.register('radar.backfill', async (payload) => {
    const sourceId = String(payload.sourceId ?? '');
    if (!sourceId) throw new PermanentJobError('sourceId fehlt');
    if (!radar.wayback) throw new PermanentJobError('Historie aus dem Internet Archive ist nicht freigeschaltet (OKUN_WAYBACK=1).');
    const result = await backfillSource({ ...radar, wayback: radar.wayback }, sourceId);
    log.info({ quelle: sourceId, ...result }, 'Historie ergänzt');
    if (result.stored > 0) await requestEvaluation(db, 'historie');
  });

  worker.register('radar.evaluate', async (payload) => {
    await evaluateAll(radar, { trigger: typeof payload.trigger === 'string' ? payload.trigger : 'geplant' });
  });
}
