import { type Db, many, maybeOne, one } from '../db.js';
import { canonicalJson, digest } from '../util/canonical.js';
import { type Log } from '../util/log.js';
import { extractPending } from './collect.js';
import { type Area, type EvaluationInputs, type EvaluationResult, evaluate, materialInputs } from './evaluate.js';
import { type DataGap } from './requirements.js';
import { type LoadedRuleset, loadRulesetVersion, registerRuleset } from './rules.js';
import { type ContextOptions, buildContext, inputsFor, segmentsOf } from './state.js';

export const AREAS: Area[] = ['systems', 'workforce', 'growth'];

export interface EvaluateAllOptions extends ContextOptions {
  asOf?: Date;
  /** Auslöser der Neubewertung, z. B. neue_beobachtung, katalog, geschaeftsdaten, regelversion, geplant, manuell. */
  trigger: string;
  /** Rücktest zu einem früheren Stichtag: speichert Bewertungen, erzeugt aber keine Empfehlungen. */
  backtest?: boolean;
  features?: string[];
  segments?: string[];
  /**
   * Nach so vielen Tagen erhält eine Bewertung auch ohne geänderte Datenlage einen neuen Stand,
   * damit stichtagsbezogene Angaben (Termine, Zeiträume) nicht veralten. Vorschlag: 7.
   */
  refreshDays?: number;
}

export const DEFAULT_REFRESH_DAYS = 7;

export interface EvaluateAllResult {
  evaluated: number;
  created: number;
  unchanged: number;
  recommendations: number;
  openGaps: number;
}

interface LatestEvaluation {
  id: string;
  input_digest: string;
  ruleset_version: string;
  as_of: Date;
  entscheidung: EvaluationResult['entscheidung'];
}

/**
 * Bewertet alle Merkmale je Segment und Bereich zum Stichtag. Ein neuer Stand entsteht nur,
 * wenn sich die Datenlage (siehe materialInputs) oder die Regelversion geändert hat, wenn dieselbe Datenlage zum neuen
 * Stichtag zu einer anderen Entscheidung führt (z. B. weil Abschlüsse aus dem Zeitraum fallen)
 * oder wenn der letzte Stand älter als die Auffrischungsfrist ist. Er verweist auf seinen
 * Vorgänger; frühere Stände bleiben unverändert. Sonst wird der bestehende Stand bestätigt.
 */
