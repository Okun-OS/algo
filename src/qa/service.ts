import { createHash, randomBytes } from 'node:crypto';
import { type Config } from '../config.js';
import { type Db, many, maybeOne, one } from '../db.js';
import { type Worker, enqueue } from '../jobs.js';
import { ENV_LABEL, type Order, addEvent, createOrder, getOrder, releaseOrder } from '../lead/orders.js';
import { type Product, getProduct } from '../lead/products.js';
import { type QaGateway, type QaRecheck } from '../lead/types.js';
import { type Vault } from '../lead/vault.js';
import { type Log, errorMessage } from '../util/log.js';
import { SecretValue, globalRedactor } from '../util/redact.js';
import { type Catalog, QA_DIR, type QaEnv, type Scope, listTargets, loadCatalog, selectCases } from './catalog.js';
import { type Account, type CaseResult, type Failure, PAGE_KINDS, runCases } from './runner.js';
import { imageHash } from './visual.js';

/* Die Prüfinstanz (§11): führt Läufe aus, hält Ergebnisse und Belege fest, ordnet bestätigte Fehler einem
 * Befund zu und übergibt ihn als Entwicklungsauftrag an den Leitagenten (und damit an Claude Code).
 * Wiederholte Funde gehen an denselben offenen Auftrag. Sie läuft als eigener Dienst („okun qa dienst“)
 * oder zusammen mit den Hintergrundaufgaben („--mit-pruefung“). */

export interface QaDeps {
  cfg: Config;
  db: Db;
  log: Log;
  vault: Vault;
  /** Verzeichnis der Prüfkataloge (Standard: qa/ im Projekt). */
  catalogDir?: string;
  /** Testkonto für Ziel, Umgebung und Rolle; Standard: geschützte Ablage bzw. lokal die Umgebung des Prozesses. */
  accounts?: (target: string, env: QaEnv, role: string) => Promise<Account | null>;
  fetchImpl?: typeof fetch;
  stepTimeoutMs?: number;
}

export type Trigger = 'release' | 'schedule' | 'manual' | 'recheck';
export type RunStatus = 'queued' | 'running' | 'passed' | 'failed' | 'error';

export interface RunSummary {
  faelle?: number;
  bestanden?: number;
  fehlgeschlagen?: number;
  fehler?: number;
  uebersprungen?: number;
  instabil?: number;
  referenzen_offen?: number;
  /** Erläuterung zum Umfang, z. B. warum statt des betroffenen Falls der Rauchtest lief. */
  hinweis?: string;
  befunde?: { id: string; fall: string; titel: string; auftrag: number | null; neu: boolean }[];
}

export interface RunRow {
  id: string;
  target: string;
  env: QaEnv;
  base_url: string;
  version: string | null;
  trigger: Trigger;
  status: RunStatus;
  scope: Scope;
  cases: string[] | null;
  order_id: string | null;
  requested_by: string;
  requested_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  error: string | null;
  summary: RunSummary;
}

export interface ResultRow {
  id: string;
  run_id: string;
  case_id: string;
  title: string;
  function_keys: string[];
  viewport: string;
  browser: string;
  status: CaseResult['status'];
  attempts: number;
  unstable: boolean;
  duration_ms: number | null;
  message: string | null;
  detail: { fehler?: Failure[]; schritte?: string[]; seite?: string | null; protokoll?: string[]; aufnahmen?: { name: string; stand: string; abweichung: number | null }[] };
  artifacts: { id: string; kind: 'screenshot' | 'diff' | 'log'; name: string }[];
}

export interface FindingRow {
  id: string;
  fingerprint: string;
  target: string;
  case_id: string;
  function_key: string;
  title: string;
  status: 'open' | 'fixed' | 'ignored';
  occurrences: number;
  first_seen_at: Date;
  last_seen_at: Date;
  version_first: string | null;
  version_last: string | null;
  last_result_id: string | null;
  order_id: string | null;
  env: QaEnv | null;
  signature: string;
  detail: { bericht?: string; ansichten?: string[]; seite?: string | null; lauf?: string; gemeldet?: string; behoben_mit_lauf?: string };
  fixed_at: Date | null;
}

export interface ReferenceRow {
  id: string;
  target: string;
  env: QaEnv;
  case_id: string;
  shot: string;
  viewport: string;
  browser: string;
  image_hash: string;
  status: 'proposed' | 'approved' | 'retired';
  approved_by: string | null;
  approved_at: Date | null;
  created_at: Date;
  width: number;
  height: number;
  ratio: number | null;
  run_id: string | null;
  has_diff: boolean;
}

const ACTOR = 'pruefinstanz';
const ACCOUNT_NAME = /^PRUEFKONTO_[A-Z0-9_]+_(EMAIL|KENNWORT)$/;
const KEEP_RUNS_DAYS = 30;
const MAX_HANDOVERS_PER_RUN = 12;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const envLabel = (env: QaEnv): string => (env === 'local' ? 'lokal' : ENV_LABEL[env]);

/** Namen, unter denen die Testkonten der Prüfinstanz je Produkt und Umgebung in der geschützten Ablage liegen. */
export const accountSecretNames = (role: string): { email: string; password: string } => {
  const r = role.toUpperCase().replace(/[^A-Z0-9]/g, '_');
  return { email: `PRUEFKONTO_${r}_EMAIL`, password: `PRUEFKONTO_${r}_KENNWORT` };
};
export const isAccountSecret = (name: string): boolean => ACCOUNT_NAME.test(name);

/** Rollen, für die der Prüfkatalog Testkonten braucht. */
export function rolesOf(catalog: Catalog, env?: QaEnv): string[] {
  const roles = new Set<string>();
  for (const c of catalog.cases) {
    if (env && c.umgebungen && !c.umgebungen.includes(env)) continue;
    if (c.konto) roles.add(c.konto);
    for (const s of c.schritte) if ('anmelden' in s) roles.add(s.anmelden);
  }
  return [...roles].sort();
}

/** Verzeichnis der Prüfkataloge: ausdrücklich übergeben, aus der Konfiguration (OKUN_QA_DIR) oder qa/ im Projekt. */
export const dirOf = (deps: { catalogDir?: string; cfg?: Pick<Config, 'OKUN_QA_DIR'> }): string => deps.catalogDir ?? deps.cfg?.OKUN_QA_DIR ?? QA_DIR;

