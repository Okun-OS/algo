# Arbeitsregeln für Claude Code in diesem Repository

OKUN Intelligence: Wettbewerber-Radar, Leitagent und Prüfinstanz in einem Programm (TypeScript, Node 22, PostgreSQL 16, Fastify, Playwright). Einrichtung und Befehle stehen in `README.md`, der Betrieb in `docs/BETRIEB.md`, offene Entscheidungen in `docs/OFFENE_PUNKTE.md`.

## Befehle

```sh
npm run typecheck                         # Typprüfung (tsc, ohne Ausgabe)
npm run lint                              # ESLint – ändert keine Dateien
npm test                                  # alle Tests
npx vitest run test/unit/rules.test.ts    # eine Testdatei
npm run cli -- qa abdeckung               # Routen ohne Funktionsschlüssel, Funktionen ohne Prüffall
npm run build                             # dist/ erzeugen (tsc und scripts/copy-assets.mjs)
npm run cli -- <befehl>                   # Kommandozeile aus dem Quelltext; --help zeigt alle Befehle
```

- Die Tests brauchen PostgreSQL (`TEST_DATABASE_URL`, Vorgabe in `test/helpers/db.ts`), Chromium für Playwright und `openssl`. Jede Testdatei arbeitet in einem eigenen Schema.
- Die Kommandozeile braucht `DATABASE_URL` und ein migriertes Schema (`npm run migrate`).
- Vor dem Abschluss einer Änderung: Typprüfung, Lint, die betroffenen Tests und `qa abdeckung`.
- `npm run format` (Prettier) lässt den von Hand gesetzten Bestand aus (`.prettierignore`); den Stil des Bestands beibehalten: einfache Anführungszeichen, Semikolons, lange Zeilen.

## Konventionen

- **Sprache:** Texte der Oberfläche, Meldungen und Kommentare auf Deutsch, in ganzen Sätzen und ohne Fachjargon für Anwender.
- **HTML:** Seiten entstehen nur über die Vorlage `html` aus `src/web/html.ts`. Sie maskiert jeden eingesetzten Wert; `Safe` ist ausdrücklich geprüften Bausteinen vorbehalten. Inhalte aus fremden Quellen sind immer Daten, nie Markup.
- **Routen:** Jede Route trägt einen Funktionsschlüssel (`config: { funktion: '…' }`). Der Schlüssel steht in `qa/okun-intelligence/funktionen.yaml` und hat mindestens einen Prüffall unter `qa/okun-intelligence/katalog/`. Weitere Angaben an der Route: `rolle` (Mindestrolle), `offen` (ohne Anmeldung erreichbar), `ohneTestkonto` (in der Produktion für Testkonten gesperrt).
- **Geheimnisse:** nie in Protokollen, Fehlermeldungen, Befehlsargumenten oder Dateien des Repositorys. Im Programm als `SecretValue` führen, Ausgaben über die Schwärzung (`src/util/redact.ts`) leiten; Werte liegen in der geschützten Ablage (`okun geheimnis setzen`) oder in `.env`.
- **Migrationen:** nur ergänzend und immer als neue Datei `migrations/NNNN_name.sql`. Eine angewandte Migration wird nicht mehr geändert (Prüfsumme).
- **Bewertungsregeln:** Eine registrierte Regelversion ändert ihren Inhalt nicht; Änderungen bekommen eine neue Datei `rules/okun-regeln-<version>.yaml`.
- **SQL-Dateien mit Löschanweisungen:** mit dem Schreib- oder Bearbeitungswerkzeug anlegen, nicht per Heredoc in der Shell.
- **Daten:** keine echten Namen, E-Mail-Adressen, Geschäftsdaten oder Modellkennungen in Dateien des Repositorys. `daten/`, `var/` und `.env` bleiben außerhalb.
- **Netz:** TLS-Prüfung nie abschalten, einen vorgegebenen Proxy nicht umgehen.
- **Unsicheres kennzeichnen:** Technische Vorschläge und offene Entscheidungen als solche benennen und in `docs/OFFENE_PUNKTE.md` festhalten.

## Verzeichnisse

| Pfad                                         | Inhalt                                                                                            |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `src/cli.ts`, `src/commands/`                | Kommandozeile und ihre Befehle                                                                    |
| `src/config.ts`                              | alle Umgebungsvariablen (Vorlage: `.env.example`)                                                 |
| `src/db.ts`, `src/jobs.ts`, `src/service.ts` | Datenbank und Migration, Warteschlange der Hintergrundaufgaben, Start der Dienste                 |
| `src/radar/`                                 | Wettbewerber-Radar: Abruf, Auswertung, Regeln, Bericht                                            |
| `src/lead/`                                  | Leitagent: Aufträge, Freigaben, Browser-Sitzungen, geschützte Ablage, Anbieter unter `providers/` |
| `src/qa/`                                    | Prüfinstanz: Katalog, Ausführung, Bildvergleich, Befunde                                          |
| `src/web/`                                   | Oberfläche: Server, Routen unter `routes/`, Dateien für den Browser unter `public/`               |
| `src/sim/`                                   | nachgebildete Anbieter für Simulation und Tests – nie in der Produktion                           |
| `src/util/`                                  | Protokoll, Schwärzung, Hilfen                                                                     |
| `migrations/`                                | Datenbankschema als fortlaufende SQL-Dateien                                                      |
| `rules/`                                     | versionierte Bewertungsregeln                                                                     |
| `qa/<ziel>/`                                 | Prüfkatalog je Ziel: `einstellungen.yaml`, `funktionen.yaml`, `katalog/`                          |
| `test/`                                      | `unit/`, `integration/`, `e2e/`, gemeinsame Hilfen unter `helpers/`                               |
| `scripts/`                                   | Hilfsskripte des Builds                                                                           |
| `docs/`                                      | Betrieb, Abnahmestand, offene Punkte                                                              |

`migrations/`, `rules/` und `qa/` sucht das Programm neben `dist/`; in einem Image oder Archiv müssen sie dort liegen.
