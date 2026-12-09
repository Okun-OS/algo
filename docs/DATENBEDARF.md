# Datenbedarf des Wettbewerber-Radars

Für jede zugesagte Bewertung steht hier, welche Daten sie braucht, was davon vorliegt und was fehlt – mit Quelle, Schnittstelle, Bibliothek, Export oder Freigabe und der Funktion, die davon abhängt. Dieselbe Prüfung läuft im Betrieb bei jeder Bewertung: Fehlende oder zu dünne Daten führen zu einer Datenanforderung unter „Datenbedarf“ (`okun radar luecken`), und der betroffene Teil der Bewertung wird als „nicht verfügbar“ oder „nicht bewertbar“ ausgewiesen statt geschätzt. Fiktive Werte kommen nur in Tests vor; als Testdaten gekennzeichnete Importe fließen in keine produktive Bewertung ein.

Die Mindestwerte stehen in der Regelversion `rules/okun-regeln-0.1.0.yaml` und sind **Vorschläge** bis zur Bestätigung durch OKUN. Solange eine Bewertung unbestätigte Parameter nutzt, ist ihre Empfehlung als „vorläufig“ gekennzeichnet.

## Stand mit realen Daten (9. Dezember 2026)

Grundlage ist eine vorgeschlagene Startliste mit 68 Anbietern aus dem DACH-Raum (eine öffentliche Angebots- oder Startseite je Anbieter). Die Liste liegt nicht im Repository und ist von OKUN zu bestätigen.

| Segment             | Bekannte Anbieter | Im Zeitraum prüfbar | Einstufung der Stichprobe             |
| ------------------- | ----------------- | ------------------- | ------------------------------------- |
| gesamt              | 68                | 66                  | belastbar                             |
| Softwareentwicklung | 33                | 31                  | belastbar                             |
| Digitalisierung     | 32                | 31                  | belastbar                             |
| KI                  | 22                | 22                  | eingeschränkt belastbar               |
| Automatisierung     | 8                 | 8                   | nicht belastbar (mindestens 10 nötig) |

Zwei Quellen waren aus der Entwicklungsumgebung nicht erreichbar; beide sind als Lücke ausgewiesen. Beispiel aus der Bewertung: „KI-Agenten und agentische Automatisierung“ ist bei 37 von 66 prüfbaren Anbietern belegt (Segment gesamt), jeder gezählte Anbieter mit Quelle, Prüfzeitpunkt und wörtlichem Beleg.

Alle 140 Empfehlungen stehen derzeit auf **„nicht bewertbar“**: Die Marktverbreitung ist gemessen, aber ohne Leistungskatalog, Vertriebs-, Abrechnungs- und Vorlaufdaten lässt sich weder die Relevanz für einen OKUN-Bereich noch Wirkung, Zeitfenster oder Wirtschaftlichkeit belegen. Das ist das vorgesehene Verhalten, kein Fehler.

## Bedarf je Bewertung

### 1. Marktverbreitung je Merkmal

- **Funktion:** Anteil der prüfbaren Anbieter eines Segments, bei denen ein Merkmal im Zeitraum beobachtet wurde, mit Zähler, Nenner und Veränderung zum Vorzeitraum.
- **Felder:** Anbieter (Domain), Quelle (Adresse, Rolle, Perspektive), Prüfzeitpunkt, Inhalts-Fingerabdruck, erkannte Merkmale mit Textbeleg.
- **Historie, Aktualität, Abdeckung:** ein vollständiger Vorzeitraum für die Veränderung; mindestens eine erfolgreiche Prüfung je Anbieter in 90 Tagen; mindestens 60 % der bekannten Anbieter des Segments prüfbar.
- **Vergleichsgruppe und Mindestmenge:** alle Anbieter desselben Segments, bei denen das Merkmal im selben Zeitraum prüfbar war. Unter 10 Anbietern nicht belastbar, ab 10 eingeschränkt, ab 30 belastbar. Begründung: Unsicherheit eines Anteils (Wilson, 95 %) im ungünstigsten Fall etwa ±26 Anteilspunkte bei 10, ±17 bei 30, ±13 bei 50 Anbietern.
- **Liegt vor:** öffentliche Angebotsseiten der Startliste; Abruf mit Beachtung von robots.txt und Nutzungsvorbehalten.
- **Fehlt:**