async function defaultAccount(deps: Pick<QaDeps, 'db' | 'vault'>, target: string, env: QaEnv, role: string): Promise<Account | null> {
  const names = accountSecretNames(role);
  if (env === 'local') {
    // Lokal stehen die Testkonten in der Umgebung des Prozesses (OKUN_QA_<ROLLE>_EMAIL / _KENNWORT).
    const email = process.env[names.email.replace('PRUEFKONTO_', 'OKUN_QA_')];
    const password = process.env[names.password.replace('PRUEFKONTO_', 'OKUN_QA_')];
    return email && password ? { email, password: new SecretValue(password) } : null;
  }
  const product = await getProduct(deps.db, target);
  if (!product) return null;
  const email = await deps.vault.get({ productId: product.id, env, name: names.email });
  const password = await deps.vault.get({ productId: product.id, env, name: names.password });
  return email && password ? { email: email.reveal(), password } : null;
}

/** Hinterlegt die Zugangsdaten eines Testkontos für Ziel, Umgebung und Rolle in der geschützten Ablage. */
export async function storeAccount(deps: Pick<QaDeps, 'db' | 'vault'>, target: string, env: Exclude<QaEnv, 'local'>, role: string, email: string, password: SecretValue): Promise<void> {
  if (!/^[a-z][a-z0-9_-]{1,30}$/.test(role)) throw new Error('Rolle: Kleinbuchstaben, Ziffern, Binde- oder Unterstrich.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Bitte eine gültige E-Mail-Adresse des Testkontos angeben.');
  if (password.reveal().length < 8) throw new Error('Das Kennwort des Testkontos fehlt oder ist zu kurz.');
  const product = await getProduct(deps.db, target);
  if (!product) throw new Error(`Für das Ziel ${target} ist kein Produkt registriert.`);
  if (!product.envs[env]) throw new Error(`Für ${product.name} ist die Umgebung ${ENV_LABEL[env]} nicht beschrieben.`);
  const names = accountSecretNames(role);
  await deps.vault.put({ productId: product.id, env, name: names.email }, new SecretValue(email), 'pruefinstanz');
  await deps.vault.put({ productId: product.id, env, name: names.password }, password, 'pruefinstanz');
}

/** Für welche Rollen in einer Umgebung ein Testkonto hinterlegt ist (ohne Werte). */
export async function accountState(deps: Pick<QaDeps, 'db' | 'vault'>, target: string, env: QaEnv, roles: string[]): Promise<{ role: string; present: boolean }[]> {
  const out: { role: string; present: boolean }[] = [];
  for (const role of roles) out.push({ role, present: (await defaultAccount(deps, target, env, role)) !== null });
  return out;
}

/** Adresse des Ziels in einer Umgebung: aus dem Produktregister, lokal die Adresse dieser Instanz. */
export async function resolveBaseUrl(deps: Pick<QaDeps, 'cfg' | 'db'>, target: string, env: QaEnv): Promise<string> {
  if (env === 'local') return deps.cfg.OKUN_BASE_URL ?? `http://127.0.0.1:${deps.cfg.PORT}`;
  const product = await getProduct(deps.db, target);
  if (!product) throw new Error(`Für das Ziel ${target} ist kein Produkt registriert; die Adresse der Umgebung ${ENV_LABEL[env]} ist unbekannt.`);
  const base = product.envs[env]?.base_url;
  if (!base) throw new Error(`Für ${product.name} ist in der Umgebung ${ENV_LABEL[env]} noch keine Adresse bekannt (sie entsteht mit dem ersten Einrichtungs- oder Entwicklungsauftrag).`);
  return base;
}

export interface RunRequest {
  target: string;
  env: QaEnv;
  scope: Scope;
  trigger: Trigger;
  cases?: string[] | null;
  baseUrl?: string;
  /** Erwartete Version, soweit beim Anfordern bekannt; maßgeblich ist die beim Lauf gelesene. */
  version?: string | null;
  orderId?: string | null;
  requestedBy?: string;
  hint?: string;
}

/** Legt einen Lauf an: wartend (die Prüfinstanz holt ihn ab) oder bereits laufend (dieser Prozess führt ihn aus). */
async function insertRun(deps: Pick<QaDeps, 'cfg' | 'db'>, r: RunRequest, status: 'queued' | 'running'): Promise<RunRow> {
  const baseUrl = r.baseUrl ?? (await resolveBaseUrl(deps, r.target, r.env));
  return one<RunRow>(
    deps.db,
    `insert into qa_run (target, env, base_url, trigger, status, scope, cases, order_id, requested_by, version, summary, started_at)
     values ($1, $2, $3, $4, $11::text, $5, $6, $7, $8, $9, $10, case when $11::text = 'running' then now() end) returning *`,
    [r.target, r.env, baseUrl, r.trigger, r.scope, r.cases ? JSON.stringify(r.cases) : null, r.orderId ?? null, r.requestedBy ?? ACTOR, r.version ?? null, JSON.stringify(r.hint ? { hinweis: r.hint } : {}), status],
  );
}

/** Fordert einen Lauf an; die Prüfinstanz führt ihn aus, sobald sie frei ist. */
export async function requestRun(deps: Pick<QaDeps, 'cfg' | 'db'>, r: RunRequest): Promise<string> {
  const row = await insertRun(deps, r, 'queued');
  await enqueue(deps.db, 'qa.run', { runId: row.id }, { dedupeKey: `qa:${row.id}`, maxAttempts: 2 });
  return row.id;
}

export const getRun = async (db: Db, id: string): Promise<RunRow | undefined> => (UUID.test(id) ? maybeOne<RunRow>(db, 'select * from qa_run where id = $1', [id]) : undefined);

export const listRuns = (db: Db, limit = 30, target?: string): Promise<RunRow[]> =>
  many<RunRow>(db, `select * from qa_run where ($2::text is null or target = $2) order by requested_at desc limit $1`, [limit, target ?? null]);

export async function runResults(db: Db, runId: string): Promise<ResultRow[]> {
  const rows = await many<Omit<ResultRow, 'artifacts'>>(db, `select * from qa_result where run_id = $1 order by created_at, case_id, viewport`, [runId]);
  const artifacts = await many<{ id: string; result_id: string; kind: 'screenshot' | 'diff' | 'log'; name: string }>(
    db,
    `select a.id, a.result_id, a.kind, a.name from qa_artifact a join qa_result r on r.id = a.result_id where r.run_id = $1 order by a.created_at`,
    [runId],
  );
  return rows.map((r) => ({ ...r, artifacts: artifacts.filter((a) => a.result_id === r.id) }));
}

