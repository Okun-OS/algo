import { type Queryable, many, maybeOne } from '../db.js';
import { type Area, type EvaluationInputs, type FeaturePoint, type ProviderFeatureState, type SeriesPoint } from './evaluate.js';
import { type Feature, type LoadedRuleset, type SourceRole } from './rules.js';
import { addDays } from './stats.js';

/** Zustand einer Quelle zu einem Stichtag: ihre letzte erfolgreiche Prüfung im Zeitraum. */
export interface SourceState {
  domain: string;
  name: string;
  segments: string[];
  knownSince: Date;
  locator: string;
  role: SourceRole;
  perspective: string;
  origin: string;
  checkedAt: Date;
  contentHash: string;
  /** Merkmal → wörtlicher Beleg. */
  features: Record<string, string>;
}

export const ALL_SEGMENTS = 'gesamt';

/**
 * Liefert je Quelle beobachteter Anbieter die letzte erfolgreiche Prüfung, die zum Stichtag
 * bekannt sein konnte (available_at <= Stichtag) und im Zeitraum liegt. Ältere Prüfungen zählen
 * nicht: Der Anbieter gilt dann im Zeitraum als nicht prüfbar.
 */
export async function marketStateAsOf(q: Queryable, extractor: string, asOf: Date, windowDays: number): Promise<SourceState[]> {
  const rows = await many<{
    domain: string;
    name: string;
    segments: string[];
    first_seen_at: Date;
    locator: string;
    role: SourceRole;
    perspective: string;
    origin: string;
    checked_at: Date;
    content_hash: string;
    features: Record<string, string> | null;
  }>(
    q,
    `with latest as (
       select distinct on (f.source_id) f.source_id, f.snapshot_id, f.checked_at, f.origin
       from fetch_run f
       where f.status in ('ok', 'unchanged') and f.checked_at <= $1 and f.available_at <= $1
       order by f.source_id, f.checked_at desc, f.id desc)
     select p.domain, p.name, p.segments, p.first_seen_at, s.locator, s.role, s.perspective, l.origin, l.checked_at,
            sn.content_hash,
            (select jsonb_object_agg(o.feature_key, o.evidence) from observation o
              where o.snapshot_id = l.snapshot_id and o.extractor = $2) as features
     from latest l
     join source s on s.id = l.source_id
     join provider p on p.id = s.provider_id
     join snapshot sn on sn.id = l.snapshot_id
     where p.status = 'watched' and s.enabled
       and l.checked_at > $1::timestamptz - make_interval(days => $3)
       and exists (select 1 from extraction e where e.snapshot_id = l.snapshot_id and e.extractor = $2)
     order by p.domain, s.locator, s.perspective`,
    [asOf, extractor, windowDays],
  );
  return rows.map((r) => ({
    domain: r.domain,
    name: r.name,
    segments: r.segments,
    knownSince: r.first_seen_at,
    locator: r.locator,
    role: r.role,
    perspective: r.perspective,
    origin: r.origin,
    checkedAt: r.checked_at,
    contentHash: r.content_hash,
    features: r.features ?? {},
  }));
}

const inSegment = (segments: string[], segment: string) => segment === ALL_SEGMENTS || segments.includes(segment);

/**
 * Verdichtet Quellenzustände zum Zustand je Anbieter für ein Merkmal:
 * vorhanden, wenn irgendeine Quelle es zeigt; nicht vorhanden, wenn mindestens eine Quelle,
 * auf der es prüfbar ist, erfolgreich geprüft wurde und keine es zeigt; sonst nicht prüfbar
 * (der Anbieter zählt dann weder im Zähler noch im Nenner). Mehrere Quellen oder Anzeigen
 * desselben Anbieters ergeben einen Anbieter.
 */