| Was fehlt                                                      | Quelle, Schnittstelle oder Freigabe                                                                                                                                                                       | Abhängige Funktion                                                                                                             | Nächster Schritt                                                                                                                                                                      |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bestätigte Startliste und Marktregion                          | Liste von OKUN (Name, Domain, Adressen der Angebots- und Preisseiten); DACH ist ein Vorschlag                                                                                                             | Vergleichsgruppe jeder Verbreitungsaussage                                                                                     | Vorgeschlagene Liste prüfen, ergänzen, bestätigen                                                                                                                                     |
| Mehr Anbieter im Segment Automatisierung (8 von mindestens 10) | Erweiterung der Startliste                                                                                                                                                                                | Verbreitung im Segment Automatisierung                                                                                         | Mindestens 2 weitere Anbieter benennen                                                                                                                                                |
| Preis- und Produktseiten je Anbieter                           | Weitere Adressen je Anbieter in der Startliste                                                                                                                                                            | Änderungen an öffentlich sichtbaren Preisen und Produktfunktionen                                                              | Adressen ergänzen                                                                                                                                                                     |
| Laufende Entdeckung neuer Anbieter                             | Such-Schnittstelle (angebunden: Brave Search API, `BRAVE_SEARCH_API_KEY`, nutzungsabhängige Gebühr) oder Verzeichnisseiten (`okun radar verzeichnis <url>`)                                               | Entdeckung weiterer relevanter Anbieter                                                                                        | Schlüssel bereitstellen oder Verzeichnisseiten benennen                                                                                                                               |
| Vorzeitraum und Zeitreihen                                     | Archivkopien des Internet Archive (Wayback Machine, kostenfrei); angebunden, aber abgeschaltet (`OKUN_WAYBACK=0`)                                                                                         | Veränderung zum Vorzeitraum, Zeitreihen, Vergleichsfälle                                                                       | Nutzungsbedingungen prüfen und Nutzung freigeben                                                                                                                                      |
| Anzeigen                                                       | Meta Ad Library (Schnittstelle mit bestätigtem Entwicklerkonto und Zugriffstoken), Google Ads Transparency Center (keine offizielle Schnittstelle bekannt; nur manuelle Erfassung oder ein Drittanbieter) | Sichtbarkeit je Anbieter; nach der Regel zählen mehrere Anzeigen eines Anbieters als ein Anbieter und belegen nur Sichtbarkeit | Plattformen priorisieren, Zugriffsweg entscheiden; noch **nicht angebunden**                                                                                                          |
| Social Media und Expertenprofile, getrennte Feed-Perspektiven  | Öffentliche Unternehmens- und Personenprofile; der automatische Abruf ist bei den meisten Plattformen durch Nutzungsbedingungen eingeschränkt                                                             | Positionierung und Vertriebsansätze; Abgleich unterschiedlicher Perspektiven                                                   | Plattformen und zulässigen Zugriffsweg festlegen (Schnittstelle, Export oder manuelle Erfassung); noch **nicht angebunden**. Das Datenmodell führt die Perspektive je Quelle bereits. |
| Kontaktangabe des Radars                                       | `OKUN_CONTACT` oder `OKUN_RADAR_USER_AGENT`                                                                                                                                                               | Erreichbarkeit für Seitenbetreiber                                                                                             | Adresse festlegen                                                                                                                                                                     |
| Geprüfte Stichprobe realer Seiten                              | Vorschlag: 30 zufällig gewählte Seiten, je Seite die tatsächlich zutreffenden Merkmale, von einer fachkundigen Person eingetragen                                                                         | Messung der Zuverlässigkeit der Merkmalserkennung; Schärfung der Muster                                                        | Stichprobe prüfen lassen                                                                                                                                                              |

