import { describe, expect, it } from 'vitest';
import { extractFeatures, parseAmount, parsePrice, priceSignature } from '../../src/radar/extract.js';
import { htmlToText } from '../../src/radar/text.js';
import { ruleset } from '../helpers/radar.js';

describe('regelbasierte Extraktion', () => {
  it('erkennt Merkmale mit wörtlichem Beleg', async () => {
    const text = 'Unsere Leistungen\nWir bieten KI-Beratung für den Mittelstand und entwickeln Chatbots für den Kundenservice.';
    const found = extractFeatures(text, await ruleset());
    const keys = found.map((f) => f.featureKey);
    expect(keys).toContain('ki-beratung');
    expect(keys).toContain('ki-chatbot');
    const chatbot = found.find((f) => f.featureKey === 'ki-chatbot')!;
    expect(chatbot.evidence).toContain('Chatbots');
    expect(text).toContain(chatbot.evidence.replace(/^…|…$/g, '').trim());
  });

  it('trifft nur ganze Begriffe, keine Wortteile', async () => {
    const found = extractFeatures('Unsere Fotografen fotografieren Tragwerke und Grafiken im Vertragswesen.', await ruleset());
    expect(found.map((f) => f.featureKey)).not.toContain('rag-wissenssuche');
  });

  it('ist deterministisch', async () => {
    const text = 'Low-Code, Machine Learning und Prozessautomatisierung ab 1.200 € pro Monat.';
    const rs = await ruleset();
    expect(extractFeatures(text, rs)).toEqual(extractFeatures(text, rs));
  });

  it('liest öffentliche Preise als Wert mit Einheit', async () => {
    const found = extractFeatures('Paket Start: ab 1.200 € pro Monat. Paket Profi: 4.900,50 EUR pro Monat.', await ruleset());
    const price = found.find((f) => f.featureKey === 'preis-oeffentlich');
    expect(price?.value?.preise.map((p) => p.betrag)).toEqual([1200, 4900.5]);
    expect(price?.value?.preise[0]?.einheit).toBe('Monat');
    expect(priceSignature(price?.value)).toBe('1200 EUR/Monat; 4900.5 EUR/Monat');
  });
});

describe('Zahlen und Preise', () => {
  it('deutet deutsche und englische Schreibweisen', () => {
    expect(parseAmount('1.200')).toBe(1200);
    expect(parseAmount('1,200')).toBe(1200);
    expect(parseAmount('1.200,50')).toBe(1200.5);
    expect(parseAmount('1,200.50')).toBe(1200.5);
    expect(parseAmount('99,90')).toBe(99.9);
    expect(parseAmount('12 500')).toBe(12500);
  });

  it('verlangt eine Währung', () => {
    expect(parsePrice('ab 500 Nutzern')).toBeNull();
    expect(parsePrice('CHF 150 pro Stunde')).toMatchObject({ betrag: 150, waehrung: 'CHF', einheit: 'Stunde' });
  });
});

describe('Text aus HTML', () => {
  it('ignoriert Skripte und unsichtbare Inhalte', () => {
    const page = htmlToText('<html><head><title> Titel </title><script>var x = "Chatbot";</script></head><body><h1>Angebot</h1><p hidden>Chatbot</p><p>Sichtbar</p></body></html>');
    expect(page.title).toBe('Titel');
    expect(page.text).toBe('Angebot\nSichtbar');
  });

  it('bildet denselben Fingerabdruck bei reiner Auszeichnungsänderung', () => {
    const a = htmlToText('<body><div class="a"><p>Chatbots   für   Service</p></div></body>');
    const b = htmlToText('<body><section id="x"><p>Chatbots für Service</p></section></body>');
    expect(a.contentHash).toBe(b.contentHash);
    expect(htmlToText('<body><p>Chatbots für Vertrieb</p></body>').contentHash).not.toBe(a.contentHash);
  });

  it('trennt Begriffe benachbarter Blöcke', () => {
    expect(htmlToText('<body><li>Low</li><li>Code</li></body>').text).toBe('Low\nCode');
  });
});