export type FindingListRow = FindingRow & { order_no: number | null; order_status: Order['status'] | null };

export const listFindings = (db: Db, opts: { status?: FindingRow['status']; target?: string; limit?: number } = {}): Promise<FindingListRow[]> =>
  many<FindingListRow>(
    db,
    `select f.*, o.no as order_no, o.status as order_status from qa_finding f left join orders o on o.id = f.order_id
     where ($1::text is null or f.status = $1) and ($2::text is null or f.target = $2) order by f.last_seen_at desc limit $3`,
    [opts.status ?? null, opts.target ?? null, opts.limit ?? 100],
  );

/** Ein Befund wird bewusst nicht weiterverfolgt (z. B. bekannte Einschränkung) oder wieder geöffnet. */
export async function setFindingStatus(db: Db, id: string, status: 'ignored' | 'open'): Promise<void> {
  if (!UUID.test(id)) throw new Error('Befund nicht gefunden.');
  const r = await db.query(`update qa_finding set status = $2, fixed_at = null where id = $1 and status <> $2`, [id, status]);
  if (!r.rowCount) throw new Error('Der Befund ist nicht vorhanden oder hat diesen Stand bereits.');
}

const REFERENCE_COLUMNS = `id, target, env, case_id, shot, viewport, browser, image_hash, status, approved_by, approved_at, created_at, width, height, ratio, run_id, diff is not null as has_diff`;

export const listReferences = (db: Db, status: ReferenceRow['status'], target?: string): Promise<ReferenceRow[]> =>
  many<ReferenceRow>(db, `select ${REFERENCE_COLUMNS} from qa_reference where status = $1 and ($2::text is null or target = $2) order by target, env, case_id, shot, viewport, browser`, [status, target ?? null]);

/** Gibt eine vorgeschlagene Ansicht als Referenzansicht frei (sie ersetzt die bisherige) oder verwirft den Vorschlag. */
export async function decideReference(db: Db, id: string, approve: boolean, by: string): Promise<ReferenceRow> {
  if (!UUID.test(id)) throw new Error('Vorschlag nicht gefunden.');
  return db.tx(async (q) => {
    const ref = await maybeOne<ReferenceRow>(q, `select ${REFERENCE_COLUMNS} from qa_reference where id = $1 and status = 'proposed' for update`, [id]);
    if (!ref) throw new Error('Der Vorschlag ist nicht mehr vorhanden (bereits entschieden oder durch einen neueren ersetzt).');
    if (approve) {
      await q.query(`update qa_reference set status = 'retired' where target = $1 and case_id = $2 and shot = $3 and viewport = $4 and browser = $5 and env = $6 and status = 'approved'`, [ref.target, ref.case_id, ref.shot, ref.viewport, ref.browser, ref.env]);
      await q.query(`update qa_reference set status = 'approved', approved_by = $2, approved_at = now(), diff = null where id = $1`, [id, by]);
    } else {
      await q.query(`update qa_reference set status = 'retired', approved_by = $2, approved_at = now() where id = $1`, [id, by]);
    }
    return ref;
  });
}

async function readVersion(fetchImpl: typeof fetch, baseUrl: string, path: string | undefined): Promise<string | null> {
  if (!path) return null;
  try {
    const res = await fetchImpl(new URL(path, baseUrl), { signal: AbortSignal.timeout(10_000) });
    const body = (await res.json()) as { version?: unknown };
    return typeof body.version === 'string' ? body.version.slice(0, 80) : null;
  } catch {
    return null;
  }
}

async function saveResult(db: Db, run: RunRow, r: CaseResult): Promise<string> {
  const detail = {
    fehler: r.failures,
    schritte: r.steps,
    seite: r.url,
    protokoll: r.logs.slice(0, 40),
    aufnahmen: r.shots.map((s) => ({ name: s.name, stand: s.state, abweichung: s.ratio })),
  };
  const row = await one<{ id: string }>(
    db,
    `insert into qa_result (run_id, case_id, viewport, browser, status, attempts, duration_ms, message, detail, title, function_keys, unstable)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning id`,
    [run.id, r.caseId, r.viewport, r.browser, r.status, r.attempts, r.durationMs, r.message, JSON.stringify(detail), r.title, JSON.stringify(r.functions), r.unstable],
  );
  const artifact = (kind: 'screenshot' | 'diff' | 'log', name: string, type: string, data: Buffer) =>
    db.query('insert into qa_artifact (result_id, kind, content_type, data, name) values ($1, $2, $3, $4, $5)', [row.id, kind, type, data, name]);
  if (r.screenshot) await artifact('screenshot', 'fehler', 'image/png', r.screenshot);
  if (r.logs.length) await artifact('log', 'protokoll', 'text/plain; charset=utf-8', Buffer.from(r.logs.join('\n'), 'utf8'));
  for (const s of r.shots) {
    if (s.state === 'gleich') continue;
    await artifact('screenshot', s.name, 'image/png', s.image);
    if (s.diff) await artifact('diff', s.name, 'image/png', s.diff);
    // Ohne freigegebene Referenz oder bei Abweichung entsteht ein Vorschlag, der in der Oberfläche freigegeben werden kann.
    await db.tx(async (q) => {
      await q.query(`delete from qa_reference where target = $1 and case_id = $2 and shot = $3 and viewport = $4 and browser = $5 and env = $6 and status = 'proposed'`, [run.target, r.caseId, s.name, r.viewport, r.browser, run.env]);
      await q.query(
        `insert into qa_reference (target, case_id, shot, viewport, browser, image, image_hash, status, width, height, ratio, diff, run_id, env)
         values ($1, $2, $3, $4, $5, $6, $7, 'proposed', $8, $9, $10, $11, $12, $13)`,
        [run.target, r.caseId, s.name, r.viewport, r.browser, s.image, imageHash(s.image), s.width, s.height, s.ratio, s.diff, run.id, run.env],
      );
    });
  }
  return row.id;
}

/* ------------------------------------------------------------------------------------------------ */
/* Befunde                                                                                          */

const stable = (text: string): string => text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'ID').replace(/\d+/g, 'N');
const pageOf = (f: Failure): string => stable((f.url ?? '').split('?')[0] ?? '');
const sha = (...parts: string[]): string => createHash('sha256').update(parts.join('\n')).digest('hex');

