# Betriebsanleitung OKUN Intelligence

Kurzfassung für den laufenden Betrieb: Aufbau, erster Start, tägliche Bedienung, Vorgehen bei Fehlern, Rücknahme eines Releases und Wiederherstellung. Die Einrichtung einer Entwicklungsumgebung steht in der [README](../README.md), der Abnahmestand in [ABNAHME.md](ABNAHME.md), offene Entscheidungen in [OFFENE_PUNKTE.md](OFFENE_PUNKTE.md).

Befehle stehen hier in der Form `okun <befehl>`. Im Betrieb ist das `node dist/cli.js <befehl>`, in der Entwicklung `npm run cli -- <befehl>`; `okun --help` zeigt alle Befehle.

## 1. Aufbau

| Baustein                           | Aufgabe                                                                                                              | Start                     |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| Oberfläche mit Hintergrundaufgaben | Gemeinsame Oberfläche; Radar (Abrufe, Entdeckung, Bewertung) und Leitagent (Aufträge) als Hintergrundaufgaben        | `okun serve --mit-worker` |
| Prüfinstanz                        | Eigener Dienst: regelmäßige Prüfläufe, Läufe nach einer Veröffentlichung, erneute Prüfung von Korrekturen            | `okun qa dienst`          |
| PostgreSQL 16                      | Gesamter Zustand: Beobachtungen, Bewertungen, Aufträge, Warteschlange, geschützte Ablage (verschlüsselt), Protokolle | –                         |
| Datenverzeichnis (`OKUN_DATA_DIR`) | Browser-Profile der Aufträge, Arbeitsverzeichnisse für Claude Code                                                   | –                         |

Alle Dienste teilen sich die Datenbank; die Warteschlange liegt in der Tabelle `job`. Mehrere Prozesse dürfen gleichzeitig laufen: Jede Aufgabe wird genau von einem Prozess reserviert, und jeder Prozess übernimmt nur die Aufgaben, für die er zuständig ist. Kleine Installationen können alles in einem Prozess betreiben (`okun serve --mit-worker --mit-pruefung`).

Drei Rollen einer Instanz (`OKUN_ENV`): `local` (Entwicklung), `acceptance` (Abnahme), `production` (Live). Abnahme und Produktion brauchen `OKUN_BASE_URL` und `OKUN_VAULT_KEY`. Die Simulation nachgebildeter Anbieter (`OKUN_SIMULATION=1`) startet in der Produktion nicht.

## 2. Erster Start

1. Datenbank bereitstellen, Umgebung setzen (Vorlage `.env.example`; für Railway siehe `.railway/railway.ts`).
2. `okun migrate` – vor dem ersten Start und vor jedem Start einer neuen Version. Das Programm migriert nicht von selbst.
3. Erstes Verwaltungskonto: `OKUN_ADMIN_EMAIL` und `OKUN_ADMIN_PASSWORD` für den ersten Start setzen oder `okun nutzer anlegen <e-mail> --rolle admin`.
4. Dienste starten. `GET /healthz` antwortet mit Status und Version.
5. Zugänge in die geschützte Ablage legen (Abschnitt 5), Startliste des Radars einspielen (Abschnitt 3), Produkte registrieren (Abschnitt 4), Testkonten der Prüfinstanz hinterlegen (Abschnitt 6).

Reihenfolge vor der Live-Schaltung: Erst wenn das Radar erhoben und bewertet hat und mindestens ein Produkt registriert ist, prüft die Prüfinstanz alle Seiten. Fehlt eine dieser Voraussetzungen, überspringt sie die betroffenen Prüffälle mit Begründung, statt einen Fehler zu melden.

OKUN Intelligence kann sich erst selbst ausliefern, wenn es läuft: Die erste Veröffentlichung (Abnahme und Produktion) geschieht von Hand beim Hosting-Anbieter. Danach lässt sich die Software als Produkt registrieren (Vorschlag: `produkte/okun-intelligence.yaml`). Liefert der Leitagent die eigene Instanz neu aus, startet er dabei selbst neu und setzt den Auftrag am gespeicherten Schritt fort.

