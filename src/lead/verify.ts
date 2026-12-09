import { globalRedactor, type SecretValue } from '../util/redact.js';
import { type FunctionalStep } from './products.js';

export interface CheckResult {
  name: string;
  ok: boolean;
  erwartet: string;
  tatsaechlich: string;
  dauer_ms: number;
}

function cause(err: unknown): string {
  const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  if (e.name === 'TimeoutError') return 'Zeitüberschreitung';
  return e.cause?.code ?? e.cause?.message ?? e.message ?? 'unbekannter Fehler';
}

const excerpt = (text: string) => globalRedactor.redact(text.replace(/\s+/g, ' ').trim()).slice(0, 200);

/** HTTPS-Prüfung: Die Adresse muss über HTTPS mit gültigem Zertifikat erreichbar sein. */
export async function checkHttps(fetchImpl: typeof fetch, baseUrl: string): Promise<CheckResult> {
  const started = Date.now();
  const erwartet = 'über HTTPS mit gültigem Zertifikat erreichbar, kein Serverfehler';
  if (!baseUrl.startsWith('https://')) return { name: 'HTTPS', ok: false, erwartet, tatsaechlich: 'Die Adresse verwendet kein HTTPS.', dauer_ms: 0 };
  try {
    const res = await fetchImpl(baseUrl, { redirect: 'manual', signal: AbortSignal.timeout(20_000) });
    await res.arrayBuffer().catch(() => undefined);
    return { name: 'HTTPS', ok: res.status < 500, erwartet, tatsaechlich: `HTTP ${res.status}`, dauer_ms: Date.now() - started };
  } catch (err) {
    return { name: 'HTTPS', ok: false, erwartet, tatsaechlich: `nicht erreichbar oder Zertifikat ungültig (${cause(err)})`, dauer_ms: Date.now() - started };
  }
}

/** Die ausgelieferte Version muss dem erwarteten Commit entsprechen. */
export async function checkVersion(fetchImpl: typeof fetch, baseUrl: string, path: string, commit: string): Promise<CheckResult> {
  const started = Date.now();
  const erwartet = `Version ${commit.slice(0, 12)}`;
  try {
    const res = await fetchImpl(new URL(path, baseUrl), { signal: AbortSignal.timeout(20_000) });
    const body = (await res.json().catch(() => ({}))) as { version?: unknown };
    const version = typeof body.version === 'string' ? body.version : '';
    const ok = res.status === 200 && version !== '' && (commit.startsWith(version) || version.startsWith(commit));
    return { name: 'Ausgelieferte Version', ok, erwartet, tatsaechlich: version ? `Version ${version.slice(0, 12)}` : `HTTP ${res.status}, keine Versionsangabe`, dauer_ms: Date.now() - started };
  } catch (err) {
    return { name: 'Ausgelieferte Version', ok: false, erwartet, tatsaechlich: cause(err), dauer_ms: Date.now() - started };
  }
}

function lookup(value: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, key) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[key] : undefined), value);
}

/** Fachlicher Testfall des Produkts: Abfolge von Aufrufen mit erwartetem Ergebnis. */
export async function runFunctionalTest(
  fetchImpl: typeof fetch,
  baseUrl: string,
  steps: FunctionalStep[],
  secret: (name: string) => Promise<SecretValue | null>,
): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  for (const step of steps) {
    const started = Date.now();
    const parts: string[] = [];
    if (step.erwartet.status !== undefined) parts.push(`HTTP ${step.erwartet.status}`);
    if (step.erwartet.enthaelt) parts.push(`enthält „${step.erwartet.enthaelt}“`);
    for (const [k, v] of Object.entries(step.erwartet.json ?? {})) parts.push(`${k} = ${JSON.stringify(v)}`);
    const erwartet = parts.join(', ') || 'Antwort ohne Serverfehler';
    const name = `Funktionstest: ${step.name}`;
    try {
      const headers: Record<string, string> = { ...(step.kopfzeilen ?? {}) };
      let missing: string | null = null;
      for (const [header, variable] of Object.entries(step.kopfzeilen_aus_ablage ?? {})) {
        const value = await secret(variable);
        if (!value) missing = variable;
        else headers[header] = value.reveal();
      }
      if (missing) {
        out.push({ name, ok: false, erwartet, tatsaechlich: `Wert für ${missing} fehlt in der geschützten Ablage.`, dauer_ms: 0 });
        continue;
      }
      if (step.json !== undefined) headers['Content-Type'] = 'application/json';
      const res = await fetchImpl(new URL(step.pfad, baseUrl), {
        method: step.methode,
        headers,
        body: step.json !== undefined ? JSON.stringify(step.json) : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
      });
      const text = await res.text();
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      const failures: string[] = [];
      if (step.erwartet.status !== undefined ? res.status !== step.erwartet.status : res.status >= 500) failures.push(`HTTP ${res.status}`);
      if (step.erwartet.enthaelt && !text.includes(step.erwartet.enthaelt)) failures.push(`„${step.erwartet.enthaelt}“ fehlt`);
      for (const [k, v] of Object.entries(step.erwartet.json ?? {})) {
        const actual = lookup(json, k);
        if (JSON.stringify(actual) !== JSON.stringify(v)) failures.push(`${k} = ${actual === undefined ? 'nicht vorhanden' : JSON.stringify(actual)}`);
      }
      out.push({
        name,
        ok: failures.length === 0,
        erwartet,
        tatsaechlich: failures.length === 0 ? `HTTP ${res.status}` : `${failures.join(', ')} · Antwort: ${excerpt(text)}`,
        dauer_ms: Date.now() - started,
      });
    } catch (err) {
      out.push({ name, ok: false, erwartet, tatsaechlich: `Aufruf fehlgeschlagen (${cause(err)})`, dauer_ms: Date.now() - started });
    }
  }
  return out;
}
