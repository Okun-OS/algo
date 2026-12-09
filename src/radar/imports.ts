import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { type Db, type Queryable, one } from '../db.js';
import { sha256 } from '../util/canonical.js';
import { parseAmount } from './extract.js';
import { type LoadedRuleset, SOURCE_ROLES } from './rules.js';

/* --- Startliste: Anbieter und Quellen ------------------------------------------------------ */

const startlistSchema = z
  .object({
    region: z.string().optional(),
    /** Abrufabstand in Minuten für alle Quellen der Liste (Zeitziel je Quelle; überschreibbar). */
    abruf_intervall_minuten: z.number().int().positive().optional(),
    anbieter: z.array(
      z
        .object({
          name: z.string().min(1),
          domain: z.string().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/i),
          segmente: z.array(z.string().regex(/^[a-z0-9-]+$/)).min(1),
          status: z.enum(['watched', 'self']).default('watched'),
          notiz: z.string().optional(),
          quellen: z
            .array(
              z
                .object({
                  url: z.string().url(),
                  rolle: z.enum(SOURCE_ROLES),
                  darstellung: z.enum(['static', 'browser', 'auto']).default('auto'),
                  abruf_intervall_minuten: z.number().int().positive().optional(),
                })
                .strict(),
            )
            .min(1),
        })
        .strict(),
    ),
  })
  .strict();

export type Startlist = z.infer<typeof startlistSchema>;

export function parseStartlist(body: string): Startlist {
  const parsed = startlistSchema.safeParse(parseYaml(body));
  if (!parsed.success) {
    throw new Error(`Ungültige Startliste:\n${parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')}`);
  }
  return parsed.data;
}

const DEFAULT_INTERVAL_MINUTES = 1440;

/** Legt Anbieter und Quellen an oder aktualisiert sie (wiederholbar ohne Doppelungen). */
export async function importStartlist(db: Db, list: Startlist, via = 'startliste'): Promise<{ providers: number; sources: number }> {
  let sources = 0;
  await db.tx(async (q) => {
    for (const a of list.anbieter) {
      const provider = await one<{ id: string }>(
        q,
        `insert into provider (name, domain, region, segments, status, discovered_via, note)
         values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (domain) do update set name = excluded.name, region = excluded.region,
           segments = excluded.segments, status = excluded.status, note = excluded.note
         returning id`,
        [a.name, a.domain.toLowerCase(), list.region ?? null, a.segmente, a.status, via, a.notiz ?? null],
      );
      for (const s of a.quellen) {
        const interval = s.abruf_intervall_minuten ?? list.abruf_intervall_minuten ?? DEFAULT_INTERVAL_MINUTES;
        await q.query(
          `insert into source (kind, role, provider_id, locator, perspective, render_mode, fetch_interval_minutes, max_age_minutes)
           values ('web_page', $1, $2, $3, 'public', $4, $5, $6)
           on conflict (kind, locator, perspective) do update set role = excluded.role, provider_id = excluded.provider_id,
             render_mode = excluded.render_mode, fetch_interval_minutes = excluded.fetch_interval_minutes,
             max_age_minutes = excluded.max_age_minutes, enabled = true`,
          [s.rolle, provider.id, s.url, s.darstellung, interval, interval * 3],
        );
        sources += 1;
      }
    }
  });
  return { providers: list.anbieter.length, sources };
}

/* --- CSV -------------------------------------------------------------------------------- */