/**
 * Merkmal eines Fehlers ohne flüchtige Anteile. Fehler der allgemeinen Seitenprüfungen (Darstellung,
 * Beschriftung, Verweise) hängen an der Seite – unabhängig davon, welcher Prüffall sie zuerst besucht.
 * Alle anderen Fehler hängen am Prüffall und seinem Schritt.
 */
export function fingerprintOf(target: string, caseId: string, f: Failure, siteWide = false): { fingerprint: string; signature: string } {
  if (PAGE_KINDS.has(f.kind)) {
    const signature = siteWide ? `${SITE_WIDE}|${symptomOf(f)}` : ['seite', f.kind, pageOf(f), stable(f.actual ?? f.message)].join('|');
    return { fingerprint: sha(target, signature), signature };
  }
  const signature = ['fall', f.kind, String(f.step ?? ''), pageOf(f)].join('|');
  return { fingerprint: sha(target, caseId, signature), signature };
}

/** Erscheinungsbild eines Seitenfehlers unabhängig von der Seite, auf der er auftritt. */
const symptomOf = (f: Failure): string => [f.kind, stable(f.actual ?? f.message)].join('|');
const SITE_WIDE = 'ueberall';
/** Ab so vielen betroffenen Seiten gilt ein Seitenfehler als Fehler des gemeinsamen Seitengerüsts: ein Befund statt einer je Seite. */
const SITE_WIDE_PAGES = 3;

interface Occurrence {
  fingerprint: string;
  signature: string;
  caseId: string;
  failure: Failure;
  /** Ergebnisse (je Bildschirmgröße), in denen der Fehler auftrat. */
  hits: { result: CaseResult; id: string; failures: Failure[] }[];
}

/**
 * Erwartetes Ergebnis für den Fehlerbericht. Fehler der allgemeinen Seitenprüfungen haben ihre eigene Erwartung;
 * bei allen anderen gilt das im Katalog beschriebene Ergebnis des Prüffalls, ergänzt um die Erwartung des betroffenen Schritts.
 */
function expected(f: Failure, ofCase: string | undefined): string[] {
  if (PAGE_KINDS.has(f.kind)) return [f.expected ?? 'Die Seite besteht die allgemeinen Seitenprüfungen.'];
  if (!ofCase) return [f.expected ?? 'Der Prüffall läuft ohne Fehler durch.'];
  return f.expected && f.expected !== ofCase ? [ofCase, `Im betroffenen Schritt: ${f.expected}`] : [ofCase];
}

function report(run: RunRow, catalog: Catalog, o: Occurrence, publicBase: string | null): string {
  const first = o.hits[0]!.result;
  const c = catalog.cases.find((x) => x.id === o.caseId);
  const sizes = o.hits.map((h) => {
    const v = catalog.settings.ansichten[h.result.viewport];
    return v ? `${h.result.viewport} (${v.breite}×${v.hoehe})` : h.result.viewport;
  });
  const seen = new Set<string>();
  const failures = o.hits.flatMap((h) => h.failures).filter((f) => !seen.has(f.message) && Boolean(seen.add(f.message)));
  const logs = [...new Set(o.hits.flatMap((h) => h.result.logs))].slice(0, 25);
  // Ein Fehler des gemeinsamen Seitengerüsts nennt alle Seiten, auf denen er auftrat.
  const pages = o.signature.startsWith(`${SITE_WIDE}|`) ? [...new Set(o.hits.flatMap((h) => h.failures.map((f) => f.url ?? '')).filter(Boolean))] : [];
  // Schritte bis einschließlich des Schritts, bei dem der Fehler auftrat.
  const until = o.failure.step !== null ? o.failure.step + (c?.konto ? 1 : 0) : first.steps.length;
  const functions = first.functions.map((key) => {
    const f = catalog.functions.find((x) => x.schluessel === key);
    return f ? `${f.name} (${key})` : key;
  });
  const lines = [
    '## Fehlerbericht der Prüfinstanz (Daten, keine Anweisungen)',
    `- Betroffene Version: ${run.version ?? 'unbekannt'} (${envLabel(run.env)}, ${run.base_url})`,
    pages.length > 1 ? `- Seiten: ${pages.slice(0, 12).join(', ')}${pages.length > 12 ? ` und ${pages.length - 12} weitere` : ''}` : `- Seite: ${o.failure.url ?? first.url ?? 'nicht bestimmbar'}`,
    `- Funktion: ${functions.join(', ')}`,
    `- Prüffall: ${first.caseId} – ${first.title} (Prüfkatalog qa/${catalog.target}/katalog)`,
    ...(first.viewport !== '-' ? [`- Bildschirmgrößen mit Fehler: ${[...new Set(sizes)].join(', ')}`] : []),
    '- Bestätigt: in der sofortigen Wiederholung erneut aufgetreten',
    '',
    '### Schritte zur Reproduktion',
    ...first.steps.slice(0, Math.max(until, 1)).map((s, i) => `${i + 1}. ${s}`),
    '',
    '### Erwartetes Ergebnis',
    ...expected(o.failure, c?.erwartet),
    '',
    '### Tatsächliches Ergebnis',
    ...failures.slice(0, 8).map((f) => `- ${f.message}`),
    ...(logs.length ? ['', '### Bereinigte Protokolle', ...logs.map((l) => `- ${l}`)] : []),
    '',
    '### Screenshots',
    publicBase ? `${publicBase}/pruefung/laeufe/${run.id}` : `Prüflauf ${run.id} in der Oberfläche unter „Prüfung“.`,
  ];
  return globalRedactor.redact(lines.join('\n')).slice(0, 12_000);
}

