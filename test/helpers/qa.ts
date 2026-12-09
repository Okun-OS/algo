import { loadConfig } from '../../src/config.js';
import { parseProduct, registerProduct } from '../../src/lead/products.js';
import { Vault } from '../../src/lead/vault.js';
import { type QaEnv } from '../../src/qa/catalog.js';
import { type QaDeps, type ResultRow, type RunRequest, type RunRow, executeRun, requestRun, runResults } from '../../src/qa/service.js';
import { createLogger } from '../../src/util/log.js';
import { SecretValue } from '../../src/util/redact.js';
import { type TestDb } from './db.js';
import { ACCOUNT, TARGET } from './ziel.js';

/** Bausteine der Prüfinstanz für Tests: eigene Datenbank, eigener Katalog, ein Testkonto der Rolle „nutzer“. */
export async function qaDeps(t: TestDb, catalogDir: string, overrides: Partial<QaDeps> = {}): Promise<QaDeps> {
  const cfg = loadConfig({ NODE_ENV: 'test', OKUN_ENV: 'local', DATABASE_URL: t.url, OKUN_VAULT_KEY: Buffer.alloc(32, 9).toString('base64'), LOG_LEVEL: 'silent', OKUN_QA_DIR: catalogDir });
  return {
    cfg,
    db: t.db,
    log: createLogger('silent'),
    vault: await Vault.fromConfig(cfg, t.db),
    catalogDir,
    stepTimeoutMs: 2500,
    accounts: async (_target, _env, role) => (role === 'nutzer' ? { email: ACCOUNT.email, password: new SecretValue(ACCOUNT.password) } : null),
    ...overrides,
  };
}

/** Fordert einen Lauf an und führt ihn sofort aus. */
export async function runNow(deps: QaDeps, request: Partial<RunRequest> & { env: QaEnv; baseUrl: string }): Promise<{ run: RunRow; results: ResultRow[] }> {
  const id = await requestRun(deps, { target: TARGET, scope: 'vollstaendig', trigger: 'manual', ...request });
  const run = (await executeRun(deps, id))!;
  return { run, results: await runResults(deps.db, id) };
}

/** Registriert das Testziel als Produkt (Voraussetzung für die Übergabe eines Befunds an Claude Code). */
export async function registerTarget(t: TestDb, urls: { acceptance?: string; production?: string }, key: string = TARGET) {
  const yaml = [
    `schluessel: ${key}`,
    'name: Testziel',
    'bereich: systems',
    'repository: okun/testziel',
    'verantwortlich: Prüfperson',
    'hosting: { anbieter: railway, dienstname: web }',
    'umgebungen:',
    `  acceptance: { ${urls.acceptance ? `basis_url: '${urls.acceptance}'` : ''} }`,
    ...(urls.production ? [`  production: { basis_url: '${urls.production}' }`] : []),
    'variablen: []',
    'integrationen: []',
    'versionspfad: /healthz',
  ].join('\n');
  return registerProduct(t.db, parseProduct(yaml));
}
