import { gzipSync } from 'node:zlib';
import { type Db, type Queryable, many, maybeOne, one } from '../db.js';
import { type Log } from '../util/log.js';
import { extractFeatures, priceSignature } from './extract.js';
import { type FetchOutcome, type PageFetcher } from './fetcher.js';
import { type LoadedRuleset, type SourceRole } from './rules.js';
import { htmlToText } from './text.js';

export interface RadarDeps {
  db: Db;
  log: Log;
  fetcher: PageFetcher;
  ruleset: LoadedRuleset;
  /** Rohdaten der Seite zusätzlich zum Text speichern (Standard: nein). */
  storeRaw?: boolean;
  /** Unterhalb dieser Textlänge gilt eine Seite als nicht auswertbar. */
  minTextLength?: number;
  now?: () => Date;
}

interface SourceRow {
  id: string;
  kind: string;
  role: SourceRole;
  provider_id: string | null;
  locator: string;
  render_mode: 'static' | 'browser' | 'auto';
}

export interface CollectResult {
  status: string;
  snapshotId: string | null;
  /** true, wenn eine neue Inhaltsversion vorliegt. */
  changed: boolean;
  message: string | null;
}

const MIN_TEXT = 300;

/**
 * Ruft eine Quelle ab und hält das Ergebnis fest. Jeder Versuch erzeugt einen Abrufeintrag;
 * ein Fehlschlag ändert den bekannten Zustand der Quelle nicht.
 */
export async function collectSource(deps: RadarDeps, sourceId: string): Promise<CollectResult> {
  const { db, fetcher } = deps;
  const now = deps.now ?? (() => new Date());
  const src = await one<SourceRow>(db, 'select id, kind, role, provider_id, locator, render_mode from source where id = $1', [sourceId]);
  if (src.kind !== 'web_page') throw new Error(`Quelle ${src.locator}: Art ${src.kind} wird nicht automatisch abgerufen.`);

  const last = await maybeOne<{ snapshot_id: string; meta: { etag?: string | null; lastModified?: string | null } }>(
    db,
    `select f.snapshot_id, s.meta from fetch_run f join snapshot s on s.id = f.snapshot_id
     where f.source_id = $1 and f.origin = 'live' and f.status in ('ok', 'unchanged')
     order by f.checked_at desc, f.id desc limit 1`,
    [sourceId],
  );
  const run = await one<{ id: number }>(
    db,
    `insert into fetch_run (source_id, origin, status, started_at) values ($1, 'live', 'running', $2) returning id`,
    [sourceId, now()],
  );

  const fail = async (status: string, httpStatus: number | undefined, message: string): Promise<CollectResult> => {
    await db.query('update fetch_run set status = $2, http_status = $3, error_message = $4, finished_at = $5 where id = $1', [
      run.id,
      status,
      httpStatus ?? null,
      message.slice(0, 500),
      now(),
    ]);
    return { status, snapshotId: null, changed: false, message };
  };

  let outcome: FetchOutcome;
  try {
    outcome = await fetcher.fetch(src.locator, last?.meta ?? {}, src.render_mode === 'browser' ? 'browser' : 'static');
  } catch (err) {
    return fail('error', undefined, err instanceof Error ? err.message : String(err));
  }

  if (outcome.status === 'not_modified') {
    if (!last) return fail('error', 304, 'Antwort 304 ohne vorherigen Schnappschuss.');
    const at = now();
    await db.query(
      `update fetch_run set status = 'unchanged', http_status = 304, snapshot_id = $2, checked_at = $3, available_at = $3, finished_at = $3 where id = $1`,
      [run.id, last.snapshot_id, at],
    );
    return { status: 'unchanged', snapshotId: last.snapshot_id, changed: false, message: null };
  }
  if (outcome.status !== 'ok') return fail(outcome.status, outcome.httpStatus, outcome.message);

  let page = htmlToText(outcome.html);
  const minText = deps.minTextLength ?? MIN_TEXT;
  if (page.text.length < minText && src.render_mode === 'auto' && !outcome.rendered) {
    // Kaum sichtbarer Text: Inhalt entsteht vermutlich erst per Skript.
    const rendered = await fetcher.renderInBrowser(new URL(outcome.finalUrl));
    if (rendered.status === 'ok') {
      outcome = rendered;
      page = htmlToText(rendered.html);
    }
  }
  if (page.text.length < minText) {
    return fail('unsupported_content', outcome.httpStatus, `Kaum sichtbarer Text (${page.text.length} Zeichen); Seite nicht auswertbar.`);
  }

  const at = now();
  const result = await db.tx(async (q) => {
    const snapshot = await one<{ id: string }>(
      q,
      `insert into snapshot (source_id, content_hash, first_seen_at, final_url, http_status, title, text_content, raw_gz, meta)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       on conflict (source_id, content_hash) do update set meta = excluded.meta
       returning id`,
      [
        sourceId,
        page.contentHash,
        at,
        outcome.finalUrl,
        outcome.httpStatus,
        page.title,
        page.text,
        deps.storeRaw ? gzipSync(Buffer.from(outcome.html, 'utf8')) : null,
        JSON.stringify({ etag: outcome.etag, lastModified: outcome.lastModified, description: page.description, rendered: outcome.rendered }),
      ],
    );
    const changed = snapshot.id !== last?.snapshot_id;
    await q.query(
      `update fetch_run set status = $2, http_status = $3, snapshot_id = $4, checked_at = $5, available_at = $5, finished_at = $5 where id = $1`,
      [run.id, changed ? 'ok' : 'unchanged', outcome.httpStatus, snapshot.id, at],
    );
    await ensureExtraction(q, snapshot.id, page.text, deps.ruleset);
    return { snapshotId: snapshot.id, changed };
  });

  if (result.changed && src.provider_id) await recomputeSignals(db, src.provider_id, deps.ruleset);
  return { status: result.changed ? 'ok' : 'unchanged', snapshotId: result.snapshotId, changed: result.changed, message: null };
}

