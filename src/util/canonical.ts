import { createHash } from 'node:crypto';

/**
 * Kanonische JSON-Darstellung: Objektschlüssel sortiert, Datumswerte als ISO-Zeichenkette,
 * undefined entfällt. Gleiche Eingaben ergeben byte-identische Ausgaben – Grundlage für
 * Eingabe- und Ergebnis-Fingerabdrücke reproduzierbarer Bewertungen.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value));
}

function normalize(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Nicht-endliche Zahl in kanonischem JSON');
    return value;
  }
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = normalize(v);
    }
    return out;
  }
  return value;
}

export function sha256(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function digest(value: unknown): string {
  return sha256(canonicalJson(value));
}

/** Rundet auf feste Nachkommastellen, damit Ergebnisse stabil vergleichbar bleiben. */
export function round(value: number, digits = 4): number {
  const f = 10 ** digits;
  return Math.round((value + Number.EPSILON) * f) / f;
}