### 2. Zuordnung zum OKUN-Angebot

- **Funktion:** betroffener Bereich (Systems, Workforce, Growth), Relevanz und Stand des eigenen Angebots je Merkmal.
- **Felder:** `bereich, angebot_schluessel, name, beschreibung, zielgruppen, merkmale, preismodell, preis, waehrung, status`.
- **Historie, Aktualität, Abdeckung:** jeder Import ist ein vollständiger Katalogstand, frühere bleiben erhalten; Aktualisierung bei jeder Änderung des Angebots, mindestens quartalsweise bestätigt; alle Angebote und Fähigkeiten der drei Bereiche.
- **Fehlt:** der Leistungskatalog. Quelle: bestehende Angebotsübersicht oder Preisliste, zuständige Person. Abhängig: Zuordnung eines Signals zu einem Bereich und jede Relevanzaussage – ohne Katalog bleibt alles bereichsübergreifend und „nicht bewertbar“.
- **Nächster Schritt:** Katalog als CSV mit den genannten Feldern bereitstellen; Import über Datenbedarf → Importe oder `okun import catalog <datei.csv>`.

### 3. Wirkung für OKUN

- **Funktion:** Vergleich der Abschlussquote entschiedener Angebote mit und ohne Merkmal im selben Bereich. Öffentliche Anzeigenaktivität belegt nur Sichtbarkeit.
- **Felder:** `id, bereich, angebot_schluessel, merkmale, zielgruppe, qualifiziert_am, angebot_am, entschieden_am, ergebnis, absagegrund, wert, waehrung`.
- **Historie, Aktualität, Abdeckung:** 24 Monate vor dem Bewertungszeitpunkt; monatlicher Export oder laufende Anbindung; alle entschiedenen Angebote des Bereichs.
- **Vergleichsgruppe und Mindestmenge:** entschiedene Angebote desselben Bereichs ohne das Merkmal; mindestens 20 je Gruppe, darunter überdeckt die Zufallsschwankung übliche Unterschiede.
- **Fehlt:** Vertriebsdaten. Quelle: Export aus dem CRM oder der vorhandenen Vertriebstabelle; zu benennen sind System, Pipeline, Felder je Bereich und zuständige Person. Eine direkte Anbindung an das CRM ist erst möglich, wenn das System feststeht. Alternative: Ein bezahlter Pilot liefert den ersten Nachweis der Zahlungsbereitschaft.
- **Nächster Schritt:** Export als CSV bereitstellen (`okun import crm_deals <datei.csv>`).

### 4. Nachfragefenster und Vorlauf

- **Funktion:** erwartete Restdauer der Nachfrage aus historischen Vergleichsfällen, abgeglichen mit dem frühesten bezahlten Pilot und dem frühesten regulär verkaufbaren Angebot.
- **Felder:** Zeitreihen der Vergleichsmerkmale (Stichtag, Zähler, Nenner); je Bereich und Merkmal `pilot_tage, verkaufsreife_tage, aufwand_tage, grundlage (gemessen | geschaetzt | annahme), autor`.
- **Historie und Mindestmenge:** 8 Jahre Rückblick; mindestens 3 Vergleichsfälle mit auswertbarer Zeitreihe, die das heutige Verbreitungsniveau erreicht haben.
- **Fehlt:**
  - Vergleichsfälle (derzeit 0 von 3). Quellen: Archivkopien der Angebotsseiten (Internet Archive, nach Freigabe: `okun radar historie`), datierte Branchenberichte mit Zeitreihen als CSV (`okun import analog_series`, je nach Herausgeber kostenpflichtig), eigene Vertriebsdaten früherer Angebote. Abhängig: Einschätzung kurzes oder mehrjähriges Fenster; ohne sie bleibt das Fenster „unbestimmt“.
  - Vorlaufzeiten. Quelle: gemessene Vorlaufzeiten vergleichbarer Projekte aus der Projekterfassung oder eine als Schätzung ausgewiesene Angabe der verantwortlichen Person (`okun import lead_times`). Abhängig: Abgleich des Fensters mit beiden Terminen und dem gebundenen Aufwand.

