import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

/* Prüfkatalog der Prüfinstanz (§11). Je Ziel (registriertes Produkt) liegt unter qa/<produktschluessel>/:
 *   einstellungen.yaml  Intervalle, Bildschirmgrößen, Browser, Anmeldung, Übergabe an Claude Code
 *   funktionen.yaml     Verzeichnis der unterstützten Funktionen mit Kritikalität
 *   katalog/*.yaml      Prüffälle; jeder Fall belegt mindestens eine Funktion
 * Der Katalog wird mit dem Code gepflegt: Neue oder geänderte Funktionen erhalten im selben Auftrag
 * passende Prüffälle; die Abdeckungsprüfung meldet Funktionen ohne Fall. */

export const QA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'qa');

/** Ziel, dessen Katalog diese Anwendung selbst prüft: Seine Funktionen werden mit den Routen der Oberfläche abgeglichen. */
export const SELF_TARGET = 'okun-intelligence';

export const QA_ENVS = ['local', 'acceptance', 'production'] as const;
export type QaEnv = (typeof QA_ENVS)[number];

const target = z.object({ knopf: z.string().optional(), link: z.string().optional(), text: z.string().optional(), auswahl: z.string().optional() }).strict();
export type Target = z.infer<typeof target>;

const field = z.object({ feld: z.string().optional(), auswahl: z.string().optional(), wert: z.string() }).strict();

const expectation = z.object({ status: z.number().int().optional(), enthaelt: z.string().optional(), json: z.record(z.string(), z.unknown()).optional() }).strict();

/** Ein Schritt ist ein Objekt mit genau einem Schlüssel. */
const step = z.union([
  z.object({ anmelden: z.string() }).strict(),
  z.object({ oeffne: z.string() }).strict(),
  z.object({ klick: target }).strict(),
  z.object({ fuelle: field }).strict(),
  z.object({ waehle: field }).strict(),
  z.object({ haken: z.object({ feld: z.string().optional(), auswahl: z.string().optional(), an: z.boolean().default(true) }).strict() }).strict(),
  z.object({ tippe: z.string() }).strict(),
  z.object({ taste: z.string() }).strict(),
  z.object({ erwarte_text: z.string() }).strict(),
  z.object({ erwarte_kein_text: z.string() }).strict(),
  z.object({ erwarte_sichtbar: target }).strict(),
  z.object({ erwarte_nicht_sichtbar: target }).strict(),
  z.object({ erwarte_url: z.string() }).strict(),
  z.object({ erwarte_status: z.number().int() }).strict(),
  z.object({ warte_auf: z.object({ text: z.string().optional(), auswahl: z.string().optional(), sekunden: z.number().positive().max(300).default(30) }).strict() }).strict(),
  z.object({ merke: z.object({ name: z.string().regex(/^[a-z][a-z0-9_]*$/), aus_url: z.string() }).strict() }).strict(),
  z.object({ aufnahme: z.union([z.string(), z.object({ name: z.string(), maske: z.array(z.string()).default([]) }).strict()]) }).strict(),
  z.object({ anfrage: z.object({ methode: z.enum(['GET', 'POST', 'PUT', 'DELETE']).default('GET'), pfad: z.string().startsWith('/'), kopfzeilen: z.record(z.string(), z.string()).optional(), json: z.unknown().optional() }).strict() }).strict(),
  z.object({ erwarte: expectation }).strict(),
]);
export type Step = z.infer<typeof step>;

const caseSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{2,60}$/),
    titel: z.string().min(3),
    funktionen: z.array(z.string().min(1)).min(1),
    art: z.enum(['browser', 'schnittstelle']).default('browser'),
    /** Rolle des Testkontos, mit dem der Fall angemeldet läuft. */
    konto: z.string().optional(),
    /** Der Fall verändert Daten: läuft nur mit Testkonto (isolierte Testdaten). */
    schreibend: z.boolean().default(false),
    ansichten: z.array(z.string()).optional(),
    umgebungen: z.array(z.enum(QA_ENVS)).optional(),
    /** Teil des Rauchtests; ohne Angabe entscheidet die Kritikalität der Funktionen (1 = Rauchtest). */
    rauchtest: z.boolean().optional(),
    /** Erwartetes Ergebnis in Worten – erscheint im Fehlerbericht an Claude Code. */
    erwartet: z.string().optional(),
    /**
     * Voraussetzung im geprüften System (z. B. „mindestens eine Bewertung liegt vor“): Die Prüfinstanz öffnet die
     * Seite und erwartet das genannte Element. Fehlt es, gilt der Fall mit der Begründung unter „sonst“ als nicht
     * geprüft – nicht als Fehler der Software. So löst ein System ohne Daten keinen Fehlerauftrag aus.
     */
    voraussetzung: z.object({ oeffne: z.string().startsWith('/'), sichtbar: target, sonst: z.string().min(10) }).strict().optional(),
    schritte: z.array(step).min(1),
    /**
     * Läuft nach den Schritten in jedem Fall, auch nach einem Fehler: nimmt Testdaten zurück, die der Fall
     * angelegt hat (z. B. einen offenen Testauftrag). Zählt nicht zum Ergebnis des Falls.
     */
    aufraeumen: z.array(step).default([]),
  })
  .strict();