export async function evaluateAll(deps: { db: Db; ruleset: LoadedRuleset; log: Log }, opts: EvaluateAllOptions): Promise<EvaluateAllResult> {
  const { db, ruleset } = deps;
  const asOf = opts.asOf ?? new Date();
  const backtest = opts.backtest ?? false;
  await registerRuleset(db, ruleset);
  await extractPending(db, ruleset);

  const ctx = await buildContext(db, ruleset, asOf, opts);
  const areas: (Area | null)[] = ctx.catalog ? AREAS : [null];
  const segments = (opts.segments ?? segmentsOf(ctx)).filter((s) => segmentsOf(ctx).includes(s));
  const features = ruleset.rules.taxonomie.merkmale.filter((f) => !opts.features || opts.features.includes(f.key));
  const full = !opts.features && !opts.segments;

  const out: EvaluateAllResult = { evaluated: 0, created: 0, unchanged: 0, recommendations: 0, openGaps: 0 };
  const refreshMs = (opts.refreshDays ?? DEFAULT_REFRESH_DAYS) * 86_400_000;
  const confirmed: string[] = [];
  const seenGaps = new Map<string, { gap: DataGap; subject: EvaluationInputs['subject'] }>();

  for (const segment of segments) {
    for (const feature of features) {
      for (const area of areas) {
        const subject = { featureKey: feature.key, segment, area };
        const inputs = inputsFor(ctx, ruleset, subject);
        const inputDigest = digest({ regelversion: ruleset.rules.version, inputs: materialInputs(inputs) });
        out.evaluated += 1;

        const latest = await maybeOne<LatestEvaluation>(
          db,
          `select id, input_digest, ruleset_version, as_of, result->'entscheidung' as entscheidung from evaluation
           where feature_key = $1 and segment = $2 and area is not distinct from $3 and is_backtest = $4
             and ($4 = false or as_of = $5)
           order by created_at desc, id desc limit 1`,
          [feature.key, segment, area, backtest, asOf],
        );
        const result = evaluate(inputs, ruleset.rules);
        for (const gap of result.datenluecken) if (!seenGaps.has(gap.key)) seenGaps.set(gap.key, { gap, subject });
        if (
          latest &&
          latest.input_digest === inputDigest &&
          canonicalJson(latest.entscheidung) === canonicalJson(result.entscheidung) &&
          (backtest || asOf.getTime() - latest.as_of.getTime() < refreshMs)
        ) {
          out.unchanged += 1;
          confirmed.push(latest.id);
          continue;
        }

        await db.tx(async (q) => {
          const evaluation = await one<{ id: string }>(
            q,
            `insert into evaluation (feature_key, segment, area, as_of, ruleset_version, input_digest, result_digest,
                                     inputs, result, trigger, is_backtest, supersedes_id, confirmed_at)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $4) returning id`,
            [
              feature.key,
              segment,
              area,
              asOf,
              ruleset.rules.version,
              inputDigest,
              digest(result),
              JSON.stringify(inputs),
              JSON.stringify(result),
              opts.trigger,
              backtest,
              latest?.id ?? null,
            ],
          );
          out.created += 1;
          if (backtest) return;
          // Ein Auftrag, der noch nicht abgeschlossen ist, bleibt mit der Empfehlung verbunden, wenn sie
          // einen neuen Stand bekommt. Sonst würde die Liste denselben Auftrag ein zweites Mal anbieten.
          const carried = await maybeOne<{ order_id: string }>(
            q,
            `select r.order_id from recommendation r join orders o on o.id = r.order_id
             where r.status = 'open' and r.feature_key = $1 and r.segment = $2 and r.area is not distinct from $3
               and o.status not in ('done', 'cancelled')
             order by r.created_at desc limit 1`,
            [feature.key, segment, area],
          );
          const rec = await one<{ id: string }>(
            q,
            `insert into recommendation (evaluation_id, feature_key, segment, area, decision, next_step, relevance, evidence_strength, preliminary, order_id)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning id`,
            [
              evaluation.id,
              feature.key,
              segment,
              area,
              result.entscheidung.ausgabe,
              result.entscheidung.naechsterSchritt,
              result.okun.relevanz,
              result.belegstaerke.klasse,
              result.entscheidung.vorlaeufig,
              carried?.order_id ?? null,
            ],
          );
          out.recommendations += 1;
          // Der bisher offene Stand bleibt erhalten und verweist auf seinen Nachfolger.
          await q.query(
            `update recommendation set status = 'superseded', superseded_by = $1
             where id <> $1 and status = 'open' and feature_key = $2 and segment = $3 and area is not distinct from $4`,
            [rec.id, feature.key, segment, area],
          );
        });
      }
    }
  }

  if (confirmed.length && !backtest) {
    await db.query('update evaluation set confirmed_at = greatest(confirmed_at, $1) where id = any($2::uuid[])', [asOf, confirmed]);
  }
  if (!backtest) {
    // Mit vorhandenem Katalog lösen bereichsbezogene Empfehlungen die bereichsübergreifenden ab.
    if (ctx.catalog) {
      await db.query(`update recommendation set status = 'superseded' where status = 'open' and area is null`);
    }
    out.openGaps = await syncGaps(db, seenGaps, full);
  }
  deps.log.info({ ...out, asOf: asOf.toISOString(), regelversion: ruleset.rules.version, trigger: opts.trigger, backtest }, 'Bewertung abgeschlossen');
  return out;
}

