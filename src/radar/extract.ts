import { type Feature, type LoadedRuleset, compileTerm } from './rules.js';

export interface PriceValue {
  betrag: number;
  waehrung: string;
  einheit: string | null;
  text: string;
}

export interface ExtractedFeature {
  featureKey: string;
  /** Wörtlicher Ausschnitt aus dem Schnappschuss, der die Nennung belegt. */
  evidence: string;
  value: { preise: PriceValue[] } | null;
}

interface CompiledFeature {
  feature: Feature;
  terms: RegExp[];
}

const compiledCache = new WeakMap<LoadedRuleset, CompiledFeature[]>();

function compiled(ruleset: LoadedRuleset): CompiledFeature[] {
  let c = compiledCache.get(ruleset);
  if (!c) {
    c = ruleset.rules.taxonomie.merkmale.map((feature) => ({
      feature,
      terms: feature.begriffe.map(compileTerm),
    }));
    compiledCache.set(ruleset, c);
  }
  return c;
}

/**
 * Regelbasierte, deterministische Extraktion: gleiche Texte und gleiche Taxonomieversion
 * ergeben stets dieselben Merkmale. Erkannt werden Nennungen; jede Nennung trägt den
 * wörtlichen Textausschnitt als Beleg.
 */
export function extractFeatures(text: string, ruleset: LoadedRuleset): ExtractedFeature[] {
  const out: ExtractedFeature[] = [];
  for (const { feature, terms } of compiled(ruleset)) {
    let first: { index: number; length: number } | undefined;
    const prices: PriceValue[] = [];
    for (const re of terms) {
      re.lastIndex = 0;
      for (const m of text.matchAll(re)) {
        if (!first || m.index < first.index) first = { index: m.index, length: m[0].length };
        if (feature.wert === 'preise') {
          const price = parsePrice(m[0]);
          if (price) prices.push(price);
        } else {
          break;
        }
      }
    }
    if (!first) continue;
    if (feature.wert === 'preise') {
      const unique = dedupePrices(prices);
      if (unique.length === 0) continue;
      out.push({ featureKey: feature.key, evidence: snippet(text, first.index, first.length), value: { preise: unique } });
    } else {
      out.push({ featureKey: feature.key, evidence: snippet(text, first.index, first.length), value: null });
    }
  }
  return out.sort((a, b) => a.featureKey.localeCompare(b.featureKey));
}

/** Ausschnitt um die Fundstelle, an Wortgrenzen gekürzt; bleibt wörtlich im Text auffindbar. */
export function snippet(text: string, index: number, length: number, radius = 110): string {
  let start = Math.max(0, index - radius);
  let end = Math.min(text.length, index + length + radius);
  const lineStart = text.lastIndexOf('\n', index);
  const lineEnd = text.indexOf('\n', index + length);
  if (lineStart >= start) start = lineStart + 1;
  if (lineEnd !== -1 && lineEnd <= end) end = lineEnd;
  if (start > 0 && text[start - 1] !== '\n') {
    const space = text.indexOf(' ', start);
    if (space !== -1 && space < index) start = space + 1;
  }
  if (end < text.length && text[end] !== '\n') {
    const space = text.lastIndexOf(' ', end);
    if (space > index + length) end = space;
  }
  return text.slice(start, end).trim();
}

const UNIT_WORDS: Record<string, string> = {
  monat: 'Monat',
  month: 'Monat',
  tag: 'Tag',
  day: 'Tag',
  stunde: 'Stunde',
  hour: 'Stunde',
  nutzer: 'Nutzer',
  user: 'Nutzer',
  jahr: 'Jahr',
  year: 'Jahr',
  projekt: 'Projekt',
};

export function parsePrice(raw: string): PriceValue | null {
  const currencyMatch = raw.match(/€|EUR|Euro|CHF/i);
  const numberMatch = raw.match(/\d{1,3}(?:[.,\s]\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?/);
  if (!currencyMatch || !numberMatch) return null;
  const betrag = parseAmount(numberMatch[0]);
  if (betrag === null || betrag <= 0) return null;
  const cur = currencyMatch[0].toUpperCase();
  const waehrung = cur === 'CHF' ? 'CHF' : 'EUR';
  const unitMatch = raw.toLowerCase().match(/(?:pro|je|\/|per)\s?(monat|tag|stunde|nutzer|user|jahr|projekt|month|day|hour|year)/);
  const einheit = unitMatch ? (UNIT_WORDS[unitMatch[1]!] ?? null) : null;
  return { betrag, waehrung, einheit, text: raw.trim() };
}

/** Deutet Zahlen mit deutschem oder englischem Tausender-/Dezimaltrennzeichen. */
export function parseAmount(raw: string): number | null {
  let s = raw.replace(/\s/g, '');
  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  const decimalAt = Math.max(lastComma, lastDot);
  if (decimalAt !== -1) {
    const decimals = s.length - decimalAt - 1;
    const bothKinds = lastComma !== -1 && lastDot !== -1;
    if (decimals === 3 && !bothKinds) {
      s = s.replace(/[.,]/g, ''); // "1.200" oder "1,200": Tausendertrennzeichen
    } else {
      s = s.slice(0, decimalAt).replace(/[.,]/g, '') + '.' + s.slice(decimalAt + 1);
    }
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function dedupePrices(prices: PriceValue[]): PriceValue[] {
  const seen = new Map<string, PriceValue>();
  for (const p of prices) {
    const key = `${p.betrag}|${p.waehrung}|${p.einheit ?? ''}`;
    if (!seen.has(key)) seen.set(key, p);
  }
  return [...seen.values()].sort(
    (a, b) => a.betrag - b.betrag || a.waehrung.localeCompare(b.waehrung) || (a.einheit ?? '').localeCompare(b.einheit ?? ''),
  );
}

/** Vergleichsschlüssel für Preislisten (zur Erkennung von Preisänderungen). */
export function priceSignature(value: { preise: PriceValue[] } | null | undefined): string {
  if (!value) return '';
  return value.preise.map((p) => `${p.betrag} ${p.waehrung}${p.einheit ? `/${p.einheit}` : ''}`).join('; ');
}