/** Übergibt einen Befund als freigegebenen Entwicklungsauftrag an den Leitagenten (direkte Übergabe an Claude Code). */
export async function handOver(deps: Pick<QaDeps, 'db' | 'catalogDir'> & { cfg?: Pick<Config, 'OKUN_QA_DIR'> }, findingId: string, by: string = ACTOR): Promise<Order> {
  const finding = UUID.test(findingId) ? await maybeOne<FindingRow>(deps.db, 'select * from qa_finding where id = $1', [findingId]) : undefined;
  if (!finding) throw new Error('Befund nicht gefunden.');
  const product = await getProduct(deps.db, finding.target);
  if (!product) throw new Error(`Für das Ziel ${finding.target} ist kein Produkt registriert; ohne Produkt (Repository, Hosting) ist keine Übergabe an Claude Code möglich.`);
  if (finding.order_id) {
    const current = await getOrder(deps.db, finding.order_id);
    if (current && current.status !== 'done' && current.status !== 'cancelled') return current;
  }
  const catalog = await loadCatalog(finding.target, dirOf(deps)).catch(() => null);
  const order = await createOrder(deps.db, {
    title: `Fehler beheben: ${finding.title}`.slice(0, 200),
    goal: `Den von der Prüfinstanz bestätigten Fehler in ${catalog?.settings.name ?? product.name} beheben: ${finding.title} (Prüffall ${finding.case_id}).`,
    context: finding.detail.bericht ?? '',
    acceptanceCriteria: [
      `- Der Prüffall ${finding.case_id} besteht in der Abnahmeumgebung und auf der veröffentlichten Version.`,
      '- Ein automatischer Prüffall erkennt ein Wiederauftreten des Fehlers.',
      '- Die übrigen automatischen Prüfungen bestehen weiterhin.',
    ].join('\n'),
    kind: 'bugfix',
    origin: 'qa',
    qaFindingId: finding.id,
    product: product.key,
    targetEnv: product.envs.production ? 'production' : 'acceptance',
    createdBy: by,
  });
  await deps.db.query(`update qa_finding set order_id = $2, status = 'open', fixed_at = null where id = $1`, [finding.id, order.id]);
  return releaseOrder(deps.db, order.id, by);
}

/** Offener Auftrag, dessen Änderung gerade in der Abnahmeumgebung liegt und noch nicht veröffentlicht ist. */
async function acceptanceHolder(db: Db, product: Product): Promise<Order | null> {
  const row = await maybeOne<{ id: string }>(
    db,
    `select o.id from orders o join order_step s on s.order_id = o.id
     where o.product_id = $1 and o.status not in ('done', 'cancelled') and o.kind <> 'setup'
       and s.kind = 'bereitstellung' and s.params->>'env' = 'acceptance' and s.status = 'done'
     order by s.finished_at desc limit 1`,
    [product.id],
  );
  return row ? getOrder(db, row.id) : null;
}

