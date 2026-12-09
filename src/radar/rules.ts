import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { type Queryable, maybeOne } from '../db.js';
import { sha256 } from '../util/canonical.js';

const status = z.enum(['bestaetigt', 'vorschlag', 'offen']);

const parameter = <T extends z.ZodType>(wert: T) =>
  z.object({ wert, status, begruendung: z.string() }).strict();

const condition = z.record(z.string(), z.array(z.string()).min(1));

export const SOURCE_ROLES = ['home', 'offer', 'pricing', 'product', 'ads', 'profile', 'feed', 'report'] as const;
export type SourceRole = (typeof SOURCE_ROLES)[number];

const feature = z
  .object({
    key: z.string().regex(/^[a-z0-9-]+$/),
    label: z.string(),
    art: z.enum(['leistung', 'preis', 'vertriebsansatz', 'zielgruppe', 'positionierung', 'produktfunktion']),
    pruefbar_auf: z.array(z.enum(SOURCE_ROLES)).min(1),
    begriffe: z.array(z.string()).min(1),
    wert: z.enum(['preise']).optional(),
  })
  .strict();

export const rulesetSchema = z
  .object({
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    titel: z.string(),
    beschreibung: z.string(),
    parameter: z
      .object({
        zeitfenster_tage: parameter(z.number().int().positive()),
        trend_schwelle: parameter(z.number().positive()),
        phase_entstehung_bis: parameter(z.number().min(0).max(1)),
        phase_verbreitet_ab: parameter(z.number().min(0).max(1)),
        rueckgang_faktor: parameter(z.number().min(0).max(1)),
        historie_schritt_tage: parameter(z.number().int().positive()),
        historie_fenster_tage: parameter(z.number().int().positive()),
        historie_jahre: parameter(z.number().int().positive()),
        fenster_kurz_unter_monate: parameter(z.number().positive()),
        fenster_mehrjaehrig_ab_monate: parameter(z.number().positive()),
        verkaufsreife_restanteil: parameter(z.number().min(0).max(1)),
        wirkung_zeitraum_monate: parameter(z.number().int().positive()),
        betrachtungszeitraum_monate: parameter(z.number().int().positive()),
        waehrung: parameter(z.string()),
        kapazitaetseinheit: parameter(z.string()),
        min_db_pro_einheit: parameter(z.number().nullable()),
      })
      .strict(),
    datenbasis: z
      .object({
        verbreitung: z
          .object({
            belastbar_ab_anbietern: z.number().int().positive(),
            eingeschraenkt_ab_anbietern: z.number().int().positive(),
            min_abdeckung: z.number().min(0).max(1),
            status,
            begruendung: z.string(),
          })
          .strict(),
        wirkung: z
          .object({ min_entschiedene_angebote_je_gruppe: z.number().int().positive(), status, begruendung: z.string() })
          .strict(),
        wirtschaftlichkeit: z
          .object({ min_projekte: z.number().int().positive(), status, begruendung: z.string() })
          .strict(),
        vergleichsfaelle: z
          .object({ min_faelle: z.number().int().positive(), status, begruendung: z.string() })
          .strict(),
        quellenausfall: z
          .object({
            gering_bis: z.number().min(0).max(1),
            mittel_bis: z.number().min(0).max(1),
            status,
            begruendung: z.string(),
          })
          .strict(),
      })
      .strict(),
    vergleichsfaelle: z.object({ status, merkmale: z.array(z.string()) }).strict(),
    belegstaerke: z.array(
      z
        .object({
          id: z.string(),
          ergebnis: z.enum(['stark', 'mittel', 'schwach', 'unzureichend']),
          wenn: condition,
        })
        .strict(),
    ),
    entscheidung: z
      .object({
        status,
        regeln: z.array(
          z
            .object({
              id: z.string(),
              ergebnis: z.enum(['jetzt_testen', 'gezielt_vorbereiten', 'ausbauen', 'zurueckstellen', 'nicht_bewertbar']),
              wenn: condition,
              begruendung: z.string(),
            })
            .strict(),
        ),
      })
      .strict(),
    naechster_schritt: z.record(z.string(), z.string()),
    taxonomie: z
      .object({
        version: z.string().regex(/^\d+\.\d+\.\d+$/),
        status,
        hinweis: z.string(),
        merkmale: z.array(feature).min(1),
      })
      .strict(),
  })
  .strict();

export type Ruleset = z.infer<typeof rulesetSchema>;
export type Feature = z.infer<typeof feature>;
export type Decision = Ruleset['entscheidung']['regeln'][number]['ergebnis'];
export type EvidenceStrength = Ruleset['belegstaerke'][number]['ergebnis'];

export interface LoadedRuleset {
  rules: Ruleset;
  body: string;
  contentHash: string;
  /** Kennung des regelbasierten Extraktors; an die Taxonomieversion gebunden. */
  extractor: string;
}

export const RULES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'rules');