### 5. Wirtschaftlichkeit

- **Funktion:** gemessener Deckungsbeitrag je gebundener Kapazität für Projekte mit dem Merkmal, verglichen mit einer Schwelle oder dem Bereichsdurchschnitt.
- **Felder:** `id, bereich, angebot_schluessel, merkmale, pilot, entschieden_am, erste_rechnung_am, abgeschlossen_am, umsatz, direkte_kosten, aufwand_tage, waehrung`.
- **Mindestmenge:** 5 abgerechnete Projekte mit dem Merkmal im Betrachtungszeitraum.
- **Fehlt:**
  - Abrechnungs- und Aufwandsdaten. Quelle: Export aus Abrechnung und Projekt- oder Zeiterfassung (`okun import finance_projects`); zu bestätigen ist die Definition der direkten Kosten.
  - Zwei Festlegungen, ohne die der Teil als „nicht festgelegt“ ausgewiesen wird: der einheitliche Betrachtungszeitraum (Vorschlag 12 Monate) und die Entscheidungsschwelle für den Deckungsbeitrag je Personentag. Währung (EUR) und Kapazitätseinheit (Personentag) sind Vorschläge.

## Bibliotheken und technische Voraussetzungen

| Baustein                                                              | Zweck                                                                                             | Stand                                                                         |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Chromium über Playwright                                              | Seiten, die ihren Inhalt erst im Browser aufbauen; Browser-Sitzungen des Leitagenten; Prüfinstanz | eingebunden                                                                   |
| cheerio                                                               | Auswertung des abgerufenen HTML                                                                   | eingebunden                                                                   |
| Brave Search API                                                      | Entdeckung neuer Anbieter                                                                         | angebunden, Schlüssel fehlt                                                   |
| Internet Archive (Wayback)                                            | Historie und Vergleichsfälle                                                                      | angebunden, Freigabe fehlt; gegen den echten Dienst noch nicht geprüft        |
| Meta Ad Library, Google Ads Transparency Center, Social-Media-Profile | Anzeigen und Positionierung                                                                       | nicht angebunden, siehe oben                                                  |
| CRM-, Abrechnungs- und Zeiterfassungssystem                           | eigene Zahlen                                                                                     | Import über CSV vorhanden; direkte Anbindung, sobald die Systeme benannt sind |

## Was vor der produktiven Abnahme zu validieren ist

- Mindestwerte und Schwellen der Regelversion mit den dann vorliegenden realen Daten prüfen und bestätigen; bestätigte Werte kommen in eine neue Regelversion.
- Merkmalsliste (Taxonomie) und Erkennungsmuster an einer Stichprobe realer Seiten von Hand gegenprüfen: Die Erkennung arbeitet mit festen Mustern auf dem Seitentext; ihre Trefferquote ist bisher nicht gemessen, und der Realdatenlauf zeigt Fehlzuordnungen ([OFFENE_PUNKTE.md](OFFENE_PUNKTE.md), Abschnitt 4.1). Bis dahin sind die Anteile als Erwähnungen zu lesen, nicht als geprüfte Angebote.
- Rechtliche Prüfung des automatischen Abrufs (Nutzungsbedingungen, Text und Data Mining, Datenschutz bei Personenprofilen).
- Rücktest mit echtem früherem Stichtag, sobald Archivdaten freigegeben sind: Er nutzt nur, was zum damaligen Zeitpunkt verfügbar war.
