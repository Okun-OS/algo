import * as cheerio from 'cheerio';
import { sha256 } from '../util/canonical.js';

export interface PageText {
  title: string | null;
  description: string | null;
  text: string;
  contentHash: string;
  /** Vom Seitenbetreiber gesetzte Vorbehalte gegen maschinelle Auswertung (meta robots). */
  robotsMeta: string | null;
}

const DROP = 'script, style, noscript, template, svg, canvas, iframe, object, embed, head > link, [hidden], [aria-hidden="true"]';
const BLOCK =
  'address, article, aside, blockquote, br, dd, details, div, dl, dt, fieldset, figcaption, figure, footer, form, ' +
  'h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, summary, table, td, th, tr, ul, option, button';

/**
 * Wandelt HTML in sichtbaren Fließtext um. Der Inhalts-Fingerabdruck wird über den
 * normalisierten Text gebildet, damit reine Auszeichnungsänderungen keine neue
 * Inhaltsversion erzeugen.
 */
export function htmlToText(html: string): PageText {
  const $ = cheerio.load(html);
  const title = clean($('head > title').first().text()) || null;
  const description = clean($('meta[name="description"]').attr('content') ?? '') || null;
  const robotsMeta = clean($('meta[name="robots"]').attr('content') ?? '') || null;
  $(DROP).remove();
  // Zeilenumbrüche an Blockgrenzen, damit Begriffe benachbarter Elemente nicht verschmelzen.
  $(BLOCK).each((_, el) => {
    $(el).append('\n');
    $(el).prepend('\n');
  });
  $('img[alt]').each((_, el) => {
    const alt = $(el).attr('alt');
    if (alt) $(el).replaceWith(` ${alt} `);
  });
  const text = normalizeText($('body').text() || $.root().text());
  return { title, description, text, contentHash: sha256(text), robotsMeta };
}

export function normalizeText(raw: string): string {
  return raw
    .replace(/­/g, '') // weiche Trennzeichen
    .replace(/[​-‍﻿]/g, '')
    .replace(/[\t\f\v  -   　 ]+/g, ' ')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n')
    .normalize('NFC');
}

function clean(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}
