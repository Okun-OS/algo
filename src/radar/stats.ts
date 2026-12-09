import { round } from '../util/canonical.js';

const Z95 = 1.959963984540054;

/** Wilson-Intervall (95 %) für einen Anteil; auch bei kleinen Fallzahlen und Randwerten stabil. */
export function wilson(successes: number, n: number): [number, number] | null {
  if (n <= 0) return null;
  const p = successes / n;
  const z2 = Z95 * Z95;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (Z95 * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return [round(Math.max(0, center - half)), round(Math.min(1, center + half))];
}

/** Halbe Intervallbreite im ungünstigsten Fall p = 0,5 – Grundlage der vorgeschlagenen Mindestwerte. */
export function worstCaseHalfWidth(n: number): number {
  const iv = wilson(n / 2, n);
  return iv ? round((iv[1] - iv[0]) / 2) : 1;
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

const MS_PER_DAY = 86_400_000;
export const DAYS_PER_MONTH = 30.4375;

export function daysBetween(fromIso: string, toIso: string): number {
  return (Date.parse(toIso) - Date.parse(fromIso)) / MS_PER_DAY;
}

export function monthsBetween(fromIso: string, toIso: string): number {
  return daysBetween(fromIso, toIso) / DAYS_PER_MONTH;
}

export function addDays(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * MS_PER_DAY).toISOString();
}
