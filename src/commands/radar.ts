import { type CliContext, readInput } from '../cli.js';
import { many } from '../db.js';
import { collectSource, dueSources } from '../radar/collect.js';
import { discover, dueDiscoverySources, registerDiscoverySource } from '../radar/discovery.js';
import { type ImportKind, IMPORT_COLUMNS, IMPORT_LABEL, importCsv, importStartlist, parseStartlist } from '../radar/imports.js';
import { evaluateAll, verifyAll } from '../radar/pipeline.js';
import { dataGaps, marketOverview, radarCounts, recommendations, sourceStatus } from '../radar/report.js';
import { loadLatestRuleset, loadRulesetFile, unconfirmedParameters } from '../radar/rules.js';
import { createRadar } from '../radar/runtime.js';
import { backfillSource } from '../radar/wayback.js';
import { PHASE_LABEL } from '../web/labels.js';

type Command = (ctx: CliContext) => Promise<number | void>;

const str = (v: string | boolean | undefined): string | undefined => (typeof v === 'string' ? v : undefined);
const date = (d: Date | null): string => (d ? d.toISOString().slice(0, 16).replace('T', ' ') : '–');
const pct = (v: number | null): string => (v === null ? 'n. v.' : `${(v * 100).toFixed(1)} %`);

function table(out: (l?: string) => void, header: string[], rows: string[][]): void {
  const widths = header.map((h, i) => Math.min(60, Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length))));
  const line = (cells: string[]) => cells.map((c, i) => (c.length > widths[i]! ? `${c.slice(0, widths[i]! - 1)}…` : c.padEnd(widths[i]!))).join('  ').trimEnd();
  out(line(header));
  out(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const r of rows) out(line(r));
}

/** Führt Abrufe hostweise nacheinander und über Hosts hinweg parallel aus. */
async function runPerHost<T extends { locator: string }>(items: T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  const byHost = new Map<string, T[]>();
  for (const item of items) {
    let host = item.locator;
    try {
      host = new URL(item.locator).host;
    } catch {
      /* Suchquellen haben keine Adresse */
    }
    byHost.set(host, [...(byHost.get(host) ?? []), item]);
  }
  const queues = [...byHost.values()];
  await Promise.all(
    Array.from({ length: Math.min(concurrency, queues.length) }, async () => {
      for (let q = queues.pop(); q; q = queues.pop()) for (const item of q) await fn(item);
    }),
  );
}

