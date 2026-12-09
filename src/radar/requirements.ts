/**
 * Datenbedarf je Bewertung (§9): welche Eingangsdaten eine Bewertung braucht, und –
 * wenn sie fehlen – die konkrete Anforderung an OKUN mit möglichen Quellen, Alternative,
 * Kostenhinweis und nächstem Schritt.
 */

export type EvaluationPart = 'verbreitung' | 'wirkung' | 'zeitfenster' | 'wirtschaftlichkeit' | 'zuordnung' | 'regeln' | 'erfassung';

export interface DataGap {
  /** Stabiler Schlüssel; dieselbe Lücke wird nicht mehrfach angelegt. */
  key: string;
  bewertung: EvaluationPart;
  fehlt: string;
  /** Welche Funktion von den fehlenden Daten abhängt. */
  ermoeglicht: string;
  kandidaten: string[];
  alternative: string | null;
  kosten: string | null;
  naechsterSchritt: string;
}

export interface DataRequirement {
  bewertung: EvaluationPart;
  titel: string;
  funktion: string;
  felder: string[];
  historie: string;
  aktualitaet: string;
  abdeckung: string;
  vergleichsgruppe: string | null;
  mindestmenge: string | null;
}

/** Dokumentierter Bedarf je Bewertung; Mindestwerte stehen in der jeweiligen Regelversion. */
export const DATA_REQUIREMENTS: DataRequirement[] = [
  {
    bewertung: 'verbreitung',
    titel: 'Marktverbreitung je Merkmal',
    funktion: 'Anteil der prüfbaren Anbieter eines Segments, bei denen ein Merkmal im Zeitraum beobachtet wurde, samt Veränderung.',
    felder: ['Anbieter (Domain)', 'Quelle (Adresse, Rolle)', 'Prüfzeitpunkt', 'Inhalts-Fingerabdruck', 'erkannte Merkmale mit Textbeleg'],
    historie: 'Mindestens ein vollständiger Vorzeitraum für die Veränderung; Archivkopien für Zeitreihen.',
    aktualitaet: 'Mindestens eine erfolgreiche Prüfung je Anbieter im Zeitraum (parameter.zeitfenster_tage).',
    abdeckung: 'Anteil der bekannten Anbieter des Segments mit erfolgreicher Prüfung (datenbasis.verbreitung.min_abdeckung).',
    vergleichsgruppe: 'Alle beobachteten Anbieter desselben Segments, bei denen das Merkmal im selben Zeitraum prüfbar war.',
    mindestmenge: 'datenbasis.verbreitung.eingeschraenkt_ab_anbietern / belastbar_ab_anbietern',
  },
  {
    bewertung: 'zuordnung',
    titel: 'Zuordnung zum OKUN-Angebot',
    funktion: 'Betroffener Bereich, Relevanz und Stand des eigenen Angebots je Merkmal.',
    felder: ['bereich', 'angebot_schluessel', 'name', 'beschreibung', 'zielgruppen', 'merkmale', 'preismodell', 'preis', 'waehrung', 'status'],
    historie: 'Jeder Import ist ein vollständiger Katalogstand; frühere Stände bleiben erhalten.',
    aktualitaet: 'Bei jeder Änderung des Angebots; mindestens quartalsweise bestätigt.',
    abdeckung: 'Alle Angebote und Fähigkeiten der drei Bereiche.',
    vergleichsgruppe: null,
    mindestmenge: null,
  },
  {
    bewertung: 'wirkung',
    titel: 'Wirkung für OKUN',
    funktion: 'Vergleich der Abschlussquote entschiedener Angebote mit und ohne Merkmal im selben Bereich.',
    felder: ['id', 'bereich', 'angebot_schluessel', 'merkmale', 'zielgruppe', 'qualifiziert_am', 'angebot_am', 'entschieden_am', 'ergebnis', 'absagegrund', 'wert', 'waehrung'],
    historie: 'parameter.wirkung_zeitraum_monate vor dem Bewertungszeitpunkt.',
    aktualitaet: 'Monatlicher Export oder laufende Anbindung.',
    abdeckung: 'Alle entschiedenen Angebote des Bereichs im Zeitraum.',
    vergleichsgruppe: 'Entschiedene Angebote desselben Bereichs ohne das Merkmal im selben Zeitraum.',
    mindestmenge: 'datenbasis.wirkung.min_entschiedene_angebote_je_gruppe',
  },
  {
    bewertung: 'zeitfenster',
    titel: 'Nachfragefenster und Vorlauf',
    funktion: 'Erwartete Restdauer der Nachfrage aus historischen Vergleichsfällen, abgeglichen mit frühestem bezahlten Pilot und frühester Verkaufsreife.',
    felder: ['Zeitreihen der Vergleichsmerkmale (Stichtag, Zähler, Nenner)', 'bereich', 'merkmal', 'pilot_tage', 'verkaufsreife_tage', 'aufwand_tage', 'grundlage'],
    historie: 'parameter.historie_jahre für Zeitreihen; Vorlaufzeiten aus abgeschlossenen Projekten oder als ausgewiesene Schätzung.',
    aktualitaet: 'Vorlaufangaben bei jeder Kapazitätsänderung.',
    abdeckung: 'Vergleichsfälle aus der eigenen und aus anderen Branchen.',
    vergleichsgruppe: 'Vergleichsfälle, die das heutige Verbreitungsniveau des Merkmals erreicht haben.',
    mindestmenge: 'datenbasis.vergleichsfaelle.min_faelle',
  },
  {
    bewertung: 'wirtschaftlichkeit',
    titel: 'Deckungsbeitrag je gebundener Kapazität',
    funktion: 'Gemessener Deckungsbeitrag je Kapazitätseinheit für Projekte mit dem Merkmal, verglichen mit Schwelle oder Bereichsdurchschnitt.',
    felder: ['id', 'bereich', 'angebot_schluessel', 'merkmale', 'pilot', 'entschieden_am', 'erste_rechnung_am', 'abgeschlossen_am', 'umsatz', 'direkte_kosten', 'aufwand_tage', 'waehrung'],
    historie: 'parameter.betrachtungszeitraum_monate vor dem Bewertungszeitpunkt.',
    aktualitaet: 'Monatlich nach Abrechnungslauf.',
    abdeckung: 'Alle abgerechneten Projekte des Bereichs im Zeitraum.',
    vergleichsgruppe: 'Alle abgerechneten Projekte desselben Bereichs im selben Zeitraum.',
    mindestmenge: 'datenbasis.wirtschaftlichkeit.min_projekte',
  },
];

