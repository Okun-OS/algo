import { type Queryable, many } from '../db.js';
import { type EvaluationResult } from './evaluate.js';
import { gapRank } from './requirements.js';

/** Lesende Abfragen für Oberfläche, Kommandozeile und Berichte. */

export interface SourceStatusRow {
  id: string;
  kind: string;
  role: string;
  locator: string;
  enabled: boolean;
  provider: string | null;
  domain: string | null;
  provider_status: string | null;
  fetch_interval_minutes: number | null;
  max_age_minutes: number | null;
  /** Letzter erfolgreicher Abruf (Zustand der Quelle bestätigt). */
  last_ok_at: Date | null;
  last_ok_origin: string | null;
  /** Letzter Datenstand: seit wann der zuletzt bestätigte Inhalt vorliegt. */
  content_since: Date | null;
  last_attempt_at: Date | null;
  last_status: string | null;
  last_error: string | null;
  failures_since_ok: number;
  /** true, wenn der letzte erfolgreiche Abruf älter ist als das Zeitziel der Quelle. */
  stale: boolean;
}

export async function sourceStatus(q: Queryable, opts: { onlyProblems?: boolean } = {}): Promise<SourceStatusRow[]> {
  const rows = await many<SourceStatusRow>(
    q,
    `select s.id, s.kind, s.role, s.locator, s.enabled, p.name as provider, p.domain, p.status as provider_status,
            s.fetch_interval_minutes, s.max_age_minutes,
            ok.checked_at as last_ok_at, ok.origin as last_ok_origin, sn.first_seen_at as content_since,
            la.started_at as last_attempt_at, la.status as last_status, la.error_message as last_error,
            (select count(*) from fetch_run f where f.source_id = s.id and f.origin = 'live'
               and f.status not in ('ok', 'unchanged', 'running')
               and f.started_at > coalesce(ok_live.checked_at, '-infinity'::timestamptz)) as failures_since_ok,
            (s.max_age_minutes is not null and
              (ok_live.checked_at is null or ok_live.checked_at < now() - make_interval(mins => s.max_age_minutes))) as stale
     from source s
     left join provider p on p.id = s.provider_id
     left join lateral (select f.checked_at, f.origin, f.snapshot_id from fetch_run f
                        where f.source_id = s.id and f.status in ('ok', 'unchanged')
                        order by f.checked_at desc, f.id desc limit 1) ok on true
     left join lateral (select f.checked_at from fetch_run f
                        where f.source_id = s.id and f.origin = 'live' and f.status in ('ok', 'unchanged')
                        order by f.checked_at desc, f.id desc limit 1) ok_live on true
     left join snapshot sn on sn.id = ok.snapshot_id
     left join lateral (select f.started_at, f.status, f.error_message from fetch_run f
                        where f.source_id = s.id and f.origin = 'live' and f.status <> 'running'
                        order by f.started_at desc, f.id desc limit 1) la on true
     where (p.id is null or p.status in ('watched', 'self'))
     order by p.domain nulls last, s.locator`,
  );
  return opts.onlyProblems ? rows.filter((r) => r.stale || (r.last_status !== null && r.last_status !== 'ok' && r.last_status !== 'unchanged')) : rows;
}

export interface MarketRow {
  evaluation_id: string;
  feature_key: string;
  segment: string;
  area: string | null;
  as_of: Date;
  created_at: Date;
  ruleset_version: string;
  result: EvaluationResult;
}

/** Aktueller Bewertungsstand je Merkmal für ein Segment und einen Bereich (null = bereichsübergreifend). */
export async function marketOverview(q: Queryable, segment: string, area: string | null): Promise<MarketRow[]> {
  return many<MarketRow>(
    q,
    `select distinct on (e.feature_key) e.id as evaluation_id, e.feature_key, e.segment, e.area, e.as_of, e.created_at, e.ruleset_version, e.result
     from evaluation e
     where e.segment = $1 and e.area is not distinct from $2 and not e.is_backtest
     order by e.feature_key, e.created_at desc, e.id desc`,
    [segment, area],
  );
}