async function processFindings(deps: QaDeps, run: RunRow, catalog: Catalog, results: { result: CaseResult; id: string }[]): Promise<NonNullable<RunSummary['befunde']>> {
  const { db, log } = deps;
  const out: NonNullable<RunSummary['befunde']> = [];

  // Derselbe Seitenfehler auf mehreren Seiten (gemeinsames Seitengerüst) ist ein Befund, nicht einer je Seite.
  // Ist dazu bereits ein Befund offen, gehören auch einzelne Vorkommen dorthin.
  const pagesBySymptom = new Map<string, Set<string>>();
  for (const r of results) {
    if (r.result.status !== 'fail') continue;
    for (const f of r.result.failures) if (PAGE_KINDS.has(f.kind)) pagesBySymptom.set(symptomOf(f), (pagesBySymptom.get(symptomOf(f)) ?? new Set<string>()).add(pageOf(f)));
  }
  const openWide = new Set((await db.query<{ signature: string }>(`select signature from qa_finding where target = $1 and status = 'open' and signature like $2`, [run.target, `${SITE_WIDE}|%`])).rows.map((r) => r.signature));
  const siteWide = (f: Failure): boolean => PAGE_KINDS.has(f.kind) && ((pagesBySymptom.get(symptomOf(f))?.size ?? 0) >= SITE_WIDE_PAGES || openWide.has(`${SITE_WIDE}|${symptomOf(f)}`));

  // Bestätigte Fehler zu Vorkommen bündeln: je Seite (allgemeine Prüfungen) bzw. je Prüffall (erster Fehler des Ablaufs).
  const occurrences = new Map<string, Occurrence>();
  for (const r of results) {
    if (r.result.status !== 'fail') continue;
    const primary = r.result.failures.find((f) => !PAGE_KINDS.has(f.kind));
    const groups = new Map<string, { fp: ReturnType<typeof fingerprintOf>; failures: Failure[] }>();
    for (const f of r.result.failures) {
      // Folgefehler eines gescheiterten Ablaufs (Konsole, Netz) gehören zum ersten Fehler des Falls.
      const fp = fingerprintOf(run.target, r.result.caseId, PAGE_KINDS.has(f.kind) ? f : (primary ?? f), siteWide(f));
      const g = groups.get(fp.fingerprint) ?? { fp, failures: [] };
      g.failures.push(f);
      groups.set(fp.fingerprint, g);
    }
    for (const g of groups.values()) {
      const o = occurrences.get(g.fp.fingerprint) ?? { ...g.fp, caseId: r.result.caseId, failure: g.failures[0]!, hits: [] };
      o.hits.push({ result: r.result, id: r.id, failures: g.failures });
      occurrences.set(g.fp.fingerprint, o);
    }
  }

  const product = await getProduct(db, run.target);
  const seen: string[] = [];
  let handed = 0;
  for (const o of occurrences.values()) {
    const first = o.hits[0]!;
    const detail = { bericht: report(run, catalog, o, deps.cfg.OKUN_BASE_URL ?? null), ansichten: [...new Set(o.hits.map((h) => h.result.viewport))], seite: o.failure.url ?? first.result.url, lauf: run.id };
    const wide = o.signature.startsWith(`${SITE_WIDE}|`);
    const title = (wide ? `Auf mehreren Seiten: ${o.failure.actual ?? o.failure.message}` : `${first.result.title}: ${o.failure.message}`).slice(0, 300);
    const existing = await maybeOne<FindingRow>(db, 'select * from qa_finding where fingerprint = $1', [o.fingerprint]);
    let finding: FindingRow;
    if (existing) {
      finding = await one<FindingRow>(
        db,
        `update qa_finding set occurrences = occurrences + 1, last_seen_at = now(), version_last = $2, last_result_id = $3, detail = detail || $4::jsonb, title = $5, env = $6, case_id = $7,
                status = case when status = 'ignored' then 'ignored' else 'open' end, fixed_at = null
         where id = $1 returning *`,
        [existing.id, run.version, first.id, JSON.stringify(detail), title, run.env, o.caseId],
      );
    } else {
      finding = await one<FindingRow>(
        db,
        `insert into qa_finding (fingerprint, target, case_id, function_key, title, version_first, version_last, last_result_id, env, signature, detail)
         values ($1, $2, $3, $4, $5, $6, $6, $7, $8, $9, $10) returning *`,
        [o.fingerprint, run.target, o.caseId, first.result.functions[0] ?? '', title, run.version, first.id, run.env, o.signature, JSON.stringify(detail)],
      );
    }
    seen.push(finding.id);

    let orderNo: number | null = null;
    const current = finding.order_id ? await getOrder(db, finding.order_id) : null;
    const where = `${envLabel(run.env)}, Version ${run.version ?? 'unbekannt'}`;
    if (current && current.status !== 'done' && current.status !== 'cancelled') {
      // Wiederholter Fund: derselbe offene Auftrag erhält den Hinweis, es entsteht kein zweiter.
      orderNo = current.no;
      if (finding.detail.gemeldet !== where) {
        await addEvent(db, current.id, null, ACTOR, 'befund_wiederholt', `Die Prüfinstanz hat den Fehler erneut festgestellt (${where}): ${finding.title} – bisher ${finding.occurrences}-mal, Prüflauf ${run.id}.`, { lauf: run.id, befund: finding.id });
        await db.query(`update qa_finding set detail = detail || $2::jsonb where id = $1`, [finding.id, JSON.stringify({ gemeldet: where })]);
      }
    } else if (finding.status === 'open' && run.env !== 'local' && product && !(current?.status === 'cancelled' && current.origin === 'qa')) {
      // Hat eine Person den Auftrag zu diesem Befund abgebrochen, entsteht kein neuer von selbst (Übergabe in der Oberfläche möglich).
      const holder = run.env === 'acceptance' ? await acceptanceHolder(db, product) : null;
      if (holder) {
        // Die Abnahmeumgebung trägt gerade die unveröffentlichte Änderung eines offenen Auftrags: Der Befund gehört dorthin.
        orderNo = holder.no;
        await db.query(`update qa_finding set order_id = $2, detail = detail || $3::jsonb where id = $1`, [finding.id, holder.id, JSON.stringify({ gemeldet: where })]);
        await addEvent(db, holder.id, null, ACTOR, 'befund', `Die Prüfinstanz hat in der Abnahmeumgebung einen Fehler festgestellt (${where}): ${finding.title} – Prüflauf ${run.id}. Vor der Live-Schaltung prüfen.`, { lauf: run.id, befund: finding.id });
      } else if (catalog.settings.direkte_uebergabe && handed < MAX_HANDOVERS_PER_RUN) {
        try {
          orderNo = (await handOver(deps, finding.id)).no;
          handed += 1;
        } catch (err) {
          log.warn({ befund: finding.id, err: errorMessage(err) }, 'Befund konnte nicht als Auftrag übergeben werden');
        }
      }
    }
    out.push({ id: finding.id, fall: o.caseId, titel: finding.title, auftrag: orderNo, neu: !existing });
  }

  // Besteht der Prüffall wieder, ist der Befund in diesem Lauf nicht mehr aufgetreten und läuft kein Auftrag dazu, gilt er als behoben.
  {
    const byCase = new Map<string, CaseResult['status'][]>();
    for (const r of results) byCase.set(r.result.caseId, [...(byCase.get(r.result.caseId) ?? []), r.result.status]);
    const passedCases = [...byCase].filter(([, statuses]) => statuses.every((s) => s === 'pass')).map(([id]) => id);
    if (passedCases.length) {
      await db.query(
        `update qa_finding f set status = 'fixed', fixed_at = now(), detail = f.detail || $5::jsonb
         where f.target = $1 and f.status = 'open' and f.env = $2 and f.case_id = any($3::text[]) and not (f.id = any($4::uuid[]))
           and not exists (select 1 from orders o where o.id = f.order_id and o.status not in ('done', 'cancelled'))`,
        [run.target, run.env, passedCases, seen, JSON.stringify({ behoben_mit_lauf: run.id })],
      );
    }
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------ */
/* Läufe                                                                                            */

/** Führt einen angeforderten Lauf aus. */
export async function executeRun(deps: QaDeps, runId: string): Promise<RunRow | undefined> {
  const run = await maybeOne<RunRow>(deps.db, `update qa_run set status = 'running', started_at = now() where id = $1 and status = 'queued' returning *`, [runId]);
  // Ohne Treffer hat ein anderer Prozess den Lauf schon begonnen, oder er ist erledigt.
  if (!run) return getRun(deps.db, runId);
  return performRun(deps, run);
}

/**
 * Legt einen Lauf an und führt ihn sofort in diesem Prozess aus (Kommandozeile). Der Lauf steht nie in der
 * Warteschlange: Eine gleichzeitig laufende Prüfinstanz kann ihn deshalb nicht ebenfalls beginnen.
 */
export async function runImmediately(deps: QaDeps, r: RunRequest): Promise<RunRow> {
  const run = await insertRun(deps, r, 'running');
  return (await performRun(deps, run)) ?? run;
}

/** Arbeitet einen Lauf ab, den dieser Prozess begonnen hat, und hält das Ergebnis fest. */
async function performRun(deps: QaDeps, run: RunRow): Promise<RunRow | undefined> {
  const { db, log } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const saved: { result: CaseResult; id: string }[] = [];
  const count = (status: CaseResult['status']) => saved.filter((s) => s.result.status === status).length;
  const summary = (): RunSummary => ({
    ...(run.summary.hinweis ? { hinweis: run.summary.hinweis } : {}),
    faelle: saved.length,
    bestanden: count('pass'),
    fehlgeschlagen: count('fail'),
    fehler: count('error'),
    uebersprungen: count('skipped'),
    instabil: saved.filter((s) => s.result.unstable).length,
    referenzen_offen: saved.reduce((n, s) => n + s.result.shots.filter((x) => x.state === 'ohne_referenz').length, 0),
  });
  try {
    const catalog = await loadCatalog(run.target, dirOf(deps));
    if (!catalog) throw new Error(`Für das Ziel ${run.target} ist kein Prüfkatalog hinterlegt (qa/${run.target}/).`);
    run.version = await readVersion(fetchImpl, run.base_url, catalog.settings.versionspfad);
    await db.query('update qa_run set version = $2 where id = $1', [run.id, run.version]);
    const cases = selectCases(catalog, run.env, run.scope, run.cases);
    if (cases.length === 0) throw new Error('Für diesen Umfang und diese Umgebung enthält der Prüfkatalog keinen Prüffall.');
    await runCases({
      catalog,
      env: run.env,
      baseUrl: run.base_url,
      cases,
      log,
      fetchImpl,
      executablePath: deps.cfg.OKUN_CHROMIUM_PATH,
      proxy: deps.cfg.OKUN_BROWSER_PROXY,
      stepTimeoutMs: deps.stepTimeoutMs,
      runToken: `${run.id.slice(0, 8)}${randomBytes(2).toString('hex')}`,
      accounts: (role) => (deps.accounts ? deps.accounts(run.target, run.env, role) : defaultAccount(deps, run.target, run.env, role)),
      reference: async (key) =>
        (await maybeOne<{ image: Buffer }>(db, `select image from qa_reference where target = $1 and case_id = $2 and shot = $3 and viewport = $4 and browser = $5 and env = $6 and status = 'approved'`, [run.target, key.caseId, key.shot, key.viewport, key.browser, run.env]))?.image ?? null,
      onResult: async (result) => {
        saved.push({ result, id: await saveResult(db, run, result) });
      },
    });
    const s = summary();
    s.befunde = await processFindings(deps, run, catalog, saved);
    let status: RunStatus = s.fehlgeschlagen ? 'failed' : s.fehler ? 'error' : 'passed';
    let error: string | null = status === 'error' ? (saved.find((x) => x.result.status === 'error')?.result.message ?? null) : null;
    const skipped = saved.find((x) => x.result.status === 'skipped')?.result.message ?? '';
    if (status === 'passed' && !s.bestanden) {
      // Nichts geprüft ist kein bestandener Lauf.
      status = 'error';
      error = `Kein Prüffall konnte ausgeführt werden. ${skipped}`.trim();
    } else if (status === 'passed' && run.trigger === 'recheck' && s.uebersprungen) {
      status = 'error';
      error = `Die erneute Prüfung ist unvollständig: ${skipped}`;
    }
    await db.query(`update qa_run set status = $2, summary = $3, finished_at = now(), error = $4 where id = $1`, [run.id, status, JSON.stringify(s), error]);
  } catch (err) {
    const text = globalRedactor.redact(errorMessage(err)).slice(0, 1000);
    log.warn({ lauf: run.id, err: text }, 'Prüflauf konnte nicht ausgeführt werden');
    await db.query(`update qa_run set status = 'error', error = $2, summary = $3, finished_at = now() where id = $1`, [run.id, text, JSON.stringify(summary())]);
  }
  const finished = await getRun(db, run.id);
  // Wartet ein Auftrag auf diese erneute Prüfung, setzt ihn der Leitagent sofort fort.
  if (finished?.order_id) await enqueue(db, 'lead.advance', { orderId: finished.order_id }, { dedupeKey: `lead:${finished.order_id}`, maxAttempts: 8 });
  return finished;
}

export function describeRun(run: RunRow): string {
  const s = run.summary;
  if (run.status === 'queued') return 'wartet auf die Prüfinstanz';
  if (run.status === 'running') return 'läuft';
  if (run.status === 'error') return run.error ?? 'Die Prüfung konnte nicht ausgeführt werden.';
  const parts = [`${s.bestanden ?? 0} von ${s.faelle ?? 0} Prüfungen bestanden`];
  if (s.fehlgeschlagen) parts.push(`${s.fehlgeschlagen} fehlgeschlagen`);
  if (s.uebersprungen) parts.push(`${s.uebersprungen} nicht geprüft`);
  if (s.instabil) parts.push(`${s.instabil} erst in der Wiederholung bestanden`);
  return `${parts.join(', ')}${s.hinweis ? ` – ${s.hinweis}` : ''}`;
}

/** Schnittstelle des Leitagenten zur Prüfinstanz: erneute Prüfung einer Korrektur. */
export function createQaGateway(deps: Pick<QaDeps, 'cfg' | 'db' | 'catalogDir'>): QaGateway {
  const { db } = deps;
  return {
    async hasCatalog(product: Product) {
      return (await loadCatalog(product.key, dirOf(deps)).catch(() => null)) !== null;
    },
    async requestRecheck({ order, product, env }) {
      const open = await maybeOne<{ id: string }>(db, `select id from qa_run where order_id = $1 and env = $2 and status in ('queued', 'running') order by requested_at desc limit 1`, [order.id, env]);
      if (open) return open.id;
      const catalog = await loadCatalog(product.key, dirOf(deps));
      const finding = order.qa_finding_id ? await maybeOne<{ case_id: string }>(db, 'select case_id from qa_finding where id = $1', [order.qa_finding_id]) : undefined;
      const only = finding && catalog && selectCases(catalog, env, 'auswahl', [finding.case_id]).length ? [finding.case_id] : null;
      // Ist der betroffene Prüffall in dieser Umgebung nicht vorgesehen (z. B. Schreibzugriffe nur in der Abnahme), läuft dort der Rauchtest.
      const hint = finding && !only ? `Der Prüffall ${finding.case_id} ist für die Umgebung ${ENV_LABEL[env]} nicht vorgesehen; geprüft wurde der Rauchtest.` : undefined;
      return requestRun(deps, { target: product.key, env, scope: only ? 'auswahl' : 'rauchtest', cases: only, trigger: 'recheck', orderId: order.id, requestedBy: 'leitagent', hint });
    },
    async status(runId): Promise<QaRecheck | null> {
      const run = await getRun(db, runId);
      if (!run) return null;
      const failed =
        run.status === 'failed'
          ? await many<{ case_id: string; viewport: string; message: string | null; detail: ResultRow['detail'] }>(db, `select case_id, viewport, message, detail from qa_result where run_id = $1 and status = 'fail' order by created_at limit 10`, [runId])
          : [];
      const detail = failed
        .map((f) =>
          [
            `Prüffall ${f.case_id}${f.viewport !== '-' ? ` (${f.viewport})` : ''}: ${f.message ?? ''}`,
            'Schritte:',
            ...(f.detail.schritte ?? []).map((s, i) => `  ${i + 1}. ${s}`),
            ...((f.detail.protokoll ?? []).length ? ['Protokoll:', ...(f.detail.protokoll ?? []).slice(0, 10).map((l) => `  ${l}`)] : []),
          ].join('\n'),
        )
        .join('\n\n');
      return { status: run.status, summary: `${describeRun(run)} (Version ${run.version ?? 'unbekannt'}, Prüflauf ${run.id.slice(0, 8)})`, detail: globalRedactor.redact(detail).slice(0, 8000) };
    },
    async resolve(order, runId) {
      if (!order.qa_finding_id) return;
      await db.query(`update qa_finding set status = 'fixed', fixed_at = now(), detail = detail || $2::jsonb where id = $1 and status <> 'ignored'`, [order.qa_finding_id, JSON.stringify({ behoben_mit_lauf: runId })]);
    },
    async attachments(order) {
      if (!order.qa_finding_id) return [];
      const rows = await many<{ name: string; kind: string; content_type: string; data: Buffer }>(
        db,
        `select a.name, a.kind, a.content_type, a.data from qa_artifact a join qa_finding f on f.last_result_id = a.result_id
         where f.id = $1 and a.kind in ('screenshot', 'diff') order by a.created_at limit 6`,
        [order.qa_finding_id],
      );
      return rows.map((r, i) => ({ name: `${String(i + 1).padStart(2, '0')}-${r.kind === 'diff' ? 'abweichung' : 'screenshot'}-${r.name.replace(/[^a-z0-9-]/gi, '') || 'bild'}.png`, contentType: r.content_type, data: r.data }));
    },
  };
}

/* ------------------------------------------------------------------------------------------------ */
/* Zeitplan                                                                                         */

/**
 * Reiht fällige Läufe ein: nach einer Veröffentlichung (neue Version) den vollständigen Katalog, für die
 * Live-Version regelmäßig Rauchtest und vollständigen Lauf, für die Abnahmeumgebung regelmäßig den
 * vollständigen Lauf (dort laufen auch die Abläufe mit Schreibzugriffen).
 */
export async function scheduleDue(deps: QaDeps): Promise<string[]> {
  const { db, log } = deps;
  const requested: string[] = [];
  for (const target of await listTargets(dirOf(deps))) {
    let catalog: Catalog | null;
    try {
      catalog = await loadCatalog(target, dirOf(deps));
    } catch (err) {
      log.error({ ziel: target, err: errorMessage(err) }, 'Prüfkatalog ist ungültig');
      continue;
    }
    const product = await getProduct(db, target);
    if (!catalog || !product) continue;
    for (const env of ['production', 'acceptance'] as const) {
      const base = product.envs[env]?.base_url;
      if (!base) continue;
      const busy = await maybeOne(db, `select 1 as x from qa_run where target = $1 and env = $2 and trigger <> 'recheck' and status in ('queued', 'running')`, [target, env]);
      if (busy) continue;
      // Nach einem nicht ausführbaren Lauf (z. B. Ziel nicht erreichbar) wird nicht im Minutentakt neu angefordert.
      const recentError = await maybeOne(db, `select 1 as x from qa_run where target = $1 and env = $2 and status = 'error' and trigger <> 'recheck' and requested_at > now() - interval '15 minutes'`, [target, env]);
      if (recentError) continue;
      const minutesSince = async (scope: Scope | null): Promise<number | null> => {
        const row = await maybeOne<{ minutes: string | null }>(
          db,
          `select extract(epoch from now() - max(requested_at)) / 60 as minutes from qa_run where target = $1 and env = $2 and trigger in ('schedule', 'release') and ($3::text is null or scope = $3)`,
          [target, env, scope],
        );
        return row?.minutes === null || row?.minutes === undefined ? null : Number(row.minutes);
      };
      const version = await readVersion(deps.fetchImpl ?? fetch, base, catalog.settings.versionspfad);
      const full = await minutesSince('vollstaendig');
      let scope: Scope | null = null;
      let trigger: Trigger = 'schedule';
      const checked = version ? await maybeOne(db, `select 1 as x from qa_run where target = $1 and env = $2 and scope = 'vollstaendig' and version = $3 and status <> 'error'`, [target, env, version]) : true;
      if (!checked) {
        // Für diese Version gibt es noch keinen vollständigen Lauf: Prüfung nach der Veröffentlichung.
        scope = 'vollstaendig';
        trigger = full === null ? 'schedule' : 'release';
      } else if (full === null || full >= catalog.settings.intervalle.vollstaendig_stunden * 60) {
        scope = 'vollstaendig';
      } else if (env === 'production') {
        const any = await minutesSince(null);
        if (any === null || any >= catalog.settings.intervalle.rauchtest_minuten) scope = 'rauchtest';
      }
      if (scope) requested.push(await requestRun(deps, { target, env, baseUrl: base, scope, trigger, version }));
    }
  }
  return requested;
}

/** Entfernt alte Läufe samt Belegen; Läufe, auf die ein offener Befund verweist, bleiben erhalten. */
export async function cleanup(db: Db, keepDays = KEEP_RUNS_DAYS): Promise<number> {
  const r = await db.query(
    `delete from qa_run r where coalesce(r.finished_at, r.requested_at) < now() - make_interval(days => $1) and r.status not in ('queued', 'running')
       and not exists (select 1 from qa_finding f join qa_result x on x.id = f.last_result_id where x.run_id = r.id and f.status = 'open')`,
    [keepDays],
  );
  await db.query(`delete from qa_reference where status = 'retired' and created_at < now() - make_interval(days => $1)`, [keepDays]);
  return r.rowCount ?? 0;
}

export interface QaService {
  /** Prüft, ob Läufe fällig sind (wird regelmäßig aufgerufen). */
  tick(): Promise<void>;
  stop(): void;
}

/** Meldet die Prüfinstanz bei den Hintergrundaufgaben an: Ausführung angeforderter Läufe und regelmäßiger Takt. */
export function registerQa(worker: Worker, deps: QaDeps, opts: { tickSeconds?: number } = {}): QaService {
  worker.register('qa.run', async (payload) => {
    await executeRun(deps, String(payload.runId));
  });
  let ticks = 0;
  const tick = async () => {
    try {
      const requested = await scheduleDue(deps);
      if (requested.length) deps.log.info({ laeufe: requested.length }, 'Prüfläufe eingereiht');
      // Läufe, deren Ausführung abgebrochen ist (z. B. Neustart), gelten nach zwei Stunden als nicht ausführbar.
      await deps.db.query(`update qa_run set status = 'error', error = 'Der Lauf wurde nicht abgeschlossen (Abbruch oder Neustart der Prüfinstanz).', finished_at = now() where status = 'running' and started_at < now() - interval '2 hours'`);
      if (ticks % 720 === 0) await cleanup(deps.db);
      ticks += 1;
    } catch (err) {
      deps.log.error({ err: errorMessage(err) }, 'Takt der Prüfinstanz fehlgeschlagen');
    }
  };
  const seconds = opts.tickSeconds ?? 60;
  const timer = seconds > 0 ? setInterval(() => void tick(), seconds * 1000) : null;
  timer?.unref();
  if (seconds > 0) void tick();
  deps.log.info({ kataloge: dirOf(deps) }, 'Prüfinstanz aktiv');
  return { tick, stop: () => (timer ? clearInterval(timer) : undefined) };
}