export function featurePoint(states: SourceState[], feature: Feature, segment: string, asOf: Date, windowDays: number): FeaturePoint {
  const byProvider = new Map<string, ProviderFeatureState>();
  for (const s of states) {
    if (!inSegment(s.segments, segment)) continue;
    const evidence = s.features[feature.key];
    const present = evidence !== undefined;
    const checkable = feature.pruefbar_auf.includes(s.role);
    if (!present && !checkable) continue;
    let p = byProvider.get(s.domain);
    if (!p) byProvider.set(s.domain, (p = { domain: s.domain, name: s.name, state: 'absent', sources: [] }));
    if (present) p.state = 'present';
    p.sources.push({
      locator: s.locator,
      role: s.role,
      perspective: s.perspective,
      origin: s.origin,
      checkedAt: s.checkedAt.toISOString(),
      contentHash: s.contentHash,
      present,
      evidence: evidence ?? null,
    });
  }
  const providers = [...byProvider.values()].sort((a, b) => a.domain.localeCompare(b.domain));
  return { asOf: asOf.toISOString(), windowDays, providers };
}

export function seriesPoint(states: SourceState[], feature: Feature, segment: string, asOf: Date, windowDays: number): SeriesPoint {
  const point = featurePoint(states, feature, segment, asOf, windowDays);
  return {
    asOf: point.asOf,
    zaehler: point.providers.filter((p) => p.state === 'present').length,
    nenner: point.providers.length,
  };
}

async function latestBatch(q: Queryable, kind: string, asOf: Date, allowTestData: boolean) {
  return maybeOne<{ id: string; content_hash: string }>(
    q,
    `select id, content_hash from import_batch
     where kind = $1 and available_at <= $2 and (not is_test_data or $3)
     order by available_at desc, imported_at desc limit 1`,
    [kind, asOf, allowTestData],
  );
}

/** Alles, was zu einem Stichtag für sämtliche Bewertungen gebraucht wird (einmal geladen). */
export interface EvaluationContext {
  asOf: Date;
  windowDays: number;
  current: SourceState[];
  previous: SourceState[];
  history: { asOf: Date; states: SourceState[] }[];
  historyWindowDays: number;
  seriesUsesCurrentProviderList: boolean;
  providers: { domain: string; segments: string[] }[];
  attempts: { locator: string; status: string; at: Date; segments: string[] }[];
  catalog: EvaluationInputs['catalog'];
  deals: EvaluationInputs['deals'];
  finance: EvaluationInputs['finance'];
  leadTimes: EvaluationInputs['leadTimes'];
  analogReports: EvaluationInputs['analogReports'];
}

export interface ContextOptions {
  /** Fiktive Testdaten sind auf Tests beschränkt; produktiv bleibt dies false. */
  allowTestData?: boolean;
}