export type QaCase = z.infer<typeof caseSchema>;

const settingsSchema = z
  .object({
    ziel: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/),
    name: z.string().min(1),
    /** Vorschlag (offen laut §11): Abstand der regelmäßigen Prüfungen der Live-Version. */
    intervalle: z.object({ rauchtest_minuten: z.number().int().min(5).default(60), vollstaendig_stunden: z.number().int().min(1).default(24) }).strict().default({ rauchtest_minuten: 60, vollstaendig_stunden: 24 }),
    /** Vorschlag (offen laut §11): unterstützte Browser. */
    browser: z.array(z.enum(['chromium'])).min(1).default(['chromium']),
    /** Vorschlag (offen laut §11): relevante Bildschirmgrößen. */
    ansichten: z.record(z.string().regex(/^[a-z][a-z0-9_-]*$/), z.object({ breite: z.number().int().min(280).max(3840), hoehe: z.number().int().min(320).max(2160) }).strict()),
    /** Bestätigte Fehler gehen ohne Zwischenschritt als freigegebener Auftrag an Claude Code. */
    direkte_uebergabe: z.boolean().default(true),
    /** Anteil abweichender Bildpunkte, ab dem eine Ansicht als verändert gilt. */
    bildabweichung_max: z.number().min(0).max(1).default(0.002),
    /** Pfad, unter dem das Ziel seine Version nennt (JSON mit „version“). */
    versionspfad: z.string().startsWith('/').optional(),
    /**
     * Anmeldung mit einem Testkonto ($konto.email, $konto.kennwort). Mit „pruefpfad“ (liefert nur angemeldet
     * HTTP 200) meldet sich die Prüfinstanz je Rolle und Lauf einmal an und verwendet die Sitzung weiter.
     */
    anmeldung: z.object({ schritte: z.array(step).min(1), pruefpfad: z.string().startsWith('/').optional() }).strict().optional(),
    /** Verweise, die der Linkprüfung nicht folgen soll (z. B. Abmelden). */
    links_ausnehmen: z.array(z.string()).default([]),
    /** Bereiche, die sich ständig ändern, werden in Referenzansichten abgedeckt. */
    maske: z.array(z.string()).default([]),
  })
  .strict();
export type QaSettings = z.infer<typeof settingsSchema>;