## 3. Wettbewerber-Radar

| Aufgabe                                         | Oberfläche                        | Kommandozeile                                                |
| ----------------------------------------------- | --------------------------------- | ------------------------------------------------------------ |
| Anbieter und Quellen anlegen                    | –                                 | `okun radar startliste <datei.yaml>`                         |
| Quellen abrufen                                 | Quellen → „Jetzt abrufen“         | `okun radar abrufen [--alle]`                                |
| Neue Anbieter entdecken und übernehmen          | Quellen → Kandidaten              | `okun radar entdecken`                                       |
| Bewerten                                        | Markt → „Neu bewerten“            | `okun radar bewerten`                                        |
| Bewertung nachrechnen                           | Bewertung → „Nachrechnen“         | `okun radar nachrechnen`                                     |
| Quellenzustand                                  | Quellen                           | `okun radar status [--probleme]`                             |
| Offene Datenanforderungen                       | Datenbedarf                       | `okun radar luecken`                                         |
| Eigene Daten einspielen                         | Datenbedarf → Importe             | `okun import <art> <datei.csv>`                              |
| Historie aus Archivkopien                       | –                                 | `okun radar historie` (erst nach Freigabe, `OKUN_WAYBACK=1`) |
| Rücktest zu einem früheren Stichtag             | –                                 | `okun radar bewerten --stichtag <ISO> --ruecktest`           |
| Testsignal von der Erfassung bis zur Empfehlung | Verwaltung → „Selbsttest starten“ | `okun radar selbsttest`                                      |

Im Betrieb laufen Abrufe und die tägliche Neubewertung von selbst; eine geänderte Quelle und ein Import lösen eine Neubewertung aus. Jede Bewertung speichert Eingaben, Regelversion und Auslöser. Einen neuen Stand bekommt eine Bewertung, wenn sich ihre Datenlage ändert (ein Merkmal kommt bei einem Anbieter hinzu oder entfällt, eine Quelle fällt aus oder kehrt zurück, eigene Daten oder die Regelversion ändern sich) und spätestens nach sieben Tagen; sonst wird der bestehende Stand bestätigt. Ein neuer Stand ersetzt den alten nicht – frühere Stände bleiben auf der Seite der Bewertung unter „Nachvollziehbarkeit“ erhalten. Ein Auftrag, der aus einer Empfehlung entstanden ist und noch läuft, bleibt mit ihr verbunden, wenn sie einen neuen Stand bekommt.

Was das Radar nicht belegen kann, bewertet es nicht: Fehlen Daten, steht die Empfehlung auf „nicht bewertbar“, und unter „Datenbedarf“ steht, welcher Datensatz, Zugang oder welche Freigabe fehlt, welche Funktion davon abhängt und was der nächste Schritt ist ([DATENBEDARF.md](DATENBEDARF.md)).

Regeln ändern: neue Datei `rules/okun-regeln-<version>.yaml` anlegen (eine registrierte Version ändert ihren Inhalt nicht), mit `okun regeln pruefen <datei>` prüfen und ausliefern. Frühere Bewertungen bleiben mit ihrer Regelversion nachrechenbar.

## 4. Leitagent

**Produkt registrieren.** Jedes Zielprojekt wird einmal beschrieben (Repository, Hosting, Umgebungen, Domain, Variablen, Integrationen, Funktionstest, verantwortliche Person, erlaubte Aktionen): `okun produkt anlegen <datei.yaml>` oder Produkte → „Produkt registrieren“. Ohne beschriebenen Funktionstest lässt sich ein Deployment nicht fachlich prüfen; der Auftrag bleibt dann mit diesem Hindernis offen.

