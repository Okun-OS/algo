import { SecretValue } from '../../util/redact.js';
import { AGENT_USER_AGENT, asArray, asRecord, asString, call } from './http.js';
import { ProviderError } from './types.js';

export type ResendAccess = 'full_access' | 'sending_access' | 'invalid';

/** Resend über die offizielle REST-Schnittstelle. Abrechnung und Tarif sind nicht Teil des Adapters. */
export class ResendClient {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;

  constructor(private readonly opts: { apiKey: SecretValue; fetchImpl?: typeof fetch; baseUrl?: string }) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.baseUrl = opts.baseUrl ?? 'https://api.resend.com';
  }

  private async request(operation: string, method: string, path: string, body?: unknown, extra: Record<string, string> = {}) {
    const reply = await call(this.fetchImpl, 'Resend', operation, `${this.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.opts.apiKey.reveal()}`, 'User-Agent': AGENT_USER_AGENT, ...(body ? { 'Content-Type': 'application/json' } : {}), ...extra },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: reply.status, body: asRecord(reply.json) };
  }

  private fail(operation: string, status: number, body: Record<string, unknown>): never {
    const name = asString(body.name) ?? '';
    const message = (asString(body.message) ?? `HTTP ${status}`).slice(0, 300);
    const kind =
      name === 'restricted_api_key' || name === 'invalid_permission'
        ? 'permission'
        : name === 'missing_api_key' || name === 'suspended_api_key' || /api key is invalid/i.test(message)
          ? 'auth'
          : name === 'not_found'
            ? 'not_found'
            : /quota/.test(name)
              ? 'plan_limit'
              : 'invalid';
    throw new ProviderError('Resend', kind, `Resend: ${operation} abgelehnt (${message})`);
  }

  /** Ermittelt, welche Rechte der Schlüssel tatsächlich hat (lesende Abfrage, kein Versand). */
  async access(): Promise<ResendAccess> {
    const { status, body } = await this.request('Schlüsselprüfung', 'GET', '/domains');
    if (status === 200) return 'full_access';
    if (asString(body.name) === 'restricted_api_key' && /only send/i.test(asString(body.message) ?? '')) return 'sending_access';
    return 'invalid';
  }

  async listApiKeys(): Promise<{ id: string; name: string }[]> {
    const { status, body } = await this.request('Schlüsselliste', 'GET', '/api-keys');
    if (status !== 200) this.fail('Schlüsselliste', status, body);
    return asArray(body.data).map((k) => ({ id: String(asRecord(k).id), name: String(asRecord(k).name) }));
  }

  /** Der Anbieter zeigt den Wert nur einmal; er verlässt diese Methode ausschließlich als SecretValue. */
  async createApiKey(input: { name: string; permission: 'full_access' | 'sending_access' }): Promise<{ id: string; token: SecretValue }> {
    const { status, body } = await this.request('Schlüssel anlegen', 'POST', '/api-keys', { name: input.name.slice(0, 50), permission: input.permission });
    const token = asString(body.token);
    if (status !== 201 || !token) this.fail('Schlüssel anlegen', status, body);
    return { id: String(body.id), token: new SecretValue(token) };
  }

  async listDomains(): Promise<{ id: string; name: string; status: string }[]> {
    const { status, body } = await this.request('Domainliste', 'GET', '/domains');
    if (status !== 200) this.fail('Domainliste', status, body);
    return asArray(body.data).map((d) => ({ id: String(asRecord(d).id), name: String(asRecord(d).name), status: String(asRecord(d).status) }));
  }

  /** Versand mit Idempotenzschlüssel: Ein wiederholter Aufruf nach einem Neustart sendet nicht doppelt. */
  async sendEmail(input: { from: string; to: string; subject: string; text: string }, idempotencyKey: string): Promise<{ id: string }> {
    const { status, body } = await this.request('Versandtest', 'POST', '/emails', input, { 'Idempotency-Key': idempotencyKey.slice(0, 256) });
    if (status !== 200 || !body.id) this.fail('Versandtest', status, body);
    return { id: String(body.id) };
  }

  async getEmail(id: string): Promise<{ id: string; lastEvent: string | null }> {
    const { status, body } = await this.request('Versandstatus', 'GET', `/emails/${encodeURIComponent(id)}`);
    if (status !== 200) this.fail('Versandstatus', status, body);
    return { id: String(body.id), lastEvent: asString(body.last_event) };
  }
}

export const RESEND_DASHBOARD = { apiKeys: 'https://resend.com/api-keys', domains: 'https://resend.com/domains', billing: 'https://resend.com/settings/billing' };
