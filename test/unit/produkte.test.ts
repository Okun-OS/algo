import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { type Product, parseProduct, variablesFor } from '../../src/lead/products.js';

/* Produktbeschreibungen (Spezifikation §8): Projektvariablen können je Umgebung eigene Werte haben. */

const BASE = `schluessel: beispiel
name: Beispiel
repository: okun/beispiel
verantwortlich: Prüfperson
hosting: { anbieter: railway }
umgebungen:
  acceptance: {}
  production: {}
`;

describe('Produktbeschreibung', () => {
  it('erlaubt denselben Variablennamen mit eigenem Wert je Umgebung', () => {
    const spec = parseProduct(`${BASE}variablen:
  - { name: BETRIEBSART, quelle: wert, wert: abnahme, umgebungen: [acceptance] }
  - { name: BETRIEBSART, quelle: wert, wert: produktion, umgebungen: [production] }
  - { name: SPRACHE, quelle: wert, wert: de }
`);
    const product = { spec } as Product;
    expect(variablesFor(product, 'acceptance').map((v) => `${v.name}=${v.wert}`)).toEqual(['BETRIEBSART=abnahme', 'SPRACHE=de']);
    expect(variablesFor(product, 'production').map((v) => `${v.name}=${v.wert}`)).toEqual(['BETRIEBSART=produktion', 'SPRACHE=de']);
  });

  it('weist zwei Werte derselben Variable für dieselbe Umgebung zurück', () => {
    expect(() =>
      parseProduct(`${BASE}variablen:
  - { name: BETRIEBSART, quelle: wert, wert: abnahme }
  - { name: BETRIEBSART, quelle: wert, wert: produktion, umgebungen: [production] }
`),
    ).toThrow('Variable BETRIEBSART ist für die Umgebung Produktion mehrfach beschrieben.');
    expect(() => parseProduct(`${BASE}variablen:\n  - { name: A, quelle: ablage }\n  - { name: A, quelle: ablage }\n`)).toThrow('Variable A ist für die Umgebung Abnahme mehrfach beschrieben.');
  });

  it('verlangt zu jedem angebundenen Dienst die Variable, in der sein Zugang steht', () => {
    expect(() => parseProduct(`${BASE}integrationen:\n  - { art: resend, zweck: Versand, variable: RESEND_API_KEY, absender: 'Test <test@beispiel.test>' }\n`)).toThrow('Integration resend (Versand): Variable RESEND_API_KEY fehlt unter „variablen“.');
    expect(() => parseProduct(`${BASE}variablen:\n  - { name: OHNE_WERT, quelle: wert }\n`)).toThrow(/quelle „wert“ braucht wert/);
  });

  it('die vorgeschlagene Beschreibung von OKUN Intelligence ist gültig und trennt Abnahme und Produktion', async () => {
    const spec = parseProduct(await readFile(new URL('../../produkte/okun-intelligence.yaml', import.meta.url), 'utf8'));
    expect(spec.schluessel).toBe('okun-intelligence');
    const product = { spec } as Product;
    const value = (env: 'acceptance' | 'production', name: string) => variablesFor(product, env).find((v) => v.name === name)?.wert;
    expect(value('acceptance', 'OKUN_ENV')).toBe('acceptance');
    expect(value('production', 'OKUN_ENV')).toBe('production');
    // Nachgebildete Anbieter gibt es nur in der Abnahmeumgebung.
    expect(value('acceptance', 'OKUN_SIMULATION')).toBe('1');
    expect(variablesFor(product, 'production').some((v) => v.name === 'OKUN_SIMULATION')).toBe(false);
    expect(spec.funktionstest!.schritte.length).toBeGreaterThan(1);
  });
});
