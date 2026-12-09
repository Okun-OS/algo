import { ProviderError } from './types.js';

export interface HttpReply {
  status: number;
  headers: Headers;
  text: string;
  json: unknown;
}

export const AGENT_USER_AGENT = 'okun-leitagent/0.1';

/**
 * Gemeinsamer HTTP-Aufruf der Anbieter-Adapter: Zeitlimit, begrenzte Antwortgröße, tolerantes JSON.
 * Fehlertexte nennen Anbieter und Vorgang, aber weder Adresse noch Kopfzeilen (dort stehen Zugangsdaten).
 */
export async function call(
  fetchImpl: typeof fetch,
  provider: string,
  operation: string,
  url: string,
  init: RequestInit & { timeoutMs?: number },
): Promise<HttpReply> {
  const { timeoutMs = 30_000, ...rest } = init;
  let res: Response;
  try {
    res = await fetchImpl(url, { ...rest, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
  } catch (err) {
    const reason = err instanceof Error && err.name === 'TimeoutError' ? 'Zeitüberschreitung' : 'keine Verbindung';
    throw new ProviderError(provider, 'unavailable', `${provider}: ${operation} nicht möglich (${reason}).`, 30);
  }
  const text = (await res.text()).slice(0, 2_000_000);
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  if (res.status === 429) {
    const retry = Number(res.headers.get('retry-after'));
    throw new ProviderError(provider, 'rate_limit', `${provider}: Anfragelimit erreicht (${operation}).`, Number.isFinite(retry) && retry > 0 ? Math.min(retry, 3600) : 60);
  }
  if (res.status >= 500) throw new ProviderError(provider, 'unavailable', `${provider}: ${operation} vorübergehend nicht verfügbar (HTTP ${res.status}).`, 60);
  return { status: res.status, headers: res.headers, text, json };
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}
