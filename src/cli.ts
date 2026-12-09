#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { type Config, loadConfig } from './config.js';
import { Db } from './db.js';
import { type Log, createLogger, errorMessage } from './util/log.js';

/**
 * Kommandozeile `okun`. Jede Unterfunktion ist auch über die Oberfläche erreichbar;
 * die Kommandozeile dient Einrichtung, Betrieb und Fehlersuche.
 */

export interface CliContext {
  cfg: Config;
  db: Db;
  log: Log;
  args: string[];
  flags: Record<string, string | boolean | undefined>;
  out: (line?: string) => void;
}

type Command = (ctx: CliContext) => Promise<number | void>;

const HELP = `okun – OKUN Intelligence

Einrichtung
  okun migrate                               Datenbankschema anlegen oder aktualisieren
  okun nutzer anlegen <e-mail> [--rolle admin|operator|viewer] [--name "…"] [--testkonto]
  okun serve [--mit-worker] [--mit-pruefung] Oberfläche starten (optional mit Hintergrundaufgaben und Prüfinstanz)
  okun worker [--mit-pruefung]               Hintergrundaufgaben ausführen (Radar, Leitagent)

Wettbewerber-Radar
  okun radar startliste <datei.yaml>         Anbieter und Quellen anlegen oder aktualisieren
  okun radar verzeichnis <url> --segmente a,b   Verzeichnisquelle für die Anbieter-Entdeckung anlegen
  okun radar abrufen [--alle] [--anbieter <domain>]   fällige (oder alle) Quellen abrufen
  okun radar entdecken                       Entdeckungsquellen auswerten
  okun radar historie [--anbieter <domain>]  Historie aus dem Internet Archive ergänzen (OKUN_WAYBACK=1)
  okun radar bewerten [--stichtag <ISO>] [--ruecktest] [--ausloeser <text>]
  okun radar nachrechnen                     gespeicherte Bewertungen mit ihren Eingaben erneut rechnen
  okun radar status [--probleme]             Quellenstatus: letzter Abruf, Datenstand, Fehler
  okun radar bericht [--segment <s>] [--bereich <b>]  Marktübersicht und Empfehlungen
  okun radar luecken                         offene Datenanforderungen
  okun radar selbsttest                      Testsignal von der Erfassung bis zur Empfehlung (eigenes Schema)
  okun import <art> <datei.csv> [--quelle <bezeichnung>] [--testdaten]
        art: catalog | crm_deals | finance_projects | lead_times | analog_series
  okun regeln pruefen [datei]                Regeldatei prüfen

Leitagent
  okun produkt anlegen <datei.yaml>          Produkt mit Repository, Hosting und Domains registrieren
  okun produkt liste
  okun geheimnis setzen <NAME> [--produkt <schlüssel> --umgebung acceptance|production]
                                             Wert verdeckt eingeben oder per Eingabeumleitung; nie als Argument
  okun geheimnis liste [--produkt <schlüssel>]   Namen, Fingerabdruck und Prüfstand – nie Werte
  okun auftrag anlegen --produkt <schlüssel> --titel "…" --ziel "…" --kriterien "…" [--kontext "…"]
        [--umgebung acceptance|production] [--art development|setup]
  okun auftrag freigeben <nr> | liste | zeigen <nr> | fortsetzen <nr> | abbrechen <nr> --grund "…"
  okun auftrag zuruecknehmen <nr> --grund "…"   Release dieses Auftrags zurücknehmen: Produktion auf den Stand davor

Prüfinstanz
  okun qa lauf --ziel <produkt> [--umgebung acceptance|production|local] [--umfang rauchtest|vollstaendig]
        [--faelle a,b] [--adresse <url>]     Prüflauf sofort ausführen (Fehlercode 1 bei Fehlern, 2 wenn nicht ausführbar)
  okun qa abdeckung [--ziel <produkt>]       Funktionen ohne Prüffall melden (Fehlercode 1 bei Lücken)
  okun qa konto --ziel <produkt> --umgebung acceptance|production --rolle <rolle> --email <adresse>
                                             Testkonto hinterlegen; das Kennwort wird verdeckt abgefragt
  okun qa status [--ziel <produkt>]          letzte Läufe und offene Befunde
  okun qa dienst                             Prüfinstanz als eigener Dienst (regelmäßige Läufe, Läufe nach Veröffentlichung)

Allgemein: --json gibt maschinenlesbare Ausgaben, wo vorhanden.
`;