/** Wendet den regelbasierten Extraktor einmal je Schnappschuss und Taxonomieversion an. */
export async function ensureExtraction(q: Queryable, snapshotId: string, text: string, ruleset: LoadedRuleset): Promise<boolean> {
  const inserted = await maybeOne<{ snapshot_id: string }>(
    q,
    `insert into extraction (snapshot_id, extractor, feature_count) values ($1, $2, 0)
     on conflict (snapshot_id, extractor) do nothing returning snapshot_id`,
    [snapshotId, ruleset.extractor],
  );
  if (!inserted) return false;
  const features = extractFeatures(text, ruleset);
  for (const f of features) {
    await q.query(
      `insert into observation (snapshot_id, extractor, feature_key, value, evidence) values ($1, $2, $3, $4, $5)
       on conflict (snapshot_id, extractor, feature_key) do nothing`,
      [snapshotId, ruleset.extractor, f.featureKey, f.value ? JSON.stringify(f.value) : null, f.evidence],
    );
  }
  await q.query('update extraction set feature_count = $3 where snapshot_id = $1 and extractor = $2', [
    snapshotId,
    ruleset.extractor,
    features.length,
  ]);
  return true;
}

/** Holt die Extraktion für alle Schnappschüsse nach, die die aktuelle Taxonomieversion noch nicht kennen. */
export async function extractPending(db: Db, ruleset: LoadedRuleset, providerId?: string): Promise<number> {
  const rows = await many<{ id: string; text_content: string }>(
    db,
    `select sn.id, sn.text_content from snapshot sn join source s on s.id = sn.source_id
     where not exists (select 1 from extraction e where e.snapshot_id = sn.id and e.extractor = $1)
       and ($2::uuid is null or s.provider_id = $2)`,
    [ruleset.extractor, providerId ?? null],
  );
  for (const row of rows) {
    await db.tx((q) => ensureExtraction(q, row.id, row.text_content, ruleset));
  }
  return rows.length;
}

interface DerivedSignal {
  kind: 'feature_added' | 'feature_removed' | 'price_changed';
  featureKey: string;
  effectiveAt: Date;
  availableAt: Date;
  fromSnapshotId: string;
  toSnapshotId: string;
  detail: Record<string, unknown>;
}

/**
 * Leitet die Signale eines Anbieters vollständig aus seinen erfolgreichen Prüfungen ab
 * (zeitlich geordnet) und gleicht sie mit dem Bestand ab. Signale sind abgeleitete Daten:
 * dieselben Prüfungen ergeben stets dieselben Signale.
 *
 * - Hinzugekommen: Merkmal erscheint auf einer Quelle und war bei keiner anderen Quelle des Anbieters vorhanden.
 * - Entfernt: nur mit eigenem Beleg – eine erfolgreiche Prüfung einer Quelle, auf der das Merkmal
 *   prüfbar ist und nicht mehr vorkommt, und keine andere Quelle des Anbieters zeigt es noch.
 *   Fehlgeschlagene Abrufe erzeugen nie ein Signal.
 * - Die erste Prüfung einer Quelle erzeugt keine Signale (Ausgangszustand).
 */