export function parseRuleset(body: string): LoadedRuleset {
  const parsed = rulesetSchema.safeParse(parseYaml(body));
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Ungültige Bewertungsregeln:\n${lines.join('\n')}`);
  }
  const rules = parsed.data;
  const keys = new Set<string>();
  for (const f of rules.taxonomie.merkmale) {
    if (keys.has(f.key)) throw new Error(`Merkmal doppelt definiert: ${f.key}`);
    keys.add(f.key);
    for (const term of f.begriffe) compileTerm(term);
  }
  for (const key of rules.vergleichsfaelle.merkmale) {
    if (!keys.has(key)) throw new Error(`Vergleichsfall verweist auf unbekanntes Merkmal: ${key}`);
  }
  const last = rules.entscheidung.regeln.at(-1);
  if (!last || Object.keys(last.wenn).length > 0) {
    throw new Error('Die letzte Entscheidungsregel muss ohne Bedingung als Auffangregel definiert sein.');
  }
  const lastStrength = rules.belegstaerke.at(-1);
  if (!lastStrength || Object.keys(lastStrength.wenn).length > 0) {
    throw new Error('Die letzte Belegstärke-Regel muss ohne Bedingung als Auffangregel definiert sein.');
  }
  return {
    rules,
    body,
    contentHash: sha256(body),
    extractor: `regeln@${rules.taxonomie.version}`,
  };
}

/** Übersetzt einen Taxonomie-Begriff in einen Ausdruck mit unicode-sicheren Wortgrenzen. */
export function compileTerm(term: string): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${term})(?![\\p{L}\\p{N}])`, 'giu');
}

export async function loadRulesetFile(file: string): Promise<LoadedRuleset> {
  return parseRuleset(await readFile(file, 'utf8'));
}

/** Lädt die Regeldatei mit der höchsten Versionsnummer aus dem Regelverzeichnis. */
export async function loadLatestRuleset(dir: string = RULES_DIR): Promise<LoadedRuleset> {
  const files = (await readdir(dir)).filter((f) => /^okun-regeln-\d+\.\d+\.\d+\.yaml$/.test(f));
  if (files.length === 0) throw new Error(`Keine Bewertungsregeln in ${dir}`);
  const versionOf = (f: string) => f.match(/(\d+)\.(\d+)\.(\d+)/)!.slice(1).map(Number) as [number, number, number];
  files.sort((a, b) => {
    const [a1, a2, a3] = versionOf(a);
    const [b1, b2, b3] = versionOf(b);
    return a1 - b1 || a2 - b2 || a3 - b3;
  });
  const loaded = await loadRulesetFile(path.join(dir, files.at(-1)!));
  if (!files.at(-1)!.includes(loaded.rules.version)) {
    throw new Error(`Dateiname und Regelversion stimmen nicht überein: ${files.at(-1)}`);
  }
  return loaded;
}

/**
 * Hinterlegt die Regelversion in der Datenbank. Eine einmal registrierte Version ist
 * unveränderlich: derselbe Versionsname mit anderem Inhalt wird abgewiesen.
 */
export async function registerRuleset(q: Queryable, loaded: LoadedRuleset): Promise<void> {
  const existing = await maybeOne<{ content_hash: string }>(
    q,
    'select content_hash from ruleset where version = $1',
    [loaded.rules.version],
  );
  if (existing) {
    if (existing.content_hash !== loaded.contentHash) {
      throw new Error(
        `Regelversion ${loaded.rules.version} ist bereits mit anderem Inhalt registriert. ` +
          'Änderungen brauchen eine neue Versionsnummer.',
      );
    }
    return;
  }
  await q.query('insert into ruleset (version, content_hash, body) values ($1, $2, $3)', [
    loaded.rules.version,
    loaded.contentHash,
    loaded.body,
  ]);
}

export async function loadRulesetVersion(q: Queryable, version: string): Promise<LoadedRuleset> {
  const row = await maybeOne<{ body: string }>(q, 'select body from ruleset where version = $1', [version]);
  if (!row) throw new Error(`Regelversion ${version} ist nicht registriert.`);
  return parseRuleset(row.body);
}

/** Liste der Parameter, die noch nicht bestätigt sind (führt zu "vorläufig"). */
export function unconfirmedParameters(rules: Ruleset): string[] {
  const out: string[] = [];
  for (const [name, p] of Object.entries(rules.parameter)) {
    if (p.status !== 'bestaetigt') out.push(`parameter.${name}`);
  }
  for (const [name, p] of Object.entries(rules.datenbasis)) {
    if (p.status !== 'bestaetigt') out.push(`datenbasis.${name}`);
  }
  if (rules.vergleichsfaelle.status !== 'bestaetigt') out.push('vergleichsfaelle');
  if (rules.entscheidung.status !== 'bestaetigt') out.push('entscheidung');
  if (rules.taxonomie.status !== 'bestaetigt') out.push('taxonomie');
  return out;
}
