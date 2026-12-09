# OKUN Intelligence

Interne Software für OKUN Systems, OKUN Workforce und OKUN Growth mit drei Teilen:

- **Wettbewerber-Radar** – erfasst öffentliche Marktsignale (Anbieter, Preise, Angebote), bewertet sie mit versionierten, nachrechenbaren Regeln und benennt, welche Daten für eine belastbare Aussage noch fehlen.
- **Leitagent** – führt freigegebene Entwicklungsaufträge bis zum geprüften Deployment (Claude Code, Hosting, Projektvariablen, Domains). Vor Zahlungen und persönlichen Schritten hält er an und übergibt denselben Browser-Tab.
- **Prüfinstanz** – prüft die Software im Browser und über Schnittstellen gegen einen gepflegten Prüfkatalog, meldet fehlende Abdeckung und übergibt bestätigte Fehler als Auftrag.

Weitere Unterlagen:

- [docs/BETRIEB.md](docs/BETRIEB.md) – Betriebsanleitung: Start, Bedienung, Vorgehen bei Fehlern, Rücknahme eines Releases, Wiederherstellung
- [docs/ABNAHME.md](docs/ABNAHME.md) – was mit realen Daten und was nur mit nachgebildeten Anbietern nachgewiesen ist, und was für die Freigabe fehlt
- [docs/OFFENE_PUNKTE.md](docs/OFFENE_PUNKTE.md) – benötigte Zugänge, Daten und Freigaben, offene Entscheidungen, bekannte Einschränkungen
- [docs/DATENBEDARF.md](docs/DATENBEDARF.md) – Datenbedarf des Radars je Bewertung
- [docs/ANFORDERUNGEN.md](docs/ANFORDERUNGEN.md) – Anforderungen und Stand ihrer Umsetzung

## Voraussetzungen

- Node.js ab 22.12 mit npm
- PostgreSQL 16 – eine eigene Installation oder die Datenbank aus `docker-compose.yml`
- `git` und `openssl` im Pfad (Leitagent; Simulation und Tests)
- Chromium für Playwright (Schritt 2)

## Einrichtung

1. Abhängigkeiten installieren:

   ```sh
   npm ci
   ```

2. Chromium samt Systembibliotheken installieren:

   ```sh
   npx playwright install --with-deps chromium
   ```

3. Datenbank bereitstellen. Mit Docker entsteht die Datenbank `okun` (Nutzer `okun`, erreichbar unter `127.0.0.1:5432`); die zweite Zeile legt die Datenbank für die Tests an:

   ```sh
   docker compose up -d db
   docker compose exec db createdb -U okun okun_test
   ```

   Bei einer eigenen PostgreSQL-Installation genügen eine Rolle und die Datenbanken `okun` und `okun_test`; die Verbindungen stehen danach in `.env`.

4. Umgebung anlegen, anpassen und in die Shell laden (das Laden in jeder neuen Shell wiederholen):

   ```sh
   cp .env.example .env
   set -a && . ./.env && set +a
   ```

5. Datenbankschema anlegen – auch nach jeder Aktualisierung, das Programm migriert beim Start nicht von selbst:

   ```sh
   npm run migrate
   ```

6. Erstes Verwaltungskonto anlegen. Das Startkennwort wird einmal angezeigt:

   ```sh
   npm run cli -- nutzer anlegen <e-mail>
   ```

7. Starten – Oberfläche mit Hintergrundaufgaben unter <http://127.0.0.1:8080>:

   ```sh
   npm run dev
   ```

Wie im Betrieb, aus dem übersetzten Programm:

```sh
npm run build
node dist/cli.js migrate
node dist/cli.js serve --mit-worker
```

Vollständig in Containern (Datenbank, Migration, Anwendung): `docker compose up --build -d`. Einzelheiten und die Prüfinstanz als eigener Dienst stehen im Kopf von `docker-compose.yml`.

## Prüfen