export interface RecommendationRow {
  id: string;
  evaluation_id: string;
  feature_key: string;
  segment: string;
  area: string | null;
  decision: string;
  next_step: string;
  relevance: string;
  evidence_strength: string;
  preliminary: boolean;
  status: string;
  order_id: string | null;
  created_at: Date;
  result: EvaluationResult;
}

const DECISION_ORDER = `case r.decision when 'jetzt_testen' then 0 when 'ausbauen' then 1 when 'gezielt_vorbereiten' then 2 when 'zurueckstellen' then 3 else 4 end`;

export async function recommendations(q: Queryable, opts: { status?: string; decision?: string; limit?: number } = {}): Promise<RecommendationRow[]> {
  return many<RecommendationRow>(
    q,
    `select r.id, r.evaluation_id, r.feature_key, r.segment, r.area, r.decision, r.next_step, r.relevance, r.evidence_strength,
            r.preliminary, r.status, r.order_id, r.created_at, e.result
     from recommendation r join evaluation e on e.id = r.evaluation_id
     where r.status = $1 and ($2::text is null or r.decision = $2)
     order by ${DECISION_ORDER}, r.segment, r.area nulls first, r.feature_key
     limit $3`,
    [opts.status ?? 'open', opts.decision ?? null, opts.limit ?? 500],
  );
}

export interface GapRow {
  id: string;
  gap_key: string;
  evaluation_kind: string;
  feature_key: string | null;
  segment: string | null;
  area: string | null;
  missing: string;
  enables: string;
  candidates: string[];
  alternative: string | null;
  cost_note: string | null;
  next_step: string;
  status: string;
  first_detected_at: Date;
  last_detected_at: Date;
}

export async function dataGaps(q: Queryable, includeResolved = false): Promise<GapRow[]> {
  const rows = await many<GapRow>(q, `select * from data_gap where ($1 or status <> 'resolved') order by gap_key`, [includeResolved]);
  return rows.map((g, i) => ({ g, i })).sort((a, b) => gapRank(a.g.gap_key) - gapRank(b.g.gap_key) || a.i - b.i).map((x) => x.g);
}

export interface SignalRow {
  id: string;
  kind: string;
  provider: string;
  domain: string;
  feature_key: string | null;
  effective_at: Date;
  detected_at: Date;
  detail: Record<string, unknown>;
  from_snapshot_id: string | null;
  to_snapshot_id: string | null;
}

export async function recentSignals(q: Queryable, limit = 100): Promise<SignalRow[]> {
  return many<SignalRow>(
    q,
    `select g.id, g.kind, p.name as provider, p.domain, g.feature_key, g.effective_at, g.detected_at, g.detail, g.from_snapshot_id, g.to_snapshot_id
     from signal g join provider p on p.id = g.provider_id
     order by g.effective_at desc, g.id limit $1`,
    [limit],
  );
}

export async function radarCounts(q: Queryable): Promise<Record<string, number>> {
  const rows = await many<{ k: string; n: number }>(
    q,
    `select 'anbieter_beobachtet' as k, count(*) as n from provider where status = 'watched'
     union all select 'anbieter_kandidaten', count(*) from provider where status = 'candidate'
     union all select 'quellen', count(*) from source where enabled
     union all select 'inhaltsversionen', count(*) from snapshot
     union all select 'pruefungen_erfolgreich', count(*) from fetch_run where status in ('ok', 'unchanged')
     union all select 'abrufe_fehlgeschlagen', count(*) from fetch_run where status not in ('ok', 'unchanged', 'running')
     union all select 'beobachtungen', count(*) from observation
     union all select 'signale', count(*) from signal
     union all select 'bewertungen', count(*) from evaluation where not is_backtest
     union all select 'empfehlungen_offen', count(*) from recommendation where status = 'open'
     union all select 'datenluecken_offen', count(*) from data_gap where status <> 'resolved'`,
  );
  return Object.fromEntries(rows.map((r) => [r.k, r.n]));
}