export async function buildContext(q: Queryable, ruleset: LoadedRuleset, asOf: Date, opts: ContextOptions = {}): Promise<EvaluationContext> {
  const p = ruleset.rules.parameter;
  const windowDays = p.zeitfenster_tage.wert;
  const historyWindowDays = p.historie_fenster_tage.wert;
  const allowTest = opts.allowTestData ?? false;
  const iso = asOf.toISOString();

  const current = await marketStateAsOf(q, ruleset.extractor, asOf, windowDays);
  const previous = await marketStateAsOf(q, ruleset.extractor, new Date(addDays(iso, -windowDays)), windowDays);

  const history: EvaluationContext['history'] = [];
  const steps = Math.floor((p.historie_jahre.wert * 365) / p.historie_schritt_tage.wert);
  let usesCurrentList = false;
  for (let k = steps; k >= 1; k -= 1) {
    const at = new Date(addDays(iso, -k * p.historie_schritt_tage.wert));
    const states = await marketStateAsOf(q, ruleset.extractor, at, historyWindowDays);
    if (states.length === 0) continue;
    if (states.some((s) => s.knownSince > at)) usesCurrentList = true;
    history.push({ asOf: at, states });
  }

  const providers = await many<{ domain: string; segments: string[] }>(
    q,
    `select domain, segments from provider where status = 'watched' order by domain`,
  );
  const attempts = await many<{ locator: string; status: string; at: Date; segments: string[] }>(
    q,
    `select distinct on (f.source_id) s.locator, f.status, f.started_at as at, p.segments
     from fetch_run f join source s on s.id = f.source_id join provider p on p.id = s.provider_id
     where f.origin = 'live' and f.status <> 'running' and p.status = 'watched' and s.enabled
       and f.started_at <= $1 and f.started_at > $1::timestamptz - make_interval(days => $2)
     order by f.source_id, f.started_at desc, f.id desc`,
    [asOf, windowDays],
  );

  const catalogBatch = await latestBatch(q, 'catalog', asOf, allowTest);
  const catalog = catalogBatch
    ? {
        batchHash: catalogBatch.content_hash,
        offers: (
          await many<{ offer_key: string; area: Area; name: string; status: string; feature_keys: string[] }>(
            q,
            'select offer_key, area, name, status, feature_keys from catalog_offer where batch_id = $1 order by area, offer_key',
            [catalogBatch.id],
          )
        ).map((o) => ({ offerKey: o.offer_key, area: o.area, name: o.name, status: o.status, featureKeys: [...o.feature_keys].sort() })),
      }
    : null;

  const dealsBatch = await latestBatch(q, 'crm_deals', asOf, allowTest);
  const deals = dealsBatch
    ? {
        batchHash: dealsBatch.content_hash,
        rows: (
          await many<{ area: Area; feature_keys: string[]; outcome: 'won' | 'lost' | 'open'; decided_at: string | null }>(
            q,
            'select area, feature_keys, outcome, decided_at from crm_deal where batch_id = $1 order by external_id',
            [dealsBatch.id],
          )
        ).map((d) => ({ area: d.area, featureKeys: [...d.feature_keys].sort(), outcome: d.outcome, decidedAt: d.decided_at })),
      }
    : null;

  const financeBatch = await latestBatch(q, 'finance_projects', asOf, allowTest);
  const finance = financeBatch
    ? {
        batchHash: financeBatch.content_hash,
        rows: (
          await many<{
            area: Area;
            feature_keys: string[];
            is_pilot: boolean;
            decided_at: string | null;
            first_invoice_at: string | null;
            finished_at: string | null;
            revenue: number | null;
            direct_costs: number | null;
            effort_days: number | null;
            currency: string | null;
          }>(
            q,
            `select area, feature_keys, is_pilot, decided_at, first_invoice_at, finished_at, revenue, direct_costs, effort_days, currency
             from finance_project where batch_id = $1 order by external_id`,
            [financeBatch.id],
          )
        ).map((r) => ({
          area: r.area,
          featureKeys: [...r.feature_keys].sort(),
          isPilot: r.is_pilot,
          decidedAt: r.decided_at,
          firstInvoiceAt: r.first_invoice_at,
          finishedAt: r.finished_at,
          revenue: r.revenue,
          directCosts: r.direct_costs,
          effortDays: r.effort_days,
          currency: r.currency,
        })),
      }
    : null;

  const leadBatch = await latestBatch(q, 'lead_times', asOf, allowTest);
  const leadTimes = leadBatch
    ? {
        batchHash: leadBatch.content_hash,
        rows: (
          await many<{
            area: Area;
            feature_key: string;
            pilot_days: number | null;
            sellable_days: number | null;
            effort_days: number | null;
            basis: 'measured' | 'estimated' | 'assumption';
          }>(
            q,
            'select area, feature_key, pilot_days, sellable_days, effort_days, basis from lead_time_estimate where batch_id = $1 order by area, feature_key',
            [leadBatch.id],
          )
        ).map((r) => ({
          area: r.area,
          featureKey: r.feature_key,
          pilotDays: r.pilot_days,
          sellableDays: r.sellable_days,
          effortDays: r.effort_days,
          basis: r.basis,
        })),
      }
    : null;

  // Berichtsreihen: nur Punkte und Veröffentlichungen, die zum Stichtag bereits vorlagen.
  const analogBatch = await latestBatch(q, 'analog_series', asOf, allowTest);
  const analogReports: EvaluationInputs['analogReports'] = [];
  if (analogBatch) {
    const rows = await many<{
      case_key: string;
      title: string;
      industry: string;
      own_industry: boolean;
      source_title: string;
      published_at: string;
      point_at: string;
      value: number;
    }>(
      q,
      `select case_key, title, industry, own_industry, source_title, published_at, point_at, value
       from analog_series where batch_id = $1 and published_at <= $2::date and point_at <= $2::date and unit = 'anteil'
       order by case_key, point_at`,
      [analogBatch.id, asOf],
    );
    for (const r of rows) {
      let c = analogReports.find((x) => x.caseKey === r.case_key);
      if (!c) {
        c = { caseKey: r.case_key, title: r.title, industry: r.industry, ownIndustry: r.own_industry, sourceTitle: r.source_title, publishedAt: r.published_at, points: [] };
        analogReports.push(c);
      }
      c.points.push({ at: r.point_at, value: r.value });
    }
  }

  return {
    asOf,
    windowDays,
    current,
    previous,
    history,
    historyWindowDays,
    seriesUsesCurrentProviderList: usesCurrentList,
    providers,
    attempts,
    catalog,
    deals,
    finance,
    leadTimes,
    analogReports,
  };
}

