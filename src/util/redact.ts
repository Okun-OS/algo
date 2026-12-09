import { inspect } from 'node:util';

const MASK = '[geheim]';

/**
 * Sammelt bekannte Geheimniswerte und entfernt sie aus beliebigem Text. Dient als
 * zweite Verteidigungslinie: Geheimnisse sollen gar nicht erst in Protokolle,
 * Berichte oder Modellkontext gelangen (siehe SecretValue); falls doch, werden sie
 * hier vor der Ausgabe geschwärzt.
 */
export class Redactor {
  private values = new Set<string>();

  register(value: string): void {
    if (value.length >= 6) this.values.add(value);
  }

  redact(text: string): string {
    let out = text;
    for (const v of this.values) {
      if (out.includes(v)) out = out.split(v).join(MASK);
    }
    return redactPatterns(out);
  }
}

/** Muster verbreiteter Schlüsselformate; greift auch für Werte, die nie registriert wurden. */
const SECRET_PATTERNS: RegExp[] = [
  /\bre_[A-Za-z0-9_]{16,}\b/g, // Resend
  /\bEAA[A-Za-z0-9]{30,}\b/g, // Meta
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g, // Anthropic
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, // GitHub
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, // Stripe
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, // JWT
  /(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s]+(@)/g,
];

export function redactPatterns(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (_m, a?: string, b?: string) =>
      typeof a === 'string' && typeof b === 'string' ? `${a}${MASK}${b}` : MASK,
    );
  }
  return out;
}

export const globalRedactor = new Redactor();

/**
 * Hülle für einen Geheimniswert. Der Wert erscheint weder in String-Umwandlungen noch
 * in JSON oder Inspektionsausgaben; nur reveal() gibt ihn heraus – ausschließlich an
 * der Stelle, an der er an den Zieldienst übertragen wird.
 */
export class SecretValue {
  readonly #value: string;

  constructor(value: string, register = true) {
    this.#value = value;
    if (register) globalRedactor.register(value);
  }

  /**
   * Hülle für Werte, die nicht geheim sein müssen (z. B. Konfigurationswerte neben Geheimnissen):
   * vor versehentlicher Ausgabe geschützt, aber ohne Eintrag in der Schwärzungsliste, damit
   * gewöhnliche Wörter in Protokollen lesbar bleiben.
   */
  static unregistered(value: string): SecretValue {
    return new SecretValue(value, false);
  }

  reveal(): string {
    return this.#value;
  }

  get length(): number {
    return this.#value.length;
  }

  toString(): string {
    return MASK;
  }

  toJSON(): string {
    return MASK;
  }

  [inspect.custom](): string {
    return MASK;
  }
}
