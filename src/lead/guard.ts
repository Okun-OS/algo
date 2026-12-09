/**
 * Zahlungsgrenze. Der Agent darf keine Zahlung, Bestellung oder kostenpflichtigen Tarifwechsel
 * auslösen. Diese Prüfungen greifen vor jedem Klick des Agenten und zusätzlich auf Netzwerkebene;
 * sie sind bewusst großzügig: Im Zweifel wird übergeben.
 */
export interface Offer {
  amount: number;
  /** Währung wie angezeigt (Kürzel oder Zeichen). */
  currency: string;
  interval: string | null;
}

export interface PaymentFinding {
  /** Beschriftung oder Ziel des Bedienelements bzw. der Anfrage. */
  action: string;
  offer: Offer | null;
  url: string;
}

export class PaymentBoundaryError extends Error {
  constructor(readonly finding: PaymentFinding) {
    super(`Zahlungsgrenze erreicht: ${finding.action}`);
    this.name = 'PaymentBoundaryError';
  }
}

const PAY_WORDS =
  /\b(pay(?: now)?|buy|purchase|subscribe|upgrade|checkout|order now|place order|book now|start (?:plan|subscription|trial)|confirm (?:payment|purchase|order|subscription|upgrade)|add payment|change plan|kaufen|bestellen|buchen|abonnieren|bezahlen|zahlungspflichtig|kostenpflichtig|upgraden|tarif (?:wechseln|ändern|buchen)|plan (?:wechseln|ändern))\b/i;

const PAY_PATH = /\/(checkout|subscribe|subscriptions?|purchase|payments?|billing\/(?:upgrade|change|subscribe|checkout)|plans?\/(?:upgrade|change|select|subscribe)|upgrade|orders?)(?:[/?#]|$)/i;

const PAY_HOSTS = /(^|\.)(stripe\.com|paypal\.com|paddle\.com|braintreegateway\.com|adyen\.com|mollie\.com|klarna\.com|gocardless\.com|chargebee\.com|recurly\.com|lemonsqueezy\.com|fastspring\.com)$/i;

/** Beschriftung, Ziel oder Formularadresse eines Bedienelements deuten auf eine Zahlung hin. */
export function isPaymentControl(control: { text: string; href?: string | null; formAction?: string | null }): boolean {
  if (PAY_WORDS.test(control.text)) return true;
  for (const target of [control.href, control.formAction]) {
    if (!target) continue;
    try {
      const u = new URL(target, 'https://x.invalid');
      if (PAY_PATH.test(u.pathname) || PAY_HOSTS.test(u.hostname)) return true;
    } catch {
      /* keine Adresse */
    }
  }
  return false;
}

/** Schreibende Anfrage an einen Zahlungsdienst oder einen Bestell-/Tarifendpunkt. */
export function isPaymentRequest(method: string, url: string): boolean {
  if (method.toUpperCase() === 'GET' || method.toUpperCase() === 'HEAD' || method.toUpperCase() === 'OPTIONS') return false;
  try {
    const u = new URL(url);
    return PAY_HOSTS.test(u.hostname) || PAY_PATH.test(u.pathname);
  } catch {
    return false;
  }
}

const CUR = String.raw`(?:[$€£]|USD|EUR|GBP|CHF)`;
const AMT = String.raw`\d{1,3}(?:[.,  ]\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?`;
const PRICE = new RegExp(String.raw`(?:(?<c1>${CUR})\s?(?<a1>${AMT}))|(?:(?<a2>${AMT})\s?(?<c2>${CUR}))`, 'i');
const INTERVALS: [RegExp, string][] = [
  [/(?:\/|per|pro|je|a)\s*(?:month|mo\b|monat)|monthly|monatlich/i, 'monatlich'],
  [/(?:\/|per|pro|je|a)\s*(?:year|yr\b|jahr)|yearly|annual(?:ly)?|jährlich/i, 'jährlich'],
  [/(?:\/|per|pro|je)\s*(?:week|woche)|weekly|wöchentlich/i, 'wöchentlich'],
  [/one[- ]time|einmalig/i, 'einmalig'],
];

function parseAmount(raw: string): number {
  const cleaned = raw.replace(/[  ]/g, '');
  const lastSep = Math.max(cleaned.lastIndexOf(','), cleaned.lastIndexOf('.'));
  // Ein Trennzeichen mit genau drei Folgeziffern ist ein Tausendertrenner, sonst der Dezimaltrenner.
  if (lastSep === -1) return Number(cleaned);
  const decimals = cleaned.length - lastSep - 1;
  if (decimals === 3) return Number(cleaned.replace(/[.,]/g, ''));
  return Number(`${cleaned.slice(0, lastSep).replace(/[.,]/g, '')}.${cleaned.slice(lastSep + 1)}`);
}

/** Liest Preis, Währung und Abrechnungsintervall aus sichtbarem Text, soweit angegeben. */
export function parseOffer(text: string): Offer | null {
  const flat = text.replace(/\s+/g, ' ');
  const m = PRICE.exec(flat);
  if (!m?.groups) return null;
  const amount = parseAmount((m.groups.a1 ?? m.groups.a2)!);
  if (!Number.isFinite(amount)) return null;
  const currency = (m.groups.c1 ?? m.groups.c2)!.toUpperCase();
  const tail = flat.slice(m.index + m[0].length, m.index + m[0].length + 40);
  const interval = INTERVALS.find(([re]) => re.test(tail))?.[1] ?? null;
  return { amount, currency, interval };
}

export function describeOffer(offer: Offer | null): string {
  if (!offer) return 'Preis nicht sichtbar';
  return `${offer.amount.toLocaleString('de-DE', { minimumFractionDigits: offer.amount % 1 ? 2 : 0 })} ${offer.currency}${offer.interval ? ` ${offer.interval}` : ''}`;
}
