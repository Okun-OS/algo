import { type SecretValue } from '../../util/redact.js';
import { AGENT_USER_AGENT, asArray, asRecord, asString, call } from './http.js';

export interface MetaTokenInfo {
  valid: boolean;
  type: string | null;
  appId: string | null;
  scopes: string[];
  /** 0 = läuft nicht ab. */
  expiresAt: number | null;
}

export type MetaQueryResult = { ok: true; count: number | null } | { ok: false; code: number | null; kind: 'token' | 'permission' | 'throttled' | 'other'; message: string };

/**
 * Meta Graph API: Token-Introspektion und lesende Prüfabfragen. Entschieden wird nach error.code,
 * nicht nach dem HTTP-Status. Der Adapter enthält keine schreibenden Aufrufe.
 */
export class MetaClient {
  private readonly fetchImpl: typeof fetch;
  private readonly base: string;

  constructor(opts: { fetchImpl?: typeof fetch; baseUrl?: string; version?: string } = {}) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.base = `${opts.baseUrl ?? 'https://graph.facebook.com'}/${opts.version ?? 'v27.0'}`;
  }

  /** inspector: App-Token („app-id|app-secret“) oder ein Token derselben App. */
  async debugToken(token: SecretValue, inspector: SecretValue): Promise<MetaTokenInfo> {
    const url = `${this.base}/debug_token?input_token=${encodeURIComponent(token.reveal())}`;
    const reply = await call(this.fetchImpl, 'Meta', 'Token-Prüfung', url, { method: 'GET', headers: { Authorization: `Bearer ${inspector.reveal()}`, 'User-Agent': AGENT_USER_AGENT } });
    const data = asRecord(asRecord(reply.json).data);
    return {
      valid: data.is_valid === true,
      type: asString(data.type),
      appId: asString(data.app_id),
      scopes: asArray(data.scopes).map(String),
      expiresAt: typeof data.expires_at === 'number' ? data.expires_at : null,
    };
  }

  /** Lesende Abfrage, die den Zugang für einen Zweck belegt, z. B. „me/adaccounts“. */
  async query(path: string, token: SecretValue): Promise<MetaQueryResult> {
    const reply = await call(this.fetchImpl, 'Meta', 'Prüfabfrage', `${this.base}/${path.replace(/^\//, '')}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token.reveal()}`, 'User-Agent': AGENT_USER_AGENT },
    });
    const body = asRecord(reply.json);
    const error = asRecord(body.error);
    if (body.error) {
      const code = typeof error.code === 'number' ? error.code : null;
      const kind = code === 190 ? 'token' : code === 10 || (code !== null && code >= 200 && code <= 299) ? 'permission' : code === 4 || code === 17 || code === 341 ? 'throttled' : 'other';
      return { ok: false, code, kind, message: (asString(error.message) ?? 'unbekannter Fehler').slice(0, 300) };
    }
    if (reply.status >= 400) return { ok: false, code: null, kind: 'other', message: `HTTP ${reply.status}` };
    return { ok: true, count: Array.isArray(body.data) ? body.data.length : null };
  }
}

export const META_DASHBOARD = { systemUsers: 'https://business.facebook.com/settings/system-users' };