const functionsSchema = z
  .object({
    funktionen: z
      .array(
        z
          .object({
            schluessel: z.string().regex(/^[a-z][a-z0-9_.-]*$/),
            name: z.string().min(1),
            kritikalitaet: z.number().int().min(1).max(3).default(2),
            /** Was der Prüfkatalog an dieser Funktion nicht prüft und warum – erscheint in der Abdeckung als fehlende Testabdeckung. */
            einschraenkung: z.string().min(1).optional(),
            /** Allgemeines Verhalten ohne eigene Route (z. B. Fehlerseiten). */
            ohne_route: z.boolean().default(false),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();
export type QaFunction = z.infer<typeof functionsSchema>['funktionen'][number];

export interface Catalog {
  target: string;
  dir: string;
  settings: QaSettings;
  functions: QaFunction[];
  cases: QaCase[];
}

function issues(file: string, error: z.ZodError): Error {
  return new Error(`Ungültiger Prüfkatalog (${file}):\n${error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')}`);
}

const stepKey = (s: Step): string => Object.keys(s)[0]!;

/** Prüft die innere Stimmigkeit eines Katalogs und liefert ihn zurück. */
export function buildCatalog(target: string, dir: string, settings: QaSettings, functions: QaFunction[], cases: QaCase[]): Catalog {
  const problems: string[] = [];
  if (settings.ziel !== target) problems.push(`einstellungen.yaml nennt das Ziel „${settings.ziel}“, das Verzeichnis heißt „${target}“.`);
  const keys = new Set<string>();
  for (const f of functions) {
    if (keys.has(f.schluessel)) problems.push(`Funktion ${f.schluessel} ist mehrfach beschrieben.`);
    keys.add(f.schluessel);
  }
  const ids = new Set<string>();
  for (const c of cases) {
    if (ids.has(c.id)) problems.push(`Prüffall ${c.id} ist mehrfach beschrieben.`);
    ids.add(c.id);
    for (const f of c.funktionen) if (!keys.has(f)) problems.push(`Prüffall ${c.id}: Funktion ${f} fehlt in funktionen.yaml.`);
    for (const v of c.ansichten ?? []) if (!settings.ansichten[v]) problems.push(`Prüffall ${c.id}: Ansicht ${v} ist in einstellungen.yaml nicht beschrieben.`);
    const kinds = c.schritte.map(stepKey);
    const api = kinds.filter((k) => k === 'anfrage' || k === 'erwarte');
    if (c.art === 'schnittstelle' && api.length !== kinds.length) problems.push(`Prüffall ${c.id}: Schnittstellenfälle bestehen nur aus „anfrage“ und „erwarte“.`);
    if (c.art === 'browser' && api.length > 0) problems.push(`Prüffall ${c.id}: „anfrage“ und „erwarte“ gehören in Fälle der Art „schnittstelle“.`);
    if (c.schreibend && !c.konto) problems.push(`Prüffall ${c.id}: Schreibende Fälle brauchen ein Testkonto („konto“).`);
    if (c.voraussetzung && c.art !== 'browser') problems.push(`Prüffall ${c.id}: „voraussetzung“ gibt es nur für Fälle im Browser.`);
    const tidy = c.aufraeumen.map(stepKey);
    if (tidy.length && c.art !== 'browser') problems.push(`Prüffall ${c.id}: „aufraeumen“ gibt es nur für Fälle im Browser.`);
    if (tidy.some((k) => ['aufnahme', 'anfrage', 'erwarte', 'anmelden'].includes(k))) problems.push(`Prüffall ${c.id}: „aufraeumen“ nimmt Testdaten zurück – ohne Aufnahmen, Anfragen und Kontowechsel.`);
    if ((c.konto || kinds.includes('anmelden')) && !settings.anmeldung) problems.push(`Prüffall ${c.id}: Für die Anmeldung fehlt der Abschnitt „anmeldung“ in einstellungen.yaml.`);
    const shots = c.schritte.flatMap((s) => ('aufnahme' in s ? [typeof s.aufnahme === 'string' ? s.aufnahme : s.aufnahme.name] : []));
    for (const s of shots) if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(s)) problems.push(`Prüffall ${c.id}: Aufnahmename „${s}“ – nur Kleinbuchstaben, Ziffern und Bindestriche.`);
    if (new Set(shots).size !== shots.length) problems.push(`Prüffall ${c.id}: Aufnahmenamen müssen innerhalb des Falls eindeutig sein.`);
  }
  if (problems.length) throw new Error(`Ungültiger Prüfkatalog für ${target}:\n${problems.map((p) => `  ${p}`).join('\n')}`);
  return { target, dir, settings, functions, cases };
}

/** Lädt den Prüfkatalog eines Ziels. null: Für das Ziel ist kein Katalog hinterlegt. */
export async function loadCatalog(target: string, root: string = QA_DIR): Promise<Catalog | null> {
  if (!/^[a-z][a-z0-9-]{1,40}$/.test(target)) return null;
  const dir = path.join(root, target);
  let settingsBody: string;
  try {
    settingsBody = await readFile(path.join(dir, 'einstellungen.yaml'), 'utf8');
  } catch {
    return null;
  }
  const settings = settingsSchema.safeParse(parseYaml(settingsBody));
  if (!settings.success) throw issues(`${target}/einstellungen.yaml`, settings.error);
  const functions = functionsSchema.safeParse(parseYaml(await readFile(path.join(dir, 'funktionen.yaml'), 'utf8')));
  if (!functions.success) throw issues(`${target}/funktionen.yaml`, functions.error);
  const cases: QaCase[] = [];
  const files = (await readdir(path.join(dir, 'katalog')).catch(() => [])).filter((f) => f.endsWith('.yaml')).sort();
  for (const file of files) {
    const parsed = z.object({ faelle: z.array(caseSchema) }).strict().safeParse(parseYaml(await readFile(path.join(dir, 'katalog', file), 'utf8')));
    if (!parsed.success) throw issues(`${target}/katalog/${file}`, parsed.error);
    cases.push(...parsed.data.faelle);
  }
  return buildCatalog(target, dir, settings.data, functions.data.funktionen, cases);
}

export async function listTargets(root: string = QA_DIR): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory() && /^[a-z][a-z0-9-]{1,40}$/.test(e.name)).map((e) => e.name).sort();
}

/** Kritikalität eines Falls: die höchste (kleinste Zahl) seiner Funktionen. */
export function criticality(catalog: Catalog, c: QaCase): number {
  return Math.min(...c.funktionen.map((f) => catalog.functions.find((x) => x.schluessel === f)?.kritikalitaet ?? 3));
}

export const isSmoke = (catalog: Catalog, c: QaCase): boolean => c.rauchtest ?? criticality(catalog, c) === 1;

export type Scope = 'rauchtest' | 'vollstaendig' | 'auswahl';

/** Die Fälle eines Laufs in der Reihenfolge ihrer Kritikalität (Vorschlag, offen laut §11). */
export function selectCases(catalog: Catalog, env: QaEnv, scope: Scope, only: string[] | null): QaCase[] {
  return catalog.cases
    .filter((c) => !c.umgebungen || c.umgebungen.includes(env))
    .filter((c) => (scope === 'auswahl' ? (only ?? []).includes(c.id) : scope === 'rauchtest' ? isSmoke(catalog, c) : true))
    .sort((a, b) => criticality(catalog, a) - criticality(catalog, b) || a.id.localeCompare(b.id));
}

export interface CoverageReport {
  /** Routen der Anwendung ohne Funktionsschlüssel. */
  routesWithoutFunction: string[];
  /** Funktionsschlüssel an Routen, die im Funktionsverzeichnis fehlen. */
  unknownFunctions: string[];
  /** Funktionen ohne Prüffall. */
  functionsWithoutCase: string[];
  /** Funktionen, die nur in einem Teil der Umgebungen geprüft werden. */
  limited: { funktion: string; umgebungen: QaEnv[] }[];
  /** Funktionen im Verzeichnis, die keine Route mehr nutzt. */
  unused: string[];
  /** Funktionen, die der Katalog ausdrücklich nur teilweise prüft (mit Begründung). */
  partial: { funktion: string; einschraenkung: string }[];
  /** true: Jede Funktion hat mindestens einen Prüffall und jede Route einen Funktionsschlüssel. */
  ok: boolean;
}

/** Fehlende Testabdeckung: Abgleich von Routen, Funktionsverzeichnis und Prüffällen. */
export function coverage(catalog: Catalog, routes: { method: string; url: string; funktion: string | null }[] | null): CoverageReport {
  const known = new Set(catalog.functions.map((f) => f.schluessel));
  const covered = new Map<string, Set<QaEnv>>();
  for (const c of catalog.cases) {
    for (const f of c.funktionen) {
      const envs = covered.get(f) ?? new Set<QaEnv>();
      for (const e of c.umgebungen ?? QA_ENVS) envs.add(e);
      covered.set(f, envs);
    }
  }
  const used = new Set((routes ?? []).flatMap((r) => (r.funktion ? [r.funktion] : [])));
  const report: CoverageReport = {
    routesWithoutFunction: (routes ?? []).filter((r) => !r.funktion && !r.url.startsWith('/assets/')).map((r) => `${r.method} ${r.url}`),
    unknownFunctions: [...used].filter((f) => !known.has(f)).sort(),
    functionsWithoutCase: [...known].filter((f) => !covered.has(f)).sort(),
    limited: [...covered].filter(([, envs]) => !envs.has('production')).map(([funktion, envs]) => ({ funktion, umgebungen: [...envs] })).sort((a, b) => a.funktion.localeCompare(b.funktion)),
    unused: routes ? catalog.functions.filter((f) => !f.ohne_route && !used.has(f.schluessel)).map((f) => f.schluessel).sort() : [],
    partial: catalog.functions.flatMap((f) => (f.einschraenkung ? [{ funktion: f.schluessel, einschraenkung: f.einschraenkung }] : [])).sort((a, b) => a.funktion.localeCompare(b.funktion)),
    ok: true,
  };
  report.ok = report.routesWithoutFunction.length === 0 && report.unknownFunctions.length === 0 && report.functionsWithoutCase.length === 0;
  return report;
}