export const commands: Record<string, Command> = {
  'radar startliste': async ({ db, args, out }) => {
    if (!args[0]) throw new Error('Datei fehlt: okun radar startliste <datei.yaml>');
    const res = await importStartlist(db, parseStartlist(await readInput(args[0])));
    out(`${res.providers} Anbieter und ${res.sources} Quellen angelegt oder aktualisiert.`);
  },

  'radar verzeichnis': async ({ db, args, flags, out }) => {
    const segments = (str(flags.segmente) ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!args[0] || segments.length === 0) throw new Error('Aufruf: okun radar verzeichnis <url> --segmente a,b');
    await registerDiscoverySource(db, { url: args[0], segments });
    out(`Verzeichnisquelle angelegt: ${args[0]}`);
  },

  'radar abrufen': async ({ cfg, db, log, flags, out }) => {
    const radar = await createRadar(cfg, db, log);
    try {
      const domain = str(flags.anbieter);
      const rows = await many<{ id: string; locator: string }>(
        db,
        `select s.id, s.locator from source s join provider p on p.id = s.provider_id
         where s.enabled and s.kind = 'web_page' and p.status in ('watched', 'self')
           and ($1::text is null or p.domain = $1) and ($2 or s.id = any($3::uuid[]))
         order by s.locator`,
        [domain ?? null, Boolean(flags.alle) || Boolean(domain), await dueSources(db, 10_000)],
      );
      const tally = new Map<string, number>();
      let changed = 0;
      await runPerHost(rows, 8, async (row) => {
        const res = await collectSource(radar, row.id);
        tally.set(res.status, (tally.get(res.status) ?? 0) + 1);
        if (res.changed) changed += 1;
        if (res.status !== 'ok' && res.status !== 'unchanged') out(`  ${res.status.padEnd(20)} ${row.locator}  ${res.message ?? ''}`);
      });
      out(`${rows.length} Quellen abgerufen: ${[...tally.entries()].map(([k, n]) => `${k} ${n}`).join(', ') || 'keine fällig'}; neue Inhaltsversionen: ${changed}.`);
    } finally {
      await radar.close();
    }
  },

  'radar entdecken': async ({ cfg, db, log, flags, out }) => {
    const radar = await createRadar(cfg, db, log, { browser: false });
    const ids = flags.alle
      ? (await many<{ id: string }>(db, `select id from source where enabled and kind = 'feed'`)).map((r) => r.id)
      : await dueDiscoverySources(db, 1000);
    for (const id of ids) {
      const res = await discover(radar, id);
      out(`${res.status}: ${res.found} gefunden, ${res.newCandidates.length} neue Kandidaten${res.message ? ` (${res.message})` : ''}`);
      for (const d of res.newCandidates) out(`  neu: ${d}`);
    }
    if (ids.length === 0) out('Keine Entdeckungsquelle fällig.');
  },

  'radar historie': async ({ cfg, db, log, flags, out }) => {
    const radar = await createRadar(cfg, db, log, { browser: false });
    if (!radar.wayback) {
      out('Historie aus dem Internet Archive ist nicht freigeschaltet. Nach Freigabe der Nutzungsbedingungen OKUN_WAYBACK=1 setzen.');
      return 1;
    }
    const rows = await many<{ id: string; locator: string }>(
      db,
      `select s.id, s.locator from source s join provider p on p.id = s.provider_id
       where s.enabled and s.kind = 'web_page' and p.status = 'watched' and ($1::text is null or p.domain = $1) order by s.locator`,
      [str(flags.anbieter) ?? null],
    );
    let stored = 0;
    for (const row of rows) {
      const res = await backfillSource({ ...radar, wayback: radar.wayback }, row.id);
      stored += res.stored;
      out(`${res.status.padEnd(24)} ${row.locator}: ${res.stored} neu, ${res.alreadyStored} vorhanden, ${res.unusable} nicht auswertbar, ${res.failed} fehlgeschlagen${res.message ? ` – ${res.message}` : ''}`);
      if (res.status === 'archiv_nicht_erreichbar') {
        out('Abbruch: Das Internet Archive ist nicht erreichbar.');
        return 1;
      }
    }
    out(`${stored} Archivstände ergänzt.`);
    return 0;
  },

  'radar bewerten': async ({ cfg, db, log, flags, out }) => {
    const radar = await createRadar(cfg, db, log, { browser: false });
    const asOf = str(flags.stichtag) ? new Date(str(flags.stichtag)!) : undefined;
    if (asOf && Number.isNaN(asOf.getTime())) throw new Error('Ungültiger Stichtag (erwartet: ISO-Datum).');
    const backtest = Boolean(flags.ruecktest);
    if (backtest && !asOf) throw new Error('Ein Rücktest braucht einen Stichtag: --stichtag 2026-06-30');
    const res = await evaluateAll(radar, { asOf, backtest, trigger: str(flags.ausloeser) ?? (backtest ? 'ruecktest' : 'manuell') });
    out(`Regelversion ${radar.ruleset.rules.version}: ${res.evaluated} Bewertungen geprüft, ${res.created} mit neuem Stand, ${res.unchanged} unverändert.`);
    if (!backtest) out(`${res.recommendations} neue Empfehlungen, ${res.openGaps} offene Datenanforderungen.`);
  },

  'radar nachrechnen': async ({ db, out }) => {
    const res = await verifyAll(db);
    out(`${res.checked} Bewertungen nachgerechnet, ${res.failed.length} Abweichungen.`);
    for (const f of res.failed) out(`  ABWEICHUNG ${f.id} (Regelversion ${f.rulesetVersion})`);
    return res.failed.length === 0 ? 0 : 1;
  },

  'radar status': async ({ db, flags, out }) => {
    const rows = await sourceStatus(db, { onlyProblems: Boolean(flags.probleme) });
    if (flags.json) return void out(JSON.stringify({ zaehler: await radarCounts(db), quellen: rows }, null, 2));
    for (const [k, n] of Object.entries(await radarCounts(db))) out(`${k.padEnd(26)} ${n}`);
    out();
    table(
      out,
      ['Anbieter', 'Rolle', 'Letzter erfolgreicher Abruf', 'Datenstand seit', 'Letzter Versuch', 'Status', 'Hinweis'],
      rows.map((r) => [
        r.domain ?? '(Entdeckung)',
        r.role,
        `${date(r.last_ok_at)}${r.last_ok_origin && r.last_ok_origin !== 'live' ? ` (${r.last_ok_origin})` : ''}`,
        date(r.content_since),
        date(r.last_attempt_at),
        r.last_status ?? 'noch kein Abruf',
        [r.stale ? 'VERALTET' : '', r.failures_since_ok > 0 ? `${r.failures_since_ok} Fehlversuche` : '', r.last_error ?? ''].filter(Boolean).join('; '),
      ]),
    );
  },

  'radar bericht': async ({ db, flags, out }) => {
    const segment = str(flags.segment) ?? 'gesamt';
    const area = str(flags.bereich) ?? null;
    const rows = await marketOverview(db, segment, area);
    if (flags.json) return void out(JSON.stringify(rows, null, 2));
    if (rows.length === 0) return void out('Noch keine Bewertung für diese Auswahl. Zuerst: okun radar bewerten');
    out(`Marktübersicht – Segment „${segment}“, ${area ?? 'bereichsübergreifend'} (Stichtag ${date(rows[0]!.as_of)}, Regelversion ${rows[0]!.ruleset_version})`);
    out();
    table(
      out,
      ['Merkmal', 'Anbieter', 'Anteil', '95-%-Intervall', 'Vorperiode', 'Trend', 'Stufe', 'Datenbasis', 'Entscheidung'],
      rows
        .sort((a, b) => (b.result.verbreitung.anteil ?? -1) - (a.result.verbreitung.anteil ?? -1))
        .map((r) => {
          const v = r.result.verbreitung;
          return [
            r.result.merkmal.label,
            `${v.zaehler}/${v.nenner}`,
            pct(v.anteil),
            v.intervall95 ? `${pct(v.intervall95[0])} – ${pct(v.intervall95[1])}` : '–',
            v.vorperiode.nenner > 0 ? `${v.vorperiode.zaehler}/${v.vorperiode.nenner}` : '–',
            v.trend,
            PHASE_LABEL[v.phase] ?? v.phase,
            v.belastbarkeit,
            `${r.result.entscheidung.ausgabe}${r.result.entscheidung.vorlaeufig ? ' (vorläufig)' : ''}`,
          ];
        }),
    );
    out();
    const recs = (await recommendations(db)).filter((r) => r.segment === segment && r.area === area && r.decision !== 'nicht_bewertbar' && r.decision !== 'zurueckstellen');
    out(`Empfehlungen mit Handlungsbedarf: ${recs.length}`);
    for (const r of recs) out(`  [${r.decision}] ${r.result.merkmal.label}: ${r.next_step}`);
  },

  'radar luecken': async ({ db, flags, out }) => {
    const rows = await dataGaps(db);
    if (flags.json) return void out(JSON.stringify(rows, null, 2));
    out(`${rows.length} offene Datenanforderungen`);
    for (const g of rows) {
      out();
      out(`• ${g.missing}`);
      out(`  Ermöglicht: ${g.enables}`);
      if (g.candidates.length) out(`  Mögliche Quellen: ${g.candidates.join('; ')}`);
      if (g.alternative) out(`  Bis dahin: ${g.alternative}`);
      out(`  Nächster Schritt: ${g.next_step}`);
    }
  },

  import: async ({ db, args, flags, out }) => {
    const kind = args[0] as ImportKind;
    if (!kind || !(kind in IMPORT_COLUMNS) || !args[1]) {
      throw new Error(`Aufruf: okun import <art> <datei.csv>\n${Object.entries(IMPORT_COLUMNS).map(([k, cols]) => `  ${k} (${IMPORT_LABEL[k as ImportKind]}): ${cols.join(';')}`).join('\n')}`);
    }
    const ruleset = await loadLatestRuleset();
    const res = await importCsv(db, ruleset, kind, await readInput(args[1]), {
      sourceLabel: str(flags.quelle) ?? args[1],
      importedBy: process.env.USER ?? 'cli',
      isTestData: Boolean(flags.testdaten),
    });
    out(`${IMPORT_LABEL[kind]}: ${res.rows} Zeilen übernommen, ${res.rejected.length} abgewiesen.`);
    for (const r of res.rejected) out(`  Zeile ${r.zeile}: ${r.grund}`);
    out('Neubewertung: okun radar bewerten --ausloeser geschaeftsdaten');
    return res.rejected.length > 0 && res.rows === 0 ? 1 : 0;
  },

  'regeln pruefen': async ({ args, out }) => {
    const rs = args[0] ? await loadRulesetFile(args[0]) : await loadLatestRuleset();
    out(`Regelversion ${rs.rules.version} ist gültig (${rs.rules.taxonomie.merkmale.length} Merkmale, ${rs.rules.entscheidung.regeln.length} Entscheidungsregeln).`);
    const open = unconfirmedParameters(rs.rules);
    out(`${open.length} unbestätigte Parameter${open.length ? `: ${open.join(', ')}` : ''}`);
  },
};