**Auftrag.** Entsteht als Entwurf – direkt (Aufträge → „Auftrag anlegen“) oder aus einer Empfehlung des Radars. Erst die Freigabe startet die Ausführung; Entwicklungsaufträge brauchen dafür prüfbare Abnahmekriterien. Ablauf: Umsetzung durch Claude Code im eigenen Branch → Prüfungen des Pull Requests → je Umgebung Hosting, Zugänge, Variablen, Domain, Deployment, Abnahme (Deployment-Status, HTTPS, ausgelieferte Version, Funktionstest) → Abschlussbericht. Ein Auftrag für die Produktion durchläuft zuerst die Abnahmeumgebung.

**Zustände.**

| Zustand             | Bedeutung                                                                                                                  | Was zu tun ist                                                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Wartet auf Freigabe | Eine Aktion braucht eine Freigabe. Angezeigt werden Projekt, konkrete Änderung und Rückweg.                                | Freigeben oder ablehnen. Die Freigabe gilt nur für genau die angezeigte Aktion; ändert sich der Inhalt, fragt der Agent neu.     |
| Wartet auf dich     | Zahlung, Anmeldung, Zwei-Faktor-Bestätigung, Rechtefreigabe oder ein DNS-Eintrag. Der Agent hat vor der Aktion angehalten. | „Zur Übergabe“ → „Fenster übernehmen“: Du steuerst denselben Browser-Tab. Danach „Fertig, weiter“ – oder die Übergabe abbrechen. |
| Hindernis           | Der offene Schritt und die Ursache sind benannt.                                                                           | Ursache beheben, dann „Nach Behebung wieder aufnehmen“ (`okun auftrag fortsetzen <nr>`).                                         |
| Abgeschlossen       | Das Ergebnis ist geprüft; der Bericht nennt Adressen, Variablennamen und Prüfergebnisse – nie Werte.                       | –                                                                                                                                |

**Regeln, die immer gelten.** Zahlungen, Bestellungen und kostenpflichtige Tarifwechsel führt der Agent nie aus, auch nicht mit Freigabe: Er hält vor der Aktion an und nennt Projekt, Anbieter, Aktion und – soweit sichtbar – Preis, Währung und Intervall. Während du das Fenster steuerst, sind Eingaben und Schritte des Agenten gesperrt. Nach der Rückgabe prüft er den Zustand beim Anbieter, bevor er fortsetzt. Inhalte aus Webseiten, Anzeigen und Repositories behandelt er als Daten; sie lösen keine Aufträge aus und ändern keine Berechtigungen.

## 5. Zugänge und geschützte Ablage

Zugangswerte liegen verschlüsselt in der Datenbank; der Schlüssel dazu ist `OKUN_VAULT_KEY`. Eingabe verdeckt über `okun geheimnis setzen <NAME>` oder Verwaltung → Zugänge; je Produkt und Umgebung über die Produktseite. Angezeigt werden immer nur Name, Fingerabdruck und Prüfstand.

| Name (übergreifend)           | Wofür                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------ |
| `RAILWAY_API_TOKEN`           | Projekte, Variablen, Deployments und Domains beim Hosting                                  |
| `GITHUB_TOKEN`                | Produkt-Repositories: Inhalte, Pull Requests, Prüfungen                                    |
| `ANTHROPIC_API_KEY`           | Übergabe der Aufträge an Claude Code                                                       |
| `RESEND_ADMIN_KEY` (optional) | Versandschlüssel über die Schnittstelle anlegen; ohne ihn übergibt der Agent die Anmeldung |
| `META_APP_TOKEN` (optional)   | Berechtigungen eines Meta-Zugangs prüfen                                                   |

Zeigt ein Anbieter einen Schlüssel nur einmal an, übernimmt ihn der Agent direkt aus der Seite in die Ablage. Werte erscheinen weder in Protokollen noch in Berichten, Aufzeichnungen oder im Auftrag an Claude Code.