/** Liest CSV nach RFC 4180; Trennzeichen Komma oder Semikolon (aus der Kopfzeile erkannt). */
export function parseCsv(text: string): Record<string, string>[] {
  const body = text.replace(/^﻿/, '');
  const firstLine = body.split(/\r?\n/, 1)[0] ?? '';
  const sep = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ';' : ',';
  const rows: string[][] = [];
  let field = '';
  let row: string[] = [];
  let quoted = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (quoted) {
      if (ch === '"') {
        if (body[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && body[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  const header = rows.shift()?.map((h) => h.trim().toLowerCase());
  if (!header) return [];
  return rows.map((r) => Object.fromEntries(header.map((h, idx) => [h, (r[idx] ?? '').trim()])));
}

export type ImportKind = 'catalog' | 'crm_deals' | 'finance_projects' | 'lead_times' | 'analog_series';

export const IMPORT_COLUMNS: Record<ImportKind, string[]> = {
  catalog: ['bereich', 'angebot_schluessel', 'name', 'beschreibung', 'zielgruppen', 'merkmale', 'preismodell', 'preis', 'waehrung', 'status'],
  crm_deals: ['id', 'bereich', 'angebot_schluessel', 'merkmale', 'zielgruppe', 'qualifiziert_am', 'angebot_am', 'entschieden_am', 'ergebnis', 'absagegrund', 'wert', 'waehrung'],
  finance_projects: ['id', 'bereich', 'angebot_schluessel', 'merkmale', 'pilot', 'entschieden_am', 'erste_rechnung_am', 'abgeschlossen_am', 'umsatz', 'direkte_kosten', 'aufwand_tage', 'waehrung'],
  lead_times: ['bereich', 'merkmal', 'pilot_tage', 'verkaufsreife_tage', 'aufwand_tage', 'grundlage', 'autor', 'notiz'],
  analog_series: ['fall', 'titel', 'branche', 'eigene_branche', 'quelle_titel', 'quelle_url', 'veroeffentlicht_am', 'stichtag', 'wert', 'einheit'],
};

export const IMPORT_LABEL: Record<ImportKind, string> = {
  catalog: 'Leistungskatalog',
  crm_deals: 'Vertriebsdaten (Angebote und Abschlüsse)',
  finance_projects: 'Abrechnung und Aufwand je Projekt',
  lead_times: 'Vorlaufzeiten',
  analog_series: 'Historische Vergleichsreihen',
};

class RowError extends Error {}

const AREAS: Record<string, string> = {
  systems: 'systems',
  'okun systems': 'systems',
  workforce: 'workforce',
  'okun workforce': 'workforce',
  growth: 'growth',
  'okun growth': 'growth',
};

function area(v: string): string {
  const a = AREAS[v.toLowerCase()];
  if (!a) throw new RowError(`bereich „${v}“ unbekannt (erlaubt: systems, workforce, growth)`);
  return a;
}

function required(row: Record<string, string>, col: string): string {
  const v = row[col];
  if (!v) throw new RowError(`${col} fehlt`);
  return v;
}

function date(v: string | undefined, col: string): string | null {
  if (!v) return null;
  let iso: string | null = null;
  const de = v.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  if (de) iso = `${de[3]}-${de[2]!.padStart(2, '0')}-${de[1]!.padStart(2, '0')}`;
  else if (/^\d{4}-\d{2}-\d{2}$/.test(v)) iso = v;
  // Der Kalendertag muss existieren (kein 31.02.): Vergleich mit der normalisierten Darstellung.
  const parsed = iso ? new Date(`${iso}T00:00:00Z`) : null;
  if (!iso || !parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== iso) {
    throw new RowError(`${col} „${v}“ ist kein Datum (JJJJ-MM-TT oder TT.MM.JJJJ)`);
  }
  return iso;
}

function number(v: string | undefined, col: string): number | null {
  if (!v) return null;
  const n = parseAmount(v.replace(/[€\s]|EUR|CHF/gi, ''));
  if (n === null) throw new RowError(`${col} „${v}“ ist keine Zahl`);
  return n;
}

function list(v: string | undefined): string[] {
  return (v ?? '').split(/[;|]/).map((x) => x.trim()).filter(Boolean);
}

function oneOf<T extends string>(v: string, col: string, map: Record<string, T>): T {
  const r = map[v.toLowerCase()];
  if (!r) throw new RowError(`${col} „${v}“ unbekannt (erlaubt: ${Object.keys(map).join(', ')})`);
  return r;
}

function yesNo(v: string | undefined, col: string): boolean {
  if (!v) return false;
  return oneOf(v, col, { ja: 'ja', nein: 'nein', true: 'ja', false: 'nein', '1': 'ja', '0': 'nein' }) === 'ja';
}

export interface ImportResult {
  batchId: string;
  kind: ImportKind;
  rows: number;
  rejected: { zeile: number; grund: string }[];
}

export interface ImportOptions {
  sourceLabel: string;
  importedBy: string;
  /** Nur für Tests: kennzeichnet fiktive Daten, die produktive Bewertungen nie verwenden. */
  isTestData?: boolean;
  availableAt?: Date;
}

/**
 * Importiert interne OKUN-Daten aus einer CSV-Datei im dokumentierten Format. Jede Datei wird
 * als eigener Stand gespeichert; fehlerhafte Zeilen werden mit Grund abgewiesen und ausgewiesen.
 */
export async function importCsv(db: Db, ruleset: LoadedRuleset, kind: ImportKind, csv: string, opts: ImportOptions): Promise<ImportResult> {
  const rows = parseCsv(csv);
  const missing = IMPORT_COLUMNS[kind].filter((c) => rows.length > 0 && !(c in rows[0]!));
  const mandatory = missing.filter((c) => !OPTIONAL_COLUMNS[kind].includes(c));
  if (rows.length === 0) throw new Error('Die Datei enthält keine Datenzeilen.');
  if (mandatory.length > 0) throw new Error(`Pflichtspalten fehlen: ${mandatory.join(', ')}`);

  const known = new Set(ruleset.rules.taxonomie.merkmale.map((f) => f.key));
  const features = (v: string | undefined): string[] => {
    const keys = list(v);
    const unknown = keys.filter((k) => !known.has(k));
    if (unknown.length > 0) throw new RowError(`merkmale unbekannt: ${unknown.join(', ')} (Taxonomie ${ruleset.rules.taxonomie.version})`);
    return keys.sort();
  };

  return db.tx(async (q) => {
    const batch = await one<{ id: string }>(
      q,
      `insert into import_batch (kind, source_label, content_hash, row_count, is_test_data, imported_by, available_at)
       values ($1, $2, $3, 0, $4, $5, coalesce($6, now())) returning id`,
      [kind, opts.sourceLabel, sha256(csv), opts.isTestData ?? false, opts.importedBy, opts.availableAt ?? null],
    );
    const rejected: ImportResult['rejected'] = [];
    let ok = 0;
    for (const [idx, row] of rows.entries()) {
      try {
        await q.query('savepoint zeile');
        await insertRow(q, kind, batch.id, row, features);
        await q.query('release savepoint zeile');
        ok += 1;
      } catch (err) {
        await q.query('rollback to savepoint zeile');
        const grund = err instanceof RowError ? err.message : dbReason(err);
        rejected.push({ zeile: idx + 2, grund });
      }
    }
    await q.query('update import_batch set row_count = $2, rejected_count = $3, rejected = $4 where id = $1', [
      batch.id,
      ok,
      rejected.length,
      JSON.stringify(rejected.slice(0, 200)),
    ]);
    return { batchId: batch.id, kind, rows: ok, rejected };
  });
}

const OPTIONAL_COLUMNS: Record<ImportKind, string[]> = {
  catalog: ['beschreibung', 'zielgruppen', 'preismodell', 'preis', 'waehrung'],
  crm_deals: ['angebot_schluessel', 'zielgruppe', 'qualifiziert_am', 'angebot_am', 'absagegrund', 'wert', 'waehrung'],
  finance_projects: ['angebot_schluessel', 'pilot', 'entschieden_am', 'erste_rechnung_am', 'abgeschlossen_am', 'waehrung'],
  lead_times: ['aufwand_tage', 'notiz'],
  analog_series: ['quelle_url'],
};

function dbReason(err: unknown): string {
  const code = (err as { code?: string }).code;
  if (code === '23505') return 'Schlüssel doppelt vorhanden';
  return err instanceof Error ? err.message : String(err);
}

async function insertRow(
  q: Queryable,
  kind: ImportKind,
  batchId: string,
  row: Record<string, string>,
  features: (v: string | undefined) => string[],
): Promise<void> {
  switch (kind) {
    case 'catalog':
      await q.query(
        `insert into catalog_offer (batch_id, area, offer_key, name, description, target_groups, feature_keys, price_model, price_amount, currency, status)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          batchId,
          area(required(row, 'bereich')),
          required(row, 'angebot_schluessel'),
          required(row, 'name'),
          row.beschreibung || null,
          list(row.zielgruppen),
          features(row.merkmale),
          row.preismodell || null,
          number(row.preis, 'preis'),
          row.waehrung || null,
          oneOf(required(row, 'status'), 'status', {
            aktiv: 'active',
            geplant: 'planned',
            eingestellt: 'retired',
            faehigkeit: 'capability',
            fähigkeit: 'capability',
          }),
        ],
      );
      return;
    case 'crm_deals': {
      const outcome = oneOf(required(row, 'ergebnis'), 'ergebnis', { gewonnen: 'won', verloren: 'lost', offen: 'open' });
      const decided = date(row.entschieden_am, 'entschieden_am');
      if (outcome !== 'open' && !decided) throw new RowError('entschieden_am fehlt für ein entschiedenes Angebot');
      await q.query(
        `insert into crm_deal (batch_id, external_id, area, offer_key, feature_keys, segment, qualified_at, quoted_at, decided_at, outcome, loss_reason, value_amount, currency)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          batchId,
          required(row, 'id'),
          area(required(row, 'bereich')),
          row.angebot_schluessel || null,
          features(row.merkmale),
          row.zielgruppe || null,
          date(row.qualifiziert_am, 'qualifiziert_am'),
          date(row.angebot_am, 'angebot_am'),
          decided,
          outcome,
          row.absagegrund || null,
          number(row.wert, 'wert'),
          row.waehrung || null,
        ],
      );
      return;
    }
    case 'finance_projects':
      await q.query(
        `insert into finance_project (batch_id, external_id, area, offer_key, feature_keys, is_pilot, decided_at, first_invoice_at, finished_at, revenue, direct_costs, effort_days, currency)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          batchId,
          required(row, 'id'),
          area(required(row, 'bereich')),
          row.angebot_schluessel || null,
          features(row.merkmale),
          yesNo(row.pilot, 'pilot'),
          date(row.entschieden_am, 'entschieden_am'),
          date(row.erste_rechnung_am, 'erste_rechnung_am'),
          date(row.abgeschlossen_am, 'abgeschlossen_am'),
          number(required(row, 'umsatz'), 'umsatz'),
          number(required(row, 'direkte_kosten'), 'direkte_kosten'),
          number(required(row, 'aufwand_tage'), 'aufwand_tage'),
          row.waehrung || null,
        ],
      );
      return;
    case 'lead_times': {
      const key = features(required(row, 'merkmal'));
      if (key.length !== 1) throw new RowError('merkmal muss genau ein Merkmal enthalten');
      const pilot = number(row.pilot_tage, 'pilot_tage');
      const sellable = number(row.verkaufsreife_tage, 'verkaufsreife_tage');
      if (pilot === null && sellable === null) throw new RowError('pilot_tage oder verkaufsreife_tage muss angegeben sein');
      await q.query(
        `insert into lead_time_estimate (batch_id, area, feature_key, pilot_days, sellable_days, effort_days, basis, author, note)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          batchId,
          area(required(row, 'bereich')),
          key[0],
          pilot === null ? null : Math.round(pilot),
          sellable === null ? null : Math.round(sellable),
          number(row.aufwand_tage, 'aufwand_tage'),
          oneOf(required(row, 'grundlage'), 'grundlage', { gemessen: 'measured', geschaetzt: 'estimated', geschätzt: 'estimated', annahme: 'assumption' }),
          required(row, 'autor'),
          row.notiz || null,
        ],
      );
      return;
    }
    case 'analog_series': {
      const unit = required(row, 'einheit').toLowerCase();
      if (unit !== 'anteil') throw new RowError('einheit: derzeit wird nur „anteil“ (0 bis 1) ausgewertet');
      const value = number(required(row, 'wert'), 'wert')!;
      if (value < 0 || value > 1) throw new RowError('wert muss als Anteil zwischen 0 und 1 angegeben sein');
      await q.query(
        `insert into analog_series (batch_id, case_key, title, industry, own_industry, source_title, source_url, published_at, point_at, value, unit)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          batchId,
          required(row, 'fall'),
          required(row, 'titel'),
          required(row, 'branche'),
          yesNo(required(row, 'eigene_branche'), 'eigene_branche'),
          required(row, 'quelle_titel'),
          row.quelle_url || null,
          date(required(row, 'veroeffentlicht_am'), 'veroeffentlicht_am'),
          date(required(row, 'stichtag'), 'stichtag'),
          value,
          unit,
        ],
      );
      return;
    }
  }
}
