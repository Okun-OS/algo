import { join } from 'node:path';
import { type Config } from '../config.js';
import { type Db } from '../db.js';
import { createQaGateway } from '../qa/service.js';
import { type Simulation } from '../sim/runtime.js';
import { type Log } from '../util/log.js';
import { SecretValue } from '../util/redact.js';
import { BrowserHost } from './browser.js';
import { LeadAgent } from './engine.js';
import { AgentSdkRunner } from './providers/claudecode.js';
import { SystemDns } from './providers/dns.js';
import { GitHubHost } from './providers/github.js';
import { META_DASHBOARD, MetaClient } from './providers/meta.js';
import { RailwayProvider } from './providers/railway.js';
import { RESEND_DASHBOARD, ResendClient } from './providers/resend.js';
import { ProviderError } from './providers/types.js';
import { type DashboardFlows, type LeadDeps, type LeadLimits } from './types.js';
import { Vault } from './vault.js';

/** Übergreifende Zugänge des Leitagenten in der geschützten Ablage (Umgebung „global“). */
export const GLOBAL_SECRETS = {
  RAILWAY_API_TOKEN: 'Railway: Konto- oder Arbeitsbereichs-Token für Projekte, Variablen, Deployments und Domains',
  GITHUB_TOKEN: 'GitHub: Zugriff auf die Produkt-Repositories (Inhalte, Pull Requests, Prüfungen)',
  ANTHROPIC_API_KEY: 'Anthropic: Schlüssel für die Übergabe an Claude Code',
  RESEND_ADMIN_KEY: 'Resend (optional): Schlüssel mit Vollzugriff, damit der Agent Versandschlüssel über die Schnittstelle anlegen kann',
  META_APP_TOKEN: 'Meta (optional): App-Token („App-ID|App-Secret“) für die Prüfung von Berechtigungen',
} as const;

/**
 * Bedienfolgen in den Oberflächen der Anbieter. Die Auswahlmerkmale für das Anlegen eines
 * Resend-Schlüssels sind ein Vorschlag und an der echten Oberfläche noch nicht geprüft; passt ein
 * Schritt nicht, übergibt der Agent an den Nutzer und übernimmt nur den angezeigten Schlüssel.
 */
export const DEFAULT_FLOWS: DashboardFlows = {
  resend: {
    apiKeysUrl: RESEND_DASHBOARD.apiKeys,
    billingUrl: RESEND_DASHBOARD.billing,
    tokenPattern: /\bre_[A-Za-z0-9_]{16,}\b/,
    create: [
      { klick: ['button:has-text("Create API Key")', 'a:has-text("Create API Key")'] },
      { eingabe: ['input[name="name"]', 'input[placeholder*="name" i]'], wert: 'name' },
      { auswahl: ['select[name="permission"]'], wert: 'berechtigung' },
      { klick: ['button[type="submit"]:has-text("Add")', 'button:has-text("Add")'] },
    ],
  },
  meta: { systemUsersUrl: META_DASHBOARD.systemUsers, tokenPattern: /\bEAA[A-Za-z0-9]{30,}\b/ },
};

export const DEFAULT_LIMITS: LeadLimits = { maxFixAttempts: 3, maxStepAttempts: 3, pollSeconds: 15 };

export interface Lead {
  agent: LeadAgent;
  deps: LeadDeps;
  vault: Vault;
  browser: BrowserHost;
  /** Nachgebildete Anbieter für Simulationsprodukte; nur mit OKUN_SIMULATION=1 und nie in der Produktion. */
  simulation: Simulation | null;
}

export async function createLead(cfg: Config, db: Db, log: Log, overrides: Partial<LeadDeps> = {}): Promise<Lead> {
  const vault = overrides.vault ?? (await Vault.fromConfig(cfg, db));
  const global = (name: keyof typeof GLOBAL_SECRETS) => vault.get({ productId: null, env: 'global', name });
  const required = async (name: keyof typeof GLOBAL_SECRETS, provider: string): Promise<SecretValue> => {
    const value = await global(name);
    if (!value) throw new ProviderError(provider, 'auth', `${provider}: Der Zugang ${name} fehlt in der geschützten Ablage.`);
    return value;
  };
  const browser =
    overrides.browser ??
    new BrowserHost({ db, log, dataDir: cfg.OKUN_DATA_DIR, executablePath: cfg.OKUN_CHROMIUM_PATH, proxy: cfg.OKUN_BROWSER_PROXY });
  const deps: LeadDeps = {
    db,
    log,
    vault,
    hosting: async () => new RailwayProvider({ token: await required('RAILWAY_API_TOKEN', 'Railway') }),
    git: async () => new GitHubHost({ token: await required('GITHUB_TOKEN', 'GitHub') }),
    code: new AgentSdkRunner({
      workDir: join(cfg.OKUN_DATA_DIR, 'work'),
      secrets: async () => ({
        anthropicApiKey: cfg.ANTHROPIC_API_KEY ? new SecretValue(cfg.ANTHROPIC_API_KEY) : await global('ANTHROPIC_API_KEY'),
        gitToken: await global('GITHUB_TOKEN'),
      }),
    }),
    resend: (apiKey) => new ResendClient({ apiKey }),
    meta: new MetaClient(),
    dns: new SystemDns(),
    browser,
    flows: DEFAULT_FLOWS,
    fetchImpl: fetch,
    limits: DEFAULT_LIMITS,
    // Erneute Prüfung durch die Prüfinstanz; die Läufe führt deren Dienst aus („okun qa dienst“ bzw. „--mit-pruefung“).
    qa: createQaGateway({ cfg, db }),
    ...overrides,
  };
  let simulation: Simulation | null = null;
  if (cfg.OKUN_SIMULATION === '1' && cfg.OKUN_ENV !== 'production') {
    // Die nachgebildeten Anbieter werden nur geladen, wenn die Simulation eingeschaltet ist.
    const sim = await import('../sim/runtime.js');
    simulation = new sim.Simulation({ db, log, browser, limits: deps.limits });
  }
  return { agent: new LeadAgent(deps, simulation?.deps), deps, vault, browser, simulation };
}