```sh
npm run typecheck             # Typprüfung
npm run lint                  # ESLint
npm test                      # alle Tests (brauchen TEST_DATABASE_URL, Chromium und openssl)
npm run check                 # Typprüfung, Lint und Tests nacheinander
npm run cli -- qa abdeckung   # Routen ohne Funktionsschlüssel, Funktionen ohne Prüffall
```

Dieselben Schritte laufen bei jedem Push (`.github/workflows/ci.yml`).

## Kommandozeile

`npm run cli -- <befehl>` in der Entwicklung, `node dist/cli.js <befehl>` nach dem Build; `--help` zeigt alle Befehle.

| Befehl                                                                                | Zweck                                                                                                   |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `migrate`                                                                             | Datenbankschema anlegen oder aktualisieren                                                              |
| `nutzer anlegen <e-mail> [--rolle admin\|operator\|viewer]`                           | Konto anlegen                                                                                           |
| `serve [--mit-worker] [--mit-pruefung]`                                               | Oberfläche starten, wahlweise mit Hintergrundaufgaben und Prüfinstanz                                   |
| `worker [--mit-pruefung]`                                                             | nur Hintergrundaufgaben (Radar, Leitagent)                                                              |
| `radar startliste <datei.yaml>`                                                       | Anbieter und Quellen anlegen oder aktualisieren                                                         |
| `radar abrufen [--alle]`, `radar bewerten`, `radar bericht`                           | Quellen abrufen, bewerten, Marktübersicht ausgeben                                                      |
| `radar status [--probleme]`, `radar luecken`                                          | Quellenstatus und offene Datenanforderungen                                                             |
| `radar selbsttest`                                                                    | Testsignal von der Erfassung bis zur Empfehlung                                                         |
| `import <art> <datei.csv>`                                                            | eigene Daten einlesen; Arten: `catalog`, `crm_deals`, `finance_projects`, `lead_times`, `analog_series` |
| `regeln pruefen [datei]`                                                              | Regeldatei prüfen                                                                                       |
| `produkt anlegen <datei.yaml>`, `produkt liste`                                       | Produkte mit Repository, Hosting und Domains registrieren                                               |
| `geheimnis setzen <NAME>`, `geheimnis liste`                                          | Zugangswerte in die geschützte Ablage legen – Eingabe verdeckt, nie als Argument                        |
| `auftrag anlegen …`, `auftrag freigeben <nr>`, `auftrag liste`, `auftrag zeigen <nr>` | Aufträge des Leitagenten                                                                                |
| `auftrag fortsetzen <nr>`, `auftrag abbrechen <nr> --grund "…"`                       | Auftrag nach behobenem Hindernis wieder aufnehmen oder abbrechen                                        |
| `auftrag zuruecknehmen <nr> --grund "…"`                                              | Release eines Auftrags zurücknehmen: Produktion auf den Stand davor setzen und prüfen                   |
| `qa lauf --ziel <produkt>`, `qa status`, `qa abdeckung`                               | Prüflauf ausführen, Ergebnisse und Abdeckung ansehen                                                    |
| `qa konto …`, `qa dienst`                                                             | Testkonto hinterlegen; Prüfinstanz als eigener Dienst                                                   |

## Hinweise

- Zugangswerte gehören in `.env` (nicht eingecheckt) oder in die geschützte Ablage, nie ins Repository und nie in Protokolle. Reale Stamm- und Geschäftsdaten liegen unter `daten/` und bleiben außerhalb des Repositorys.
- Unter Ubuntu ab 23.10 sperrt AppArmor in der Vorgabe die Namensräume, die Chromium als normaler Nutzer für seine Sandbox braucht; der Browser des Leitagenten startet dann nicht („No usable sandbox“). `.github/workflows/ci.yml` zeigt die Abhilfe für Prüfumgebungen, das `Dockerfile` den Weg für Container.
- `Dockerfile`, `docker-compose.yml` und `.railway/railway.ts` sind Vorschläge; ihr Prüfstand steht jeweils im Kopf der Datei.