async function loadCommands(): Promise<Record<string, Command>> {
  const [radar, ops, lead, qa] = await Promise.all([import('./commands/radar.js'), import('./commands/ops.js'), import('./commands/lead.js'), import('./commands/qa.js')]);
  return { ...radar.commands, ...ops.commands, ...lead.commands, ...qa.commands };
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: {
      help: { type: 'boolean', short: 'h' },
      json: { type: 'boolean' },
      alle: { type: 'boolean' },
      ruecktest: { type: 'boolean' },
      probleme: { type: 'boolean' },
      testdaten: { type: 'boolean' },
      testkonto: { type: 'boolean' },
      'mit-worker': { type: 'boolean' },
      'mit-pruefung': { type: 'boolean' },
      produkt: { type: 'string' },
      titel: { type: 'string' },
      kriterien: { type: 'string' },
      kontext: { type: 'string' },
      art: { type: 'string' },
      grund: { type: 'string' },
      umfang: { type: 'string' },
      faelle: { type: 'string' },
      adresse: { type: 'string' },
      email: { type: 'string' },
      anbieter: { type: 'string' },
      segmente: { type: 'string' },
      segment: { type: 'string' },
      bereich: { type: 'string' },
      stichtag: { type: 'string' },
      ausloeser: { type: 'string' },
      quelle: { type: 'string' },
      rolle: { type: 'string' },
      name: { type: 'string' },
      ziel: { type: 'string' },
      umgebung: { type: 'string' },
      kennwort: { type: 'string' },
    },
  });
  if (values.help || positionals.length === 0) {
    process.stdout.write(HELP);
    return positionals.length === 0 && !values.help ? 1 : 0;
  }
  const commands = await loadCommands();
  // Längster passender Befehlsname gewinnt: "radar startliste" vor "radar".
  let name = '';
  let rest: string[] = positionals;
  for (let n = Math.min(3, positionals.length); n >= 1; n -= 1) {
    const candidate = positionals.slice(0, n).join(' ');
    if (commands[candidate]) {
      name = candidate;
      rest = positionals.slice(n);
      break;
    }
  }
  if (!name) {
    process.stderr.write(`Unbekannter Befehl: ${positionals.join(' ')}\n\n${HELP}`);
    return 2;
  }
  const cfg = loadConfig();
  const log = createLogger(cfg.LOG_LEVEL);
  const db = new Db(cfg.DATABASE_URL);
  const ctx: CliContext = { cfg, db, log, args: rest, flags: values as CliContext['flags'], out: (line = '') => process.stdout.write(`${line}\n`) };
  try {
    return (await commands[name]!(ctx)) ?? 0;
  } finally {
    if (!keepAlive.has(name)) await db.close();
  }
}

/** Befehle, die als Dienst weiterlaufen und die Datenbankverbindung selbst schließen. */
const keepAlive = new Set(['serve', 'worker', 'qa dienst']);

export async function readInput(file: string): Promise<string> {
  return readFile(file, 'utf8');
}

// Abgebrochene Ausgabe (z. B. „| head“) ist kein Fehler.
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.exit(0);
  throw err;
});

main(process.argv.slice(2)).then(
  (code) => {
    if (code !== 0) process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`Fehler: ${errorMessage(err)}\n`);
    process.exitCode = 1;
  },
);