export async function recomputeSignals(db: Db, providerId: string, ruleset: LoadedRuleset): Promise<number> {
  await extractPending(db, ruleset, providerId);
  const checks = await many<{
    source_id: string;
    snapshot_id: string;
    checked_at: Date;
    available_at: Date;
    role: SourceRole;
  }>(
    db,
    `select f.source_id, f.snapshot_id, f.checked_at, f.available_at, s.role
     from fetch_run f join source s on s.id = f.source_id
     where s.provider_id = $1 and f.status in ('ok', 'unchanged')
     order by f.checked_at, f.id`,
    [providerId],
  );
  const observations = await many<{ snapshot_id: string; feature_key: string; value: { preise: never[] } | null }>(
    db,
    `select o.snapshot_id, o.feature_key, o.value
     from observation o join snapshot sn on sn.id = o.snapshot_id join source s on s.id = sn.source_id
     where s.provider_id = $1 and o.extractor = $2`,
    [providerId, ruleset.extractor],
  );
  const bySnapshot = new Map<string, Map<string, string>>();
  for (const o of observations) {
    let m = bySnapshot.get(o.snapshot_id);
    if (!m) bySnapshot.set(o.snapshot_id, (m = new Map()));
    m.set(o.feature_key, priceSignature(o.value));
  }
  const featureDefs = new Map(ruleset.rules.taxonomie.merkmale.map((f) => [f.key, f]));
  const empty = new Map<string, string>();

  const state = new Map<string, { snapshotId: string; features: Map<string, string> }>();
  const derived: DerivedSignal[] = [];
  for (const c of checks) {
    const features = bySnapshot.get(c.snapshot_id) ?? empty;
    const prev = state.get(c.source_id);
    if (prev && prev.snapshotId !== c.snapshot_id) {
      const elsewhere = (key: string) => [...state.entries()].some(([sid, s]) => sid !== c.source_id && s.features.has(key));
      const base = { effectiveAt: c.checked_at, availableAt: c.available_at, fromSnapshotId: prev.snapshotId, toSnapshotId: c.snapshot_id };
      for (const [key, sig] of features) {
        const before = prev.features.get(key);
        if (before === undefined) {
          if (!elsewhere(key)) derived.push({ kind: 'feature_added', featureKey: key, ...base, detail: {} });
        } else if (featureDefs.get(key)?.wert === 'preise' && before !== sig) {
          derived.push({ kind: 'price_changed', featureKey: key, ...base, detail: { vorher: before, nachher: sig } });
        }
      }
      for (const key of prev.features.keys()) {
        if (features.has(key)) continue;
        const checkable = featureDefs.get(key)?.pruefbar_auf.includes(c.role) ?? false;
        if (checkable && !elsewhere(key)) derived.push({ kind: 'feature_removed', featureKey: key, ...base, detail: {} });
      }
    }
    state.set(c.source_id, { snapshotId: c.snapshot_id, features });
  }

  return db.tx(async (q) => {
    const keep: string[] = [];
    let created = 0;
    for (const s of derived) {
      const row = await one<{ id: string; inserted: boolean }>(
        q,
        `with ins as (
           insert into signal (kind, provider_id, feature_key, extractor, effective_at, available_at, from_snapshot_id, to_snapshot_id, detail)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           on conflict do nothing returning id)
         select id, true as inserted from ins
         union all
         select id, false from signal
         where kind = $1 and provider_id = $2 and feature_key = $3 and extractor = $4 and effective_at = $5 and to_snapshot_id = $8
         limit 1`,
        [s.kind, providerId, s.featureKey, ruleset.extractor, s.effectiveAt, s.availableAt, s.fromSnapshotId, s.toSnapshotId, JSON.stringify(s.detail)],
      );
      keep.push(row.id);
      if (row.inserted) created += 1;
    }
    await q.query(
      `delete from signal where provider_id = $1 and extractor = $2 and kind <> 'provider_new' and not (id = any($3::uuid[]))`,
      [providerId, ruleset.extractor, keep],
    );
    return created;
  });
}

/** Quellen, deren nächster Abruf fällig ist. */
export async function dueSources(db: Db, limit = 50): Promise<string[]> {
  const rows = await many<{ id: string }>(
    db,
    `select s.id from source s
     left join lateral (
       select max(f.started_at) as last_attempt from fetch_run f where f.source_id = s.id and f.origin = 'live') l on true
     where s.enabled and s.kind = 'web_page' and s.fetch_interval_minutes is not null
       and (l.last_attempt is null or l.last_attempt < now() - make_interval(mins => s.fetch_interval_minutes))
     order by l.last_attempt nulls first
     limit $1`,
    [limit],
  );
  return rows.map((r) => r.id);
}