/** Hält den Bestand der Datenlücken aktuell: neue anlegen, bestehende bestätigen, entfallene schließen. */
async function syncGaps(db: Db, seen: Map<string, { gap: DataGap; subject: EvaluationInputs['subject'] }>, full: boolean): Promise<number> {
  for (const { gap, subject } of seen.values()) {
    await db.query(
      `insert into data_gap (gap_key, evaluation_kind, feature_key, segment, area, missing, enables, candidates, alternative, cost_note, next_step)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       on conflict (gap_key) do update set
         missing = excluded.missing, enables = excluded.enables, candidates = excluded.candidates,
         alternative = excluded.alternative, cost_note = excluded.cost_note, next_step = excluded.next_step,
         last_detected_at = now(),
         status = case when data_gap.status = 'resolved' then 'open' else data_gap.status end,
         resolved_at = null`,
      [
        gap.key,
        gap.bewertung,
        gap.key.startsWith('vorlauf:') ? subject.featureKey : null,
        gap.key.startsWith('stichprobe:') || gap.key.startsWith('abdeckung:') ? subject.segment : null,
        gap.key.startsWith('crm:') || gap.key.startsWith('finanzen:') || gap.key.startsWith('vorlauf:') ? subject.area : null,
        gap.fehlt,
        gap.ermoeglicht,
        JSON.stringify(gap.kandidaten),
        gap.alternative,
        gap.kosten,
        gap.naechsterSchritt,
      ],
    );
  }
  if (full) {
    await db.query(
      `update data_gap set status = 'resolved', resolved_at = now()
       where status <> 'resolved' and not (gap_key = any($1::text[]))`,
      [[...seen.keys()]],
    );
  }
  const row = await one<{ n: number }>(db, `select count(*) as n from data_gap where status <> 'resolved'`);
  return row.n;
}

export interface VerifyResult {
  id: string;
  ok: boolean;
  storedDigest: string;
  recomputedDigest: string;
  rulesetVersion: string;
}

/**
 * Reproduzierbarkeitsnachweis: rechnet eine gespeicherte Bewertung mit ihren gespeicherten
 * Eingaben und ihrer Regelversion erneut und vergleicht den Fingerabdruck des Ergebnisses.
 */
export async function verifyEvaluation(db: Db, id: string): Promise<VerifyResult> {
  const row = await one<{ id: string; inputs: EvaluationInputs; result_digest: string; ruleset_version: string }>(
    db,
    'select id, inputs, result_digest, ruleset_version from evaluation where id = $1',
    [id],
  );
  const ruleset = await loadRulesetVersion(db, row.ruleset_version);
  const recomputed = digest(evaluate(row.inputs, ruleset.rules));
  return { id: row.id, ok: recomputed === row.result_digest, storedDigest: row.result_digest, recomputedDigest: recomputed, rulesetVersion: row.ruleset_version };
}

export async function verifyAll(db: Db, limit = 5000): Promise<{ checked: number; failed: VerifyResult[] }> {
  const ids = await many<{ id: string }>(db, 'select id from evaluation order by created_at desc limit $1', [limit]);
  const failed: VerifyResult[] = [];
  for (const { id } of ids) {
    const r = await verifyEvaluation(db, id);
    if (!r.ok) failed.push(r);
  }
  return { checked: ids.length, failed };
}

export interface EvaluationRow {
  id: string;
  feature_key: string;
  segment: string;
  area: Area | null;
  as_of: Date;
  ruleset_version: string;
  input_digest: string;
  result_digest: string;
  inputs: EvaluationInputs;
  result: EvaluationResult;
  trigger: string;
  is_backtest: boolean;
  supersedes_id: string | null;
  created_at: Date;
}

export async function getEvaluation(db: Db, id: string): Promise<EvaluationRow | undefined> {
  return maybeOne<EvaluationRow>(db, 'select * from evaluation where id = $1', [id]);
}