/** Segmente, für die bewertet wird: jedes Segment beobachteter Anbieter und die Gesamtsicht. */
export function segmentsOf(ctx: EvaluationContext): string[] {
  const set = new Set<string>();
  for (const p of ctx.providers) for (const s of p.segments) set.add(s);
  return [...[...set].sort(), ALL_SEGMENTS];
}

/** Stellt die Eingaben einer Bewertung zusammen (reine Ableitung aus dem Kontext). */
export function inputsFor(
  ctx: EvaluationContext,
  ruleset: LoadedRuleset,
  subject: { featureKey: string; segment: string; area: Area | null },
): EvaluationInputs {
  const rules = ruleset.rules;
  const feature = rules.taxonomie.merkmale.find((f) => f.key === subject.featureKey);
  if (!feature) throw new Error(`Unbekanntes Merkmal: ${subject.featureKey}`);
  const { segment } = subject;
  const prevAsOf = new Date(addDays(ctx.asOf.toISOString(), -ctx.windowDays));
  const series = (f: Feature) => ctx.history.map((h) => seriesPoint(h.states, f, segment, h.asOf, ctx.historyWindowDays));

  const only = (keys: string[]) => (keys.includes(feature.key) ? [feature.key] : []);
  const attempts = ctx.attempts.filter((a) => inSegment(a.segments, segment));
  const analogs = rules.vergleichsfaelle.merkmale
    .filter((key) => key !== feature.key)
    .map((key) => {
      const f = rules.taxonomie.merkmale.find((x) => x.key === key)!;
      return { featureKey: key, label: f.label, series: series(f) };
    });

  return {
    subject,
    asOf: ctx.asOf.toISOString(),
    knownProviders: ctx.providers.filter((p) => inSegment(p.segments, segment)).length,
    market: {
      current: featurePoint(ctx.current, feature, segment, ctx.asOf, ctx.windowDays),
      previous: featurePoint(ctx.previous, feature, segment, prevAsOf, ctx.windowDays),
      series: series(feature),
      seriesUsesCurrentProviderList: ctx.seriesUsesCurrentProviderList,
    },
    sourceHealth: {
      attempted: attempts.length,
      failed: attempts
        .filter((a) => a.status !== 'ok' && a.status !== 'unchanged')
        .map((a) => ({ locator: a.locator, status: a.status, at: a.at.toISOString() }))
        .sort((a, b) => a.locator.localeCompare(b.locator)),
    },
    analogs,
    analogReports: ctx.analogReports,
    catalog: ctx.catalog
      ? { batchHash: ctx.catalog.batchHash, offers: ctx.catalog.offers.filter((o) => o.featureKeys.includes(feature.key)).map((o) => ({ ...o, featureKeys: [feature.key] })) }
      : null,
    // Interne Daten werden auf den Bereich und das Merkmal der Bewertung reduziert.
    deals: ctx.deals
      ? { batchHash: ctx.deals.batchHash, rows: ctx.deals.rows.filter((d) => d.area === subject.area).map((d) => ({ ...d, featureKeys: only(d.featureKeys) })) }
      : null,
    finance: ctx.finance
      ? { batchHash: ctx.finance.batchHash, rows: ctx.finance.rows.filter((r) => r.area === subject.area).map((r) => ({ ...r, featureKeys: only(r.featureKeys) })) }
      : null,
    leadTimes: ctx.leadTimes
      ? { batchHash: ctx.leadTimes.batchHash, rows: ctx.leadTimes.rows.filter((r) => r.area === subject.area && r.featureKey === feature.key) }
      : null,
  };
}