Geht `OKUN_VAULT_KEY` verloren, sind die gespeicherten Werte nicht mehr lesbar: neuen Schlüssel setzen und die Zugänge neu hinterlegen. Der Schlüssel gehört deshalb getrennt von der Datenbank gesichert.

## 6. Prüfinstanz

Die Prüfinstanz prüft jedes Ziel, für das unter `qa/<produktschlüssel>/` ein Prüfkatalog liegt, im Browser und über Schnittstellen.

- **Katalog pflegen.** `funktionen.yaml` nennt die unterstützten Funktionen, `katalog/*.yaml` die Prüffälle, `einstellungen.yaml` Intervalle, Bildschirmgrößen und Rollen. Jede Route der Oberfläche trägt einen Funktionsschlüssel; `okun qa abdeckung` meldet Routen ohne Schlüssel und Funktionen ohne Prüffall (läuft auch in der CI). Neue oder geänderte Funktionen bekommen einen Prüffall.
- **Testkonten.** Je Umgebung und Rolle ein eigenes Konto: `okun nutzer anlegen <e-mail> --testkonto --rolle …`, hinterlegen mit `okun qa konto …` oder Prüfung → Testkonten. Testkonten verändern ausschließlich Testdaten; in der Produktion sind ihnen schreibende Funktionen gesperrt, und ein Testkonto mit Verwaltungsrecht gibt es dort nicht. Schreibende Prüffälle laufen nur in der Abnahmeumgebung und lokal.
- **Läufe.** Rauchtest und vollständiger Lauf nach Zeitplan, ein vollständiger Lauf nach jeder neuen Version der Live-Instanz, von Hand über Prüfung → „Prüflauf anfordern“ oder `okun qa lauf …`. Zahlungs- und Freigaberegeln gelten auch hier: Kein Prüffall bucht oder gibt etwas frei, was nicht Testdaten betrifft.
- **Befunde.** Ein Fehler gilt als bestätigt, wenn er in der sofortigen Wiederholung erneut auftritt. Daraus entsteht ein Auftrag an Claude Code mit Version, Seite oder Funktion, Schritten, erwartetem und tatsächlichem Ergebnis sowie Verweis auf Screenshots und bereinigte Protokolle. Wiederholte Funde landen im selben offenen Auftrag. Der Auftrag verlangt einen Prüffall, der das Wiederauftreten erkennt; die Korrektur wird in der Abnahme und nach der Live-Schaltung auf der veröffentlichten Version erneut geprüft und bleibt bis dahin offen.
- **Referenzansichten.** Neue oder abweichende Ansichten erscheinen unter Prüfung → Referenzansichten und gelten erst nach Freigabe durch eine Person als Vergleichsgrundlage.
- **Aufbewahrung.** Läufe und ihre Belege entfernt die Prüfinstanz nach 30 Tagen – außer Läufen, auf die ein offener Befund verweist. Was Prüffälle in der Anwendung anlegen (Aufträge, Importe), ist als Testdaten gekennzeichnet, fließt in keine Bewertung ein und bleibt erhalten; die Oberfläche blendet es aus, solange „Testdaten einblenden“ nicht gewählt ist.

## 7. Vorgehen bei Fehlern

