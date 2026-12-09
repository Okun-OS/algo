import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  /** Rolle dieser Instanz: local (Entwicklung), acceptance (Abnahme), production (Live). */
  OKUN_ENV: z.enum(['local', 'acceptance', 'production']).default('local'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL fehlt'),
  /** 0: freier Port (Prüfungen). */
  PORT: z.coerce.number().int().min(0).max(65535).default(8080),
  HOST: z.string().default('0.0.0.0'),
  /** Öffentliche Basis-URL dieser Instanz (für Links, Cookies, WebSocket-Herkunftsprüfung). */
  OKUN_BASE_URL: z.string().url().optional(),
  /** Hauptschlüssel der geschützten Ablage: 32 Byte, base64. */
  OKUN_VAULT_KEY: z.string().optional(),
  /** Laufzeitdaten: Browser-Profile, Arbeitsverzeichnisse. */
  OKUN_DATA_DIR: z.string().default('./var'),
  OKUN_CHROMIUM_PATH: z.string().optional(),
  /** Proxy für die Browser-Sitzungen des Leitagenten und der Prüfinstanz (falls das Netz einen verlangt). */
  OKUN_BROWSER_PROXY: z.string().optional(),
  /** Kontaktangabe im User-Agent des Radars, damit Seitenbetreiber uns erreichen können. */
  OKUN_CONTACT: z.string().optional(),
  /** Vollständiger User-Agent des Radars; überschreibt die aus Name und Kontakt gebildete Angabe. */
  OKUN_RADAR_USER_AGENT: z.string().optional(),
  /** Historie aus dem Internet Archive nutzen (erst nach Freigabe der Nutzungsbedingungen: 1). */
  OKUN_WAYBACK: z.enum(['0', '1']).default('0'),
  /** Schlüssel der Suchschnittstelle für die Anbieter-Entdeckung (Brave Search API). */
  BRAVE_SEARCH_API_KEY: z.string().optional(),
  /** Version (Commit) dieser Auslieferung; wird beim Build gesetzt. */
  OKUN_VERSION: z.string().default('dev'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  ANTHROPIC_API_KEY: z.string().optional(),
  /** Erstes Verwaltungskonto: wird beim Start angelegt, solange noch kein Konto besteht. */
  OKUN_ADMIN_EMAIL: z.string().email().optional(),
  OKUN_ADMIN_PASSWORD: z.string().min(12).optional(),
  /** Verzeichnis der Prüfkataloge der Prüfinstanz (Standard: qa/ im Projekt). */
  OKUN_QA_DIR: z.string().optional(),
  /** Simulation: nachgebildete Anbieter statt echter Zugriffe – nie in der Produktion. */
  OKUN_SIMULATION: z.enum(['0', '1']).default('0'),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Ungültige Konfiguration:\n${lines.join('\n')}`);
  }
  const cfg = parsed.data;
  if (cfg.OKUN_ENV !== 'local' && !cfg.OKUN_VAULT_KEY) {
    throw new Error('OKUN_VAULT_KEY ist außerhalb der lokalen Entwicklung erforderlich.');
  }
  if (cfg.OKUN_ENV !== 'local' && !cfg.OKUN_BASE_URL) {
    throw new Error('OKUN_BASE_URL ist außerhalb der lokalen Entwicklung erforderlich.');
  }
  if (cfg.OKUN_SIMULATION === '1' && cfg.OKUN_ENV === 'production') {
    throw new Error('OKUN_SIMULATION ist in der Produktion nicht zulässig.');
  }
  return cfg;
}

export function radarUserAgent(cfg: Pick<Config, 'OKUN_CONTACT' | 'OKUN_VERSION' | 'OKUN_RADAR_USER_AGENT'>): string {
  if (cfg.OKUN_RADAR_USER_AGENT) return cfg.OKUN_RADAR_USER_AGENT;
  const contact = cfg.OKUN_CONTACT ? ` (+${cfg.OKUN_CONTACT})` : '';
  return `OKUN-Intelligence-Radar/${cfg.OKUN_VERSION === 'dev' ? '0.1' : cfg.OKUN_VERSION.slice(0, 7)}${contact}`;
}

/** Kurzname des User-Agents, mit dem robots.txt-Gruppen abgeglichen werden. */
export function userAgentToken(userAgent: string): string {
  return userAgent.split(/[\/\s(]/, 1)[0] || 'OKUN-Intelligence-Radar';
}
