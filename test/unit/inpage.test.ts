import { type Browser, chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inPage } from '../../src/util/inpage.js';

/* Funktionen, die im Browser der geprüften Seite laufen, werden als Quelltext übertragen. Im Entwicklungsbetrieb
 * (tsx) umhüllt der Übersetzer benannte innere Funktionen mit einem Helfer, den es in der Seite nicht gibt. Ohne
 * Vorkehrung scheitern dann alle Seitenprüfungen – unbemerkt, wenn der Aufrufer den Fehler abfängt. */

describe('Funktionen für die Ausführung in der Seite', () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch();
  });
  afterAll(() => browser.close());

  // So sieht eine Funktion aus, nachdem der Übersetzer des Entwicklungsbetriebs sie bearbeitet hat.
  // eslint-disable-next-line @typescript-eslint/no-implied-eval, no-new-func
  const translated = new Function('return function probe(a) { const double = __name((x) => x * 2, "double"); return double(a) + document.querySelectorAll("p").length; }')() as (a: number) => number;

  it('laufen auch dann, wenn der Übersetzer Hilfsaufrufe eingefügt hat', async () => {
    const page = await browser.newPage();
    await page.setContent('<p>eins</p><p>zwei</p>');
    await expect(page.evaluate(translated, 20)).rejects.toThrow(/__name is not defined/);
    expect(await page.evaluate(inPage(translated), 20)).toBe(42);
    await page.close();
  });

  it('reichen Argumente und Rückgabewerte unverändert durch – auch für Elemente', async () => {
    const page = await browser.newPage();
    await page.setContent('<button id="los" data-art="haupt">Los</button>');
    const describe = inPage((el: Element, suffix: string) => ({ text: `${el.textContent}${suffix}`, art: (el as HTMLElement).dataset.art ?? null }));
    expect(await page.locator('#los').evaluate(describe, '!')).toEqual({ text: 'Los!', art: 'haupt' });
    expect(await page.evaluate(inPage(() => null))).toBeNull();
    await page.close();
  });
});