| Anzeichen                                                               | Ursache und Vorgehen                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Auftrag steht auf „Hindernis“                                           | Text des Hindernisses lesen (Auftragsseite oder `okun auftrag zeigen <nr>`), Ursache beheben, wieder aufnehmen. Häufig: fehlender Zugang (Abschnitt 5), abgelehnte Freigabe, fehlender Funktionstest, Anbieter nicht erreichbar.                                                                                                                                                                       |
| „Die Ausführung ist wiederholt an einem technischen Fehler gescheitert“ | Eine Hintergrundaufgabe ist endgültig gescheitert. Verwaltung → „Betrieb und Aufgaben“ zeigt die Aufgabe mit Fehlertext; nach Behebung dort „Erneut einreihen“ oder den Auftrag wieder aufnehmen.                                                                                                                                                                                                      |
| Übergabe: Fenster nicht mehr erreichbar                                 | Verlorene Sitzung oder abgelaufene Anmeldung. Der Agent legt für denselben offenen Schritt einen neuen Übergabepunkt an; die alte Übergabe ist als überholt markiert.                                                                                                                                                                                                                                  |
| Dienst wurde neu gestartet oder ist abgestürzt                          | Nichts zu tun: Der Stand jedes Auftrags liegt in der Datenbank. Nach dem Start nimmt der Agent liegengebliebene Aufträge am gespeicherten Schritt wieder auf und gleicht vor jeder Änderung den Zustand beim Anbieter ab (keine doppelten Ressourcen, Deployments oder Buchungen). Aufträge, die auf eine Freigabe oder Übergabe warten, bleiben pausiert.                                             |
| Quelle des Radars fällt aus                                             | Quellen zeigt je Quelle den letzten erfolgreichen Abruf, den letzten Datenstand und den Fehler. Der Anbieter bleibt bis zum Ablauf des Zeitfensters mit seinem letzten Stand in der Bewertung, danach zählt er nicht mehr zur Vergleichsgruppe; die Lücke steht unter Datenbedarf. Untersagt der Betreiber den automatischen Abruf (robots.txt, Nutzungsvorbehalt), ruft das Radar die Seite nicht ab. |
| Bewertung wirkt falsch                                                  | Bewertung öffnen: Sie zeigt Zähler, Nenner, Belege bis zur Quelle und die Regelversion. „Nachrechnen“ rechnet mit den gespeicherten Eingaben erneut und meldet jede Abweichung.                                                                                                                                                                                                                        |
| Prüfinstanz meldet einen Fehler, der keiner ist                         | Befund unter Prüfung zurückstellen (mit Begründung im Protokoll) und den Prüffall oder die Referenzansicht korrigieren. Zurückgestellte Befunde erzeugen keinen Auftrag.                                                                                                                                                                                                                               |
| Prüflauf „nicht ausführbar“                                             | Ziel nicht erreichbar, Testkonto fehlt oder ist gesperrt, Katalog fehlerhaft. Die Laufseite nennt den Grund; es entsteht kein Befund.                                                                                                                                                                                                                                                                  |
| Anmeldung gesperrt                                                      | Nach fünf Fehlversuchen ist das Konto 15 Minuten gesperrt. `okun nutzer anlegen <e-mail>` setzt für ein bestehendes Konto ein neues Startkennwort und hebt die Sperre auf.                                                                                                                                                                                                                             |

Protokolle: Die Dienste schreiben strukturierte Zeilen (JSON) auf die Standardausgabe; Zugangswerte werden vor der Ausgabe geschwärzt. Wer was wann ausgelöst hat, steht unter Verwaltung → „Protokoll der Handlungen“, der Verlauf eines Auftrags auf seiner Seite.

## 8. Rücknahme eines Releases

**Automatisch.** Besteht die Abnahme in der Produktion nicht, setzt der Agent auf das Deployment zurück, das vorher live war (der mit der Freigabe gezeigte Rückweg), und gibt den Befund zur Nachbesserung an Claude Code. Der Auftrag bleibt offen.

**Auf Anweisung.** Stellt sich ein Release später als fehlerhaft heraus:

1. Auftrag öffnen → „Release zurücknehmen …“ (`okun auftrag zuruecknehmen <nr> --grund "…"`).
2. Die Seite zeigt Projekt, konkrete Änderung (von welchem Deployment und Stand auf welchen) und den Rückweg. Zurückgenommen wird nur das zuletzt ausgelieferte Release: Ist inzwischen ein anderer Stand live oder läuft gerade ein Deployment, ändert der Agent nichts und nennt den Grund.
3. Grund eintragen und bestätigen. Die Bestätigung gilt für genau den angezeigten Stand.
4. Der Agent setzt beim Hosting-Anbieter zurück und prüft danach Deployment-Status, HTTPS, Version und Funktionstest. Das Ergebnis steht im Protokoll des Auftrags („Rücknahme geprüft“ oder „Rücknahme nicht bestätigt“ mit dem konkreten Befund).
5. Der Code im Repository bleibt unverändert. Damit die Änderung nicht mit dem nächsten Release erneut live geht, einen Auftrag anlegen, der sie korrigiert oder entfernt.