const AREA_LABEL: Record<string, string> = { systems: 'OKUN Systems', workforce: 'OKUN Workforce', growth: 'OKUN Growth' };
export const areaLabel = (area: string | null): string => (area ? (AREA_LABEL[area] ?? area) : 'bereichsübergreifend');

/** Vorlagen der Datenanforderungen. */
export const gaps = {
  sample(segment: string, have: number, need: number): DataGap {
    return {
      key: `stichprobe:${segment}`,
      bewertung: 'verbreitung',
      fehlt: `Im Segment „${segment}“ waren nur ${have} Anbieter prüfbar; für eine eingeschränkt belastbare Aussage sind mindestens ${need} nötig.`,
      ermoeglicht: 'Einschätzung der Marktverbreitung und ihrer Veränderung.',
      kandidaten: [
        'Startliste um weitere Anbieter des Segments mit Angebots- und Preisseiten erweitern',
        'Such-Schnittstelle zur laufenden Entdeckung neuer Anbieter anbinden',
        'Anzeigenbibliotheken (Meta Ad Library, Google Ads Transparency Center) als zusätzliche Quelle',
      ],
      alternative: 'Segmente zusammenfassen (Auswertung „gesamt“), bis die Liste gewachsen ist.',
      kosten: 'Erweiterung der Startliste: kein Zukauf. Such-Schnittstelle: nutzungsabhängige Gebühr des gewählten Anbieters.',
      naechsterSchritt: `Mindestens ${Math.max(0, need - have)} weitere Anbieter für „${segment}“ benennen (Name, Domain, Adressen der Angebots- und Preisseiten).`,
    };
  },
  coverage(segment: string, checkable: number, known: number, min: number): DataGap {
    return {
      key: `abdeckung:${segment}`,
      bewertung: 'verbreitung',
      fehlt: `Nur ${checkable} von ${known} bekannten Anbietern des Segments „${segment}“ waren im Zeitraum prüfbar (Mindestabdeckung ${Math.round(min * 100)} %).`,
      ermoeglicht: 'Belastbare Marktverbreitung ohne Verzerrung durch nicht erreichbare Anbieter.',
      kandidaten: ['Quellenzustand prüfen und fehlgeschlagene Adressen korrigieren', 'Archivkopien (Wayback Machine) für nicht abrufbare Seiten'],
      alternative: 'Auswertung mit ausgewiesener, eingeschränkter Abdeckung.',
      kosten: null,
      naechsterSchritt: 'Unter „Quellen“ die fehlgeschlagenen Abrufe öffnen und Adresse oder Zugriffsweg je Quelle korrigieren.',
    };
  },
  sourceDown(locator: string, status: string): DataGap {
    return {
      key: `quelle:${locator}`,
      bewertung: 'erfassung',
      fehlt: `Quelle ${locator} ist im Zeitraum nicht abrufbar (Abrufstatus: ${status}).`,
      ermoeglicht: 'Aktuelle Beobachtungen dieses Anbieters; ohne erfolgreichen Abruf bleibt sein letzter Stand unbestätigt.',
      kandidaten: ['Adresse prüfen (Umzug der Seite)', 'Archivkopie der Wayback Machine', 'manuelle Erfassung der Seite über die Oberfläche'],
      alternative: status === 'robots_blocked' || status === 'tdm_reserved'
        ? 'Der Betreiber untersagt den automatischen Abruf; nur manuelle Erfassung oder eine andere öffentliche Quelle kommen infrage.'
        : 'Bis zur Korrektur zählt der Anbieter nach Ablauf des Zeitraums nicht mehr zur Vergleichsgruppe.',
      kosten: null,
      naechsterSchritt: `Adresse ${locator} im Browser öffnen und die aktuelle Adresse der Angebotsseite unter „Quellen“ eintragen.`,
    };
  },
  catalog(): DataGap {
    return {
      key: 'katalog',
      bewertung: 'zuordnung',
      fehlt: 'Gepflegter Leistungskatalog je Bereich (Angebote, Fähigkeiten, Zielgruppen, Preise).',
      ermoeglicht: 'Zuordnung eines Marktsignals zum betroffenen OKUN-Bereich, Relevanz und Stand des eigenen Angebots.',
      kandidaten: ['Bestehende Angebotsübersicht oder Preisliste', 'Öffentliche OKUN-Webseiten als zusätzlicher Abgleich'],
      alternative: 'Ohne Katalog bleibt die Bewertung bereichsübergreifend und ohne Relevanzaussage.',
      kosten: null,
      naechsterSchritt:
        'Katalog als CSV bereitstellen mit den Feldern bereich, angebot_schluessel, name, beschreibung, zielgruppen, merkmale, preismodell, preis, waehrung, status ' +
        'und zuständige Person benennen; Import über „Daten“.',
    };
  },
  crm(area: string | null, have: { mit: number; ohne: number } | null, need: number): DataGap {
    return {
      key: `crm:${area ?? 'alle'}`,
      bewertung: 'wirkung',
      fehlt: have
        ? `Für ${areaLabel(area)} liegen ${have.mit} entschiedene Angebote mit und ${have.ohne} ohne das Merkmal vor; je Gruppe sind mindestens ${need} nötig.`
        : `Vertriebsdaten für ${areaLabel(area)} (qualifizierte Leads, Angebote, Abschlüsse, Absagegründe).`,
      ermoeglicht: 'Messung der Wirkung für OKUN über die Abschlussquote; öffentliche Anzeigenaktivität belegt nur Sichtbarkeit.',
      kandidaten: ['Export aus dem CRM', 'Vorhandene Vertriebstabelle'],
      alternative: 'Ein bezahlter Pilot liefert den ersten Nachweis der Zahlungsbereitschaft.',
      kosten: null,
      naechsterSchritt:
        'CRM-Export als CSV bereitstellen mit den Feldern id, bereich, angebot_schluessel, merkmale, zielgruppe, qualifiziert_am, angebot_am, entschieden_am, ergebnis, absagegrund, wert, waehrung ' +
        'und System, Pipeline und zuständige Person benennen.',
    };
  },
  finance(area: string | null, have: number | null, need: number): DataGap {
    return {
      key: `finanzen:${area ?? 'alle'}`,
      bewertung: 'wirtschaftlichkeit',
      fehlt: have !== null
        ? `Für ${areaLabel(area)} liegen ${have} abgerechnete Projekte mit dem Merkmal vor; mindestens ${need} sind nötig.`
        : `Abrechnungs- und Aufwandsdaten für ${areaLabel(area)} (Umsatz, direkte Kosten, Aufwand, Lieferzeiten).`,
      ermoeglicht: 'Deckungsbeitrag je gebundener Kapazität als gemeinsamer wirtschaftlicher Maßstab.',
      kandidaten: ['Export aus Abrechnung und Projekt- oder Zeiterfassung'],
      alternative: 'Bis dahin wird die Wirtschaftlichkeit als „nicht verfügbar“ ausgewiesen.',
      kosten: null,
      naechsterSchritt:
        'Projektexport als CSV bereitstellen mit den Feldern id, bereich, angebot_schluessel, merkmale, pilot, entschieden_am, erste_rechnung_am, abgeschlossen_am, umsatz, direkte_kosten, aufwand_tage, waehrung ' +
        'und die Definition der direkten Kosten bestätigen.',
    };
  },
  /** Ohne Merkmal: Es liegt noch gar keine Vorlaufangabe vor (eine Anforderung statt einer je Merkmal). */
  leadTime(area: string | null, feature: { key: string; label: string } | null): DataGap {
    return {
      key: feature ? `vorlauf:${area ?? 'alle'}:${feature.key}` : 'vorlauf',
      bewertung: 'zeitfenster',
      fehlt: feature
        ? `Vorlauf bis zum frühesten bezahlten Pilot und bis zum regulär verkaufbaren Angebot für „${feature.label}“ (${areaLabel(area)}).`
        : 'Vorlaufzeiten je Bereich und Merkmal: Dauer bis zum frühesten bezahlten Pilot und bis zum regulär verkaufbaren Angebot.',
      ermoeglicht: 'Abgleich des Nachfragefensters mit den beiden Terminen und der gebundenen Kapazität.',
      kandidaten: ['Gemessene Vorlaufzeiten vergleichbarer Projekte aus der Projekterfassung', 'Schätzung der verantwortlichen Person, als Schätzung ausgewiesen'],
      alternative: 'Ohne Vorlaufangabe bleiben beide Termine und die Erreichbarkeit des Fensters „unbekannt“.',
      kosten: null,
      naechsterSchritt:
        `Vorlaufangabe als CSV bereitstellen mit den Feldern bereich, merkmal${feature ? ` (${feature.key})` : ''}, pilot_tage, verkaufsreife_tage, aufwand_tage, grundlage (gemessen | geschaetzt | annahme), autor.`,
    };
  },
  analogs(have: number, need: number): DataGap {
    return {
      key: 'vergleichsfaelle',
      bewertung: 'zeitfenster',
      fehlt: `Nur ${have} historische Vergleichsfälle mit auswertbarer Zeitreihe; mindestens ${need} sind nötig.`,
      ermoeglicht: 'Einschätzung, ob ein kurzes oder mehrjähriges Nachfragefenster zu erwarten ist.',
      kandidaten: [
        'Archivkopien der Angebotsseiten (Wayback Machine) für weitere Anbieter und frühere Jahre nachladen',
        'Datierte Branchenberichte mit Zeitreihen als CSV importieren',
        'Eigene Vertriebsdaten früherer Angebote',
      ],
      alternative: 'Fenster bleibt „unbestimmt“; die Empfehlung weist das als Unsicherheit aus.',
      kosten: 'Archivabruf kostenfrei; Branchenberichte je nach Herausgeber kostenpflichtig.',
      naechsterSchritt: 'Nutzung des Internet Archive freigeben und die Historie nachladen (okun radar historie); vorhandene datierte Branchenberichte mit Zeitreihen benennen.',
    };
  },
  parameter(name: string, begruendung: string): DataGap {
    return {
      key: `parameter:${name}`,
      bewertung: 'regeln',
      fehlt: `Parameter „${name}“ ist nicht festgelegt.`,
      ermoeglicht: begruendung.trim(),
      kandidaten: [],
      alternative: null,
      kosten: null,
      naechsterSchritt: `Wert für „${name}“ entscheiden; er wird mit einer neuen Regelversion wirksam.`,
    };
  },
};

/**
 * Rangfolge der Datenanforderungen: zuerst, was die Bewertung insgesamt trägt, zuletzt einzelne
 * ausgefallene Quellen. Die erste Anforderung bestimmt den nächsten Schritt einer Empfehlung.
 */
const GAP_RANK = ['stichprobe:', 'abdeckung:', 'katalog', 'vorlauf', 'vergleichsfaelle', 'crm:', 'finanzen:', 'parameter:', 'quelle:'];

/** Rangfolge einer Datenanforderung: Was zuerst geklärt werden muss, steht vorn. */
export function gapRank(key: string): number {
  const i = GAP_RANK.findIndex((prefix) => key.startsWith(prefix));
  return i === -1 ? GAP_RANK.length : i;
}

export function sortGaps(list: DataGap[]): DataGap[] {
  return list.map((g, i) => ({ g, i })).sort((a, b) => gapRank(a.g.key) - gapRank(b.g.key) || a.i - b.i).map((x) => x.g);
}