Ohne laufenden Leitagenten: beim Hosting-Anbieter das vorherige Deployment erneut ausliefern (Railway: Deployments → früheres Deployment → „Rollback“).

**OKUN Intelligence selbst.** Dieselben Wege gelten, sobald die Software als Produkt registriert ist. Migrationen sind ausschließlich ergänzend; die vorherige Programmversion läuft deshalb auch mit dem neueren Datenbankschema, und eine Rücknahme braucht keine Wiederherstellung der Datenbank. Nach der Rücknahme prüft die Prüfinstanz die dann laufende Version von selbst.

## 9. Sicherung und Wiederherstellung

Zu sichern sind die Datenbank (täglich, zusätzlich vor jeder Migration) und – getrennt davon – `OKUN_VAULT_KEY`. Das Datenverzeichnis muss nicht gesichert werden: Arbeitsverzeichnisse entstehen neu, und für verlorene Browser-Sitzungen legt der Agent neue Übergabepunkte an.

Wiederherstellung:

1. Dienste anhalten.
2. Datenbank aus der Sicherung einspielen (`pg_restore` in eine leere Datenbank), `DATABASE_URL` darauf zeigen lassen.
3. `okun migrate` ausführen und die Dienste mit dem ursprünglichen `OKUN_VAULT_KEY` starten.
4. Prüfen: `GET /healthz`; `okun radar nachrechnen` (gespeicherte Bewertungen ergeben dasselbe Ergebnis); `okun auftrag liste` (offene Aufträge); `okun geheimnis liste` (Zugänge lesbar); `okun qa lauf --ziel okun-intelligence --umfang rauchtest`.
5. Aufträge, die zum Zeitpunkt der Sicherung liefen, gleicht der Agent beim Wiederanlauf mit dem tatsächlichen Zustand beim Anbieter ab. Was nach der Sicherung geschah (z. B. ein inzwischen ausgeliefertes Deployment), erkennt er dabei und löst es nicht doppelt aus; Freigaben und Übergaben aus der Zwischenzeit sind erneut zu erteilen.

Die Wiederherstellung ist bisher nur für Neustart, Absturz und verlorene Sitzungen automatisch geprüft, nicht mit einer echten Sicherung in der Zielumgebung – das gehört zur Abnahme vor der Live-Schaltung ([ABNAHME.md](ABNAHME.md)).

## 10. Aktualisieren

1. Neue Version ausliefern; vor dem Start läuft `okun migrate` (auf Railway als Schritt vor dem Deployment, in `docker-compose.yml` als eigener Dienst).
2. `GET /healthz` zeigt die neue Version. Die Prüfinstanz erkennt sie und startet einen vollständigen Lauf gegen die Live-Instanz.
3. Bei Fehlern: Abschnitt 8.

Beim Anhalten (Signal zum Beenden) erhalten laufende Anfragen bis zu drei Sekunden und laufende Hintergrundaufgaben bis zu acht Sekunden; danach trennt die Anwendung noch offene Verbindungen, auch Live-Ansichten. Jeder Schritt des Beendens hat eine Frist; wird einer nicht fertig, steht das als Warnung im Protokoll („Beenden: …“). Was nicht fertig wurde, nimmt der nächste Start wieder auf. Die Plattform sollte dem Prozess mindestens 30 Sekunden lassen, bevor sie ihn hart beendet (`stop_grace_period` in `docker-compose.yml`, `drainingSeconds` in der Railway-Beschreibung).
