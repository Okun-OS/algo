import { round } from '../util/canonical.js';
import { type DataGap, areaLabel, gaps, sortGaps } from './requirements.js';
import { type Decision, type EvidenceStrength, type Feature, type Ruleset, type SourceRole, unconfirmedParameters } from './rules.js';
import { DAYS_PER_MONTH, addDays, median, monthsBetween, wilson } from './stats.js';

/* ------------------------------------------------------------------------------------------
 * Eingaben. Die Bewertung ist eine reine Funktion dieser Eingaben und der Regelversion:
 * kein Datenbankzugriff, keine Uhrzeit, kein Zufall. Dieselben Eingaben ergeben dasselbe Ergebnis.
 * ---------------------------------------------------------------------------------------- */

export type Area = 'systems' | 'workforce' | 'growth';

export interface SourceCheck {
  locator: string;
  role: SourceRole;
  perspective: string;
  origin: string;
  checkedAt: string;
  contentHash: string;
  /** Ob das Merkmal auf dieser Quelle beobachtet wurde. */
  present: boolean;
  /** Wörtlicher Beleg, falls beobachtet. */
  evidence: string | null;
}

export interface ProviderFeatureState {
  domain: string;
  name: string;
  state: 'present' | 'absent';
  sources: SourceCheck[];
}

export interface FeaturePoint {
  asOf: string;
  windowDays: number;
  providers: ProviderFeatureState[];
}

export interface SeriesPoint {
  asOf: string;
  zaehler: number;
  nenner: number;
}

export interface EvaluationInputs {
  subject: { featureKey: string; segment: string; area: Area | null };
  asOf: string;
  /** Beobachtete Anbieter des Segments insgesamt (Bezugsgröße der Abdeckung). */
  knownProviders: number;
  market: {
    current: FeaturePoint;
    previous: FeaturePoint;
    /** Zeitreihe des Merkmals aus Archivdaten, aufsteigend. */
    series: SeriesPoint[];
    /** true, wenn die Zeitreihe auf der heutigen Anbieterliste beruht (Auswahlverzerrung). */
    seriesUsesCurrentProviderList: boolean;
  };
  sourceHealth: {
    attempted: number;
    failed: { locator: string; status: string; at: string }[];
  };
  analogs: { featureKey: string; label: string; series: SeriesPoint[] }[];
  analogReports: {
    caseKey: string;
    title: string;
    industry: string;
    ownIndustry: boolean;
    sourceTitle: string;
    publishedAt: string;
    points: { at: string; value: number }[];
  }[];
  catalog: {
    batchHash: string;
    offers: { offerKey: string; area: Area; name: string; status: string; featureKeys: string[] }[];
  } | null;
  deals: {
    batchHash: string;
    rows: { area: Area; featureKeys: string[]; outcome: 'won' | 'lost' | 'open'; decidedAt: string | null }[];
  } | null;
  finance: {
    batchHash: string;
    rows: {
      area: Area;
      featureKeys: string[];
      isPilot: boolean;
      decidedAt: string | null;
      firstInvoiceAt: string | null;
      finishedAt: string | null;
      revenue: number | null;
      directCosts: number | null;
      effortDays: number | null;
      currency: string | null;
    }[];
  } | null;
  leadTimes: {
    batchHash: string;
    rows: {
      area: Area;
      featureKey: string;
      pilotDays: number | null;
      sellableDays: number | null;
      effortDays: number | null;
      basis: 'measured' | 'estimated' | 'assumption';
    }[];
  } | null;
}

/**
 * Inhaltliche Eingaben ohne Abruf- und Stichtagszeitpunkte. Zwei Läufe mit derselben Datenlage
 * ergeben denselben Schlüssel, auch wenn Quellen inzwischen erneut geprüft wurden.
 * Zur Datenlage einer Quelle gehört, ob sie das Merkmal zeigt – nicht die Prüfsumme der Seite und
 * nicht der Wortlaut des Belegs: Seiten ändern sich laufend an Stellen, die das Merkmal nicht
 * berühren, und daraus soll kein neuer Stand entstehen. Beides bleibt in den gespeicherten Eingaben.
 * Zeitreihen werden als Abstand zum Stichtag geführt, weil ihre Stützstellen mit ihm wandern.
 */
export function materialInputs(inputs: EvaluationInputs): unknown {
  const daysBack = (iso: string) => Math.round((Date.parse(inputs.asOf) - Date.parse(iso)) / 86_400_000);
  const point = (p: FeaturePoint) => ({
    windowDays: p.windowDays,
    providers: p.providers.map((x) => ({
      domain: x.domain,
      state: x.state,
      sources: x.sources.map((c) => ({ locator: c.locator, role: c.role, perspective: c.perspective, origin: c.origin, present: c.present })),
    })),
  });
  const series = (list: SeriesPoint[]) => list.map((x) => ({ tageZurueck: daysBack(x.asOf), zaehler: x.zaehler, nenner: x.nenner }));
  return {
    subject: inputs.subject,
    knownProviders: inputs.knownProviders,
    market: {
      current: point(inputs.market.current),
      previous: point(inputs.market.previous),
      series: series(inputs.market.series),
      seriesUsesCurrentProviderList: inputs.market.seriesUsesCurrentProviderList,
    },
    sourceHealth: { attempted: inputs.sourceHealth.attempted, failed: inputs.sourceHealth.failed.map((f) => ({ locator: f.locator, status: f.status })) },
    analogs: inputs.analogs.map((a) => ({ featureKey: a.featureKey, label: a.label, series: series(a.series) })),
    analogReports: inputs.analogReports,
    catalog: inputs.catalog,
    deals: inputs.deals,
    finance: inputs.finance,
    leadTimes: inputs.leadTimes,
  };
}

/* ------------------------------------------------------------------------------------------
 * Ergebnis
 * ---------------------------------------------------------------------------------------- */

export interface PrevalenceResult {
  zaehler: number;
  nenner: number;
  anteil: number | null;
  intervall95: [number, number] | null;
  bekannteAnbieter: number;
  abdeckung: number | null;
  vorperiode: { zaehler: number; nenner: number; anteil: number | null };
  veraenderung: number | null;
  /** Veränderung auf identischer Anbieterbasis (in beiden Zeiträumen prüfbar). */
  panel: { anbieter: number; vorher: number; jetzt: number; veraenderung: number | null };
  trend: 'steigend' | 'stabil' | 'fallend' | 'unbekannt';
  trendGrundlage: 'identische_anbieterbasis' | 'zeitreihe' | null;
  phase: 'entstehung' | 'wachstum' | 'verbreitet' | 'rueckgang' | 'unbekannt';
  hoechststand: { anteil: number; asOf: string } | null;
  belastbarkeit: 'belastbar' | 'eingeschraenkt' | 'nicht_belastbar';
}

export interface RateGroup {
  gewonnen: number;
  entschieden: number;
  quote: number | null;
  intervall95: [number, number] | null;
}

export interface ImpactResult {
  status: 'positiv' | 'neutral' | 'negativ' | 'nicht_messbar';
  grund: string;
  zeitraum: { von: string; bis: string } | null;
  mitMerkmal: RateGroup | null;
  ohneMerkmal: RateGroup | null;
  ohneEntscheidung: number;
}

export interface AnalogOutcome {
  key: string;
  titel: string;
  grundlage: 'archiv' | 'bericht';
  eigeneBranche: boolean;
  niveauErreichtAm: string | null;
  endeAm: string | null;
  /** true: Nachfrage dauert am Ende der Reihe noch an; restMonate ist dann eine Untergrenze. */
  laeuftNoch: boolean;
  restMonate: number | null;
}

export interface WindowResult {
  klasse: 'mehrjaehrig' | 'mittel' | 'kurz' | 'unbestimmt';
  restMonate: { min: number; median: number; max: number; medianIstUntergrenze: boolean } | null;
  vergleichsfaelle: AnalogOutcome[];
  auswertbar: number;
  vorlauf: {
    pilotTage: number | null;
    verkaufsreifeTage: number | null;
    aufwandTage: number | null;
    grundlage: 'gemessen' | 'geschaetzt' | 'annahme' | null;
    pilotTermin: string | null;
    verkaufsreifeTermin: string | null;
  };
  pilotErreichbar: 'ja' | 'nein' | 'unbekannt';
  verkaufsreifeErreichbar: 'ja' | 'nein' | 'unbekannt';
}

export interface EconomicsResult {
  status: 'ueber_schwelle' | 'unter_schwelle' | 'ueber_basis' | 'unter_basis' | 'nicht_verfuegbar';
  grund: string;
  dbProEinheit: { wert: number; projekte: number } | null;
  basisBereich: { wert: number; projekte: number } | null;
  schwelle: number | null;
  waehrung: string;
  einheit: string;
  zeitraumMonate: number;
  eingaben: { name: string; herkunft: 'gemessen' | 'geschaetzt' | 'annahme' | 'festgelegt' | 'offen'; wert: string }[];
}

export interface EvaluationResult {
  merkmal: { key: string; label: string; art: string };
  verbreitung: PrevalenceResult;
  okun: {
    angebot: 'aktiv' | 'geplant' | 'keins' | 'unbekannt';
    relevanz: 'hoch' | 'mittel' | 'gering' | 'unbekannt';
    angebote: { offerKey: string; name: string; status: string }[];
  };
  wirkung: ImpactResult;
  zeitfenster: WindowResult;
  wirtschaftlichkeit: EconomicsResult;
  quellen: { geprueft: number; ausgefallen: number; ausfallanteil: number | null; ausfall: 'gering' | 'mittel' | 'hoch' };
  belegstaerke: { klasse: EvidenceStrength; regel: string };
  entscheidung: {
    ausgabe: Decision;
    regel: string;
    begruendung: string;
    naechsterSchritt: string;
    vorlaeufig: boolean;
    unbestaetigteParameter: string[];
  };
  /** Werte der Fakten, auf die die Regeln zugegriffen haben. */
  fakten: Record<string, string>;
  unsicherheiten: string[];
  datenluecken: DataGap[];
  neubewertungsAusloeser: string[];
}

/* ------------------------------------------------------------------------------------------
 * Bewertung
 * ---------------------------------------------------------------------------------------- */

export function evaluate(inputs: EvaluationInputs, rules: Ruleset): EvaluationResult {
  const feature = rules.taxonomie.merkmale.find((f) => f.key === inputs.subject.featureKey);
  if (!feature) throw new Error(`Merkmal ${inputs.subject.featureKey} ist in Regelversion ${rules.version} nicht definiert.`);
  const { area, segment } = inputs.subject;
  const datenluecken: DataGap[] = [];
  const unsicherheiten: string[] = [];

  const verbreitung = prevalence(inputs, rules);
  const db = rules.datenbasis;
  if (verbreitung.nenner < db.verbreitung.eingeschraenkt_ab_anbietern) {
    datenluecken.push(gaps.sample(segment, verbreitung.nenner, db.verbreitung.eingeschraenkt_ab_anbietern));
  }
  if (verbreitung.abdeckung !== null && verbreitung.abdeckung < db.verbreitung.min_abdeckung) {
    datenluecken.push(gaps.coverage(segment, verbreitung.nenner, inputs.knownProviders, db.verbreitung.min_abdeckung));
  }

  const quellen = sourceHealth(inputs, rules);
  for (const f of inputs.sourceHealth.failed.slice(0, 20)) datenluecken.push(gaps.sourceDown(f.locator, f.status));

  const okun = okunPosition(inputs);
  if (!inputs.catalog) datenluecken.push(gaps.catalog());

  const wirkung = impact(inputs, rules);
  if (area && wirkung.status === 'nicht_messbar' && okun.angebot === 'aktiv') {
    const have = wirkung.mitMerkmal && wirkung.ohneMerkmal
      ? { mit: wirkung.mitMerkmal.entschieden, ohne: wirkung.ohneMerkmal.entschieden }
      : null;
    datenluecken.push(gaps.crm(area, inputs.deals ? have : null, db.wirkung.min_entschiedene_angebote_je_gruppe));
  } else if (!inputs.deals) {
    datenluecken.push(gaps.crm(area, null, db.wirkung.min_entschiedene_angebote_je_gruppe));
  }

  const zeitfenster = demandWindow(inputs, rules, verbreitung);
  if (zeitfenster.auswertbar < db.vergleichsfaelle.min_faelle) {
    datenluecken.push(gaps.analogs(zeitfenster.auswertbar, db.vergleichsfaelle.min_faelle));
  }
  if (!inputs.leadTimes) {
    datenluecken.push(gaps.leadTime(null, null));
  } else if (area && (okun.relevanz === 'hoch' || okun.relevanz === 'mittel') && (zeitfenster.vorlauf.pilotTage === null || zeitfenster.vorlauf.verkaufsreifeTage === null)) {
    datenluecken.push(gaps.leadTime(area, feature));
  }

  const wirtschaftlichkeit = economics(inputs, rules);
  if (!inputs.finance) {
    datenluecken.push(gaps.finance(area, null, db.wirtschaftlichkeit.min_projekte));
  } else if (area && okun.angebot === 'aktiv' && !wirtschaftlichkeit.dbProEinheit) {
    datenluecken.push(gaps.finance(area, countFeatureProjects(inputs, rules), db.wirtschaftlichkeit.min_projekte));
  }
  for (const [name, p] of Object.entries(rules.parameter)) {
    if (p.status === 'offen') datenluecken.push(gaps.parameter(name, p.begruendung));
  }

  const fakten: Record<string, string> = {
    'markt.belastbarkeit': verbreitung.belastbarkeit,
    'markt.trend': verbreitung.trend,
    'markt.phase': verbreitung.phase,
    'quellen.ausfall': quellen.ausfall,
    'vergleich.ausreichend': zeitfenster.auswertbar >= db.vergleichsfaelle.min_faelle ? 'ja' : 'nein',
    'wirkung.gemessen': wirkung.status === 'nicht_messbar' ? 'nein' : 'ja',
    'wirkung.status': wirkung.status,
    'okun.angebot': okun.angebot,
    relevanz: okun.relevanz,
    'fenster.klasse': zeitfenster.klasse,
    'fenster.pilot_erreichbar': zeitfenster.pilotErreichbar,
    'fenster.verkaufsreife_erreichbar': zeitfenster.verkaufsreifeErreichbar,
    'wirtschaft.status': wirtschaftlichkeit.status,
  };

  const strengthRule = firstMatch(rules.belegstaerke, fakten);
  fakten.belegstaerke = strengthRule.ergebnis;
  const decisionRule = firstMatch(rules.entscheidung.regeln, fakten);

  // Unsicherheiten, die eine Leserin der Empfehlung kennen muss.
  if (verbreitung.intervall95 && verbreitung.nenner > 0) {
    unsicherheiten.push(
      `Marktverbreitung ${pct(verbreitung.anteil)} bei ${verbreitung.nenner} prüfbaren Anbietern; ` +
        `95-%-Intervall ${pct(verbreitung.intervall95[0])} bis ${pct(verbreitung.intervall95[1])}.`,
    );
  }
  if (verbreitung.abdeckung !== null && verbreitung.abdeckung < 1) {
    unsicherheiten.push(`Abdeckung: ${verbreitung.nenner} von ${inputs.knownProviders} bekannten Anbietern des Segments waren prüfbar.`);
  }
  if (quellen.ausgefallen > 0) {
    unsicherheiten.push(`${quellen.ausgefallen} von ${quellen.geprueft} Quellen sind im Zeitraum ausgefallen; ihr letzter Stand ist unbestätigt.`);
  }
  unsicherheiten.push(rules.taxonomie.hinweis.trim());
  if (inputs.market.seriesUsesCurrentProviderList && inputs.market.series.length > 0) {
    unsicherheiten.push(
      'Historische Zeitreihen beruhen auf Archivkopien der heute beobachteten Anbieter; inzwischen ausgeschiedene Anbieter fehlen (Auswahlverzerrung).',
    );
  }
  if (zeitfenster.restMonate?.medianIstUntergrenze) {
    unsicherheiten.push('Mehrere Vergleichsfälle dauern noch an; die erwartete Restdauer ist eine Untergrenze.');
  }
  if (zeitfenster.auswertbar > 0) {
    unsicherheiten.push('Die Präsenz eines Angebots auf Anbieterseiten ist eine Näherung für die Dauer der Nachfrage, kein direkter Nachfragenachweis.');
  }
  if (zeitfenster.vorlauf.grundlage && zeitfenster.vorlauf.grundlage !== 'gemessen') {
    unsicherheiten.push(`Vorlaufzeiten sind ${zeitfenster.vorlauf.grundlage === 'geschaetzt' ? 'geschätzt' : 'eine Szenarioannahme'}, nicht gemessen.`);
  }
  const unbestaetigt = unconfirmedParameters(rules);
  if (unbestaetigt.length > 0) {
    unsicherheiten.push('Die Bewertung nutzt unbestätigte Parameter und ist deshalb vorläufig.');
  }

  const offeneAnforderungen = sortGaps(dedupeGaps(datenluecken));
  const naechsterSchritt = renderNextStep(rules, decisionRule.ergebnis, {
    merkmal: feature.label,
    bereich: areaLabel(area),
    pilot_termin: zeitfenster.vorlauf.pilotTermin ? zeitfenster.vorlauf.pilotTermin.slice(0, 10) : 'noch nicht bestimmbar',
    erste_luecke: offeneAnforderungen[0]?.naechsterSchritt ?? 'keine offene Datenanforderung',
  });

  return {
    merkmal: { key: feature.key, label: feature.label, art: feature.art },
    verbreitung,
    okun,
    wirkung,
    zeitfenster,
    wirtschaftlichkeit,
    quellen,
    belegstaerke: { klasse: strengthRule.ergebnis, regel: strengthRule.id },
    entscheidung: {
      ausgabe: decisionRule.ergebnis,
      regel: decisionRule.id,
      begruendung: decisionRule.begruendung.trim(),
      naechsterSchritt,
      vorlaeufig: unbestaetigt.length > 0,
      unbestaetigteParameter: unbestaetigt,
    },
    fakten,
    unsicherheiten,
    datenluecken: offeneAnforderungen,
    neubewertungsAusloeser: reevaluationTriggers(feature, inputs, verbreitung, rules),
  };
}

/* --- Marktverbreitung --------------------------------------------------------------------- */

function count(point: FeaturePoint): { zaehler: number; nenner: number } {
  let zaehler = 0;
  for (const p of point.providers) if (p.state === 'present') zaehler += 1;
  return { zaehler, nenner: point.providers.length };
}

const share = (z: number, n: number): number | null => (n > 0 ? round(z / n) : null);

function prevalence(inputs: EvaluationInputs, rules: Ruleset): PrevalenceResult {
  const p = rules.parameter;
  const db = rules.datenbasis.verbreitung;
  const now = count(inputs.market.current);
  const before = count(inputs.market.previous);
  const anteil = share(now.zaehler, now.nenner);
  const anteilVorher = share(before.zaehler, before.nenner);

  // Identische Anbieterbasis: nur Anbieter, die in beiden Zeiträumen prüfbar waren.
  const previousByDomain = new Map(inputs.market.previous.providers.map((x) => [x.domain, x.state]));
  let panelN = 0;
  let panelBefore = 0;
  let panelNow = 0;
  for (const prov of inputs.market.current.providers) {
    const prev = previousByDomain.get(prov.domain);
    if (!prev) continue;
    panelN += 1;
    if (prev === 'present') panelBefore += 1;
    if (prov.state === 'present') panelNow += 1;
  }
  const panelChange = panelN > 0 ? round((panelNow - panelBefore) / panelN) : null;

  const belastbarkeit: PrevalenceResult['belastbarkeit'] =
    now.nenner >= db.belastbar_ab_anbietern &&
    (inputs.knownProviders === 0 || now.nenner / inputs.knownProviders >= db.min_abdeckung)
      ? 'belastbar'
      : now.nenner >= db.eingeschraenkt_ab_anbietern
        ? 'eingeschraenkt'
        : 'nicht_belastbar';

  // Trend: bevorzugt auf identischer Anbieterbasis, sonst aus der Zeitreihe (Stichtag rund ein Jahr zuvor).
  let trend: PrevalenceResult['trend'] = 'unbekannt';
  let trendGrundlage: PrevalenceResult['trendGrundlage'] = null;
  const tau = p.trend_schwelle.wert;
  const classify = (delta: number): PrevalenceResult['trend'] => (delta >= tau ? 'steigend' : delta <= -tau ? 'fallend' : 'stabil');
  const usable = inputs.market.series.filter((s) => s.nenner >= db.eingeschraenkt_ab_anbietern);
  if (panelChange !== null && panelN >= db.eingeschraenkt_ab_anbietern) {
    trend = classify(panelChange);
    trendGrundlage = 'identische_anbieterbasis';
  } else if (anteil !== null && now.nenner >= db.eingeschraenkt_ab_anbietern) {
    const yearAgo = usable.filter((s) => monthsBetween(s.asOf, inputs.asOf) >= 9 && monthsBetween(s.asOf, inputs.asOf) <= 18).at(-1);
    if (yearAgo) {
      trend = classify(anteil - yearAgo.zaehler / yearAgo.nenner);
      trendGrundlage = 'zeitreihe';
    }
  }

  let hoechststand: PrevalenceResult['hoechststand'] = null;
  for (const s of usable) {
    const v = round(s.zaehler / s.nenner);
    if (!hoechststand || v > hoechststand.anteil) hoechststand = { anteil: v, asOf: s.asOf };
  }

  let phase: PrevalenceResult['phase'] = 'unbekannt';
  if (anteil !== null && belastbarkeit !== 'nicht_belastbar') {
    if (hoechststand && hoechststand.anteil >= p.phase_entstehung_bis.wert && anteil <= hoechststand.anteil * p.rueckgang_faktor.wert) {
      phase = 'rueckgang';
    } else if (anteil < p.phase_entstehung_bis.wert) phase = 'entstehung';
    else if (anteil >= p.phase_verbreitet_ab.wert) phase = 'verbreitet';
    else phase = 'wachstum';
  }

  return {
    zaehler: now.zaehler,
    nenner: now.nenner,
    anteil,
    intervall95: wilson(now.zaehler, now.nenner),
    bekannteAnbieter: inputs.knownProviders,
    abdeckung: inputs.knownProviders > 0 ? round(now.nenner / inputs.knownProviders) : null,
    vorperiode: { zaehler: before.zaehler, nenner: before.nenner, anteil: anteilVorher },
    veraenderung: anteil !== null && anteilVorher !== null ? round(anteil - anteilVorher) : null,
    panel: { anbieter: panelN, vorher: panelBefore, jetzt: panelNow, veraenderung: panelChange },
    trend,
    trendGrundlage,
    phase,
    hoechststand,
    belastbarkeit,
  };
}

function sourceHealth(inputs: EvaluationInputs, rules: Ruleset): EvaluationResult['quellen'] {
  const { attempted, failed } = inputs.sourceHealth;
  const anteil = attempted > 0 ? round(failed.length / attempted) : null;
  const q = rules.datenbasis.quellenausfall;
  const ausfall = anteil === null || anteil <= q.gering_bis ? 'gering' : anteil <= q.mittel_bis ? 'mittel' : 'hoch';
  return { geprueft: attempted, ausgefallen: failed.length, ausfallanteil: anteil, ausfall };
}

/* --- OKUN-Angebot und Relevanz ------------------------------------------------------------- */

function okunPosition(inputs: EvaluationInputs): EvaluationResult['okun'] {
  const { area, featureKey } = inputs.subject;
  if (!inputs.catalog || !area) return { angebot: 'unbekannt', relevanz: 'unbekannt', angebote: [] };
  const matching = inputs.catalog.offers.filter((o) => o.area === area && o.featureKeys.includes(featureKey));
  const has = (status: string) => matching.some((o) => o.status === status);
  const angebot = has('active') ? 'aktiv' : has('planned') ? 'geplant' : 'keins';
  const relevanz = angebot !== 'keins' ? 'hoch' : has('capability') ? 'mittel' : 'gering';
  return {
    angebot,
    relevanz,
    angebote: matching.map((o) => ({ offerKey: o.offerKey, name: o.name, status: o.status })).sort((a, b) => a.offerKey.localeCompare(b.offerKey)),
  };
}

/* --- Wirkung für OKUN ---------------------------------------------------------------------- */

function rateGroup(won: number, decided: number): RateGroup {
  return { gewonnen: won, entschieden: decided, quote: share(won, decided), intervall95: wilson(won, decided) };
}

function impact(inputs: EvaluationInputs, rules: Ruleset): ImpactResult {
  const { area, featureKey } = inputs.subject;
  const none = (grund: string): ImpactResult => ({ status: 'nicht_messbar', grund, zeitraum: null, mitMerkmal: null, ohneMerkmal: null, ohneEntscheidung: 0 });
  if (!area) return none('Ohne Zuordnung zu einem Bereich lässt sich keine Wirkung messen.');
  if (!inputs.deals) return none('Es liegen keine eigenen Vertriebsdaten vor. Öffentliche Anzeigenaktivität belegt Sichtbarkeit, keine wirtschaftliche Wirkung.');
  const von = addDays(inputs.asOf, -rules.parameter.wirkung_zeitraum_monate.wert * DAYS_PER_MONTH);
  let withWon = 0;
  let withDecided = 0;
  let withoutWon = 0;
  let withoutDecided = 0;
  let undecided = 0;
  for (const d of inputs.deals.rows) {
    if (d.area !== area) continue;
    if (d.outcome === 'open' || !d.decidedAt) {
      undecided += 1;
      continue;
    }
    if (d.decidedAt < von.slice(0, 10) || d.decidedAt > inputs.asOf.slice(0, 10)) continue;
    const hasFeature = d.featureKeys.includes(featureKey);
    if (hasFeature) {
      withDecided += 1;
      if (d.outcome === 'won') withWon += 1;
    } else {
      withoutDecided += 1;
      if (d.outcome === 'won') withoutWon += 1;
    }
  }
  const mit = rateGroup(withWon, withDecided);
  const ohne = rateGroup(withoutWon, withoutDecided);
  const zeitraum = { von: von.slice(0, 10), bis: inputs.asOf.slice(0, 10) };
  const min = rules.datenbasis.wirkung.min_entschiedene_angebote_je_gruppe;
  if (withDecided < min || withoutDecided < min) {
    return {
      status: 'nicht_messbar',
      grund: `Zu wenige entschiedene Angebote für einen Vergleich (mit Merkmal ${withDecided}, ohne ${withoutDecided}, nötig je ${min}).`,
      zeitraum,
      mitMerkmal: mit,
      ohneMerkmal: ohne,
      ohneEntscheidung: undecided,
    };
  }
  // Konservativ: ein Unterschied gilt nur, wenn sich die 95-%-Intervalle nicht überlappen.
  const [mitLo, mitHi] = mit.intervall95!;
  const [ohneLo, ohneHi] = ohne.intervall95!;
  const status = mitLo > ohneHi ? 'positiv' : mitHi < ohneLo ? 'negativ' : 'neutral';
  const grund =
    status === 'neutral'
      ? 'Die Abschlussquoten unterscheiden sich nicht über die Zufallsschwankung hinaus.'
      : `Die Abschlussquote mit Merkmal liegt ${status === 'positiv' ? 'über' : 'unter'} der Vergleichsgruppe; die Intervalle überlappen nicht.`;
  return { status, grund, zeitraum, mitMerkmal: mit, ohneMerkmal: ohne, ohneEntscheidung: undecided };
}

/* --- Nachfragefenster ---------------------------------------------------------------------- */

function analogOutcome(
  key: string,
  titel: string,
  grundlage: 'archiv' | 'bericht',
  eigeneBranche: boolean,
  series: { at: string; value: number }[],
  level: number,
  declineFactor: number,
): AnalogOutcome {
  const base: AnalogOutcome = { key, titel, grundlage, eigeneBranche, niveauErreichtAm: null, endeAm: null, laeuftNoch: false, restMonate: null };
  const startIdx = series.findIndex((s) => s.value >= level);
  if (startIdx === -1 || series.length - startIdx < 2) return base;
  const start = series[startIdx]!;
  let peak = start.value;
  let end: string | null = null;
  for (let i = startIdx + 1; i < series.length; i += 1) {
    const s = series[i]!;
    if (s.value > peak) peak = s.value;
    else if (s.value <= peak * declineFactor) {
      end = s.at;
      break;
    }
  }
  const last = series.at(-1)!;
  return {
    ...base,
    niveauErreichtAm: start.at.slice(0, 10),
    endeAm: end ? end.slice(0, 10) : null,
    laeuftNoch: end === null,
    restMonate: round(monthsBetween(start.at, end ?? last.at), 1),
  };
}

function demandWindow(inputs: EvaluationInputs, rules: Ruleset, verbreitung: PrevalenceResult): WindowResult {
  const p = rules.parameter;
  const db = rules.datenbasis;
  const { area, featureKey } = inputs.subject;

  // Vergleichsniveau: heutige Verbreitung, mindestens die Entstehungsschwelle.
  const level = Math.max(verbreitung.anteil ?? 0, p.phase_entstehung_bis.wert);
  const faelle: AnalogOutcome[] = [];
  if (verbreitung.belastbarkeit !== 'nicht_belastbar') {
    for (const a of inputs.analogs) {
      if (a.featureKey === featureKey) continue;
      const series = a.series
        .filter((s) => s.nenner >= db.verbreitung.eingeschraenkt_ab_anbietern)
        .map((s) => ({ at: s.asOf, value: s.zaehler / s.nenner }));
      faelle.push(analogOutcome(a.featureKey, a.label, 'archiv', true, series, level, p.rueckgang_faktor.wert));
    }
    for (const r of inputs.analogReports) {
      const series = r.points.map((x) => ({ at: `${x.at}T00:00:00.000Z`, value: x.value }));
      faelle.push(analogOutcome(r.caseKey, r.title, 'bericht', r.ownIndustry, series, level, p.rueckgang_faktor.wert));
    }
  }
  faelle.sort((a, b) => a.key.localeCompare(b.key));
  const usable = faelle.filter((f) => f.restMonate !== null);

  let restMonate: WindowResult['restMonate'] = null;
  let klasse: WindowResult['klasse'] = 'unbestimmt';
  if (usable.length >= db.vergleichsfaelle.min_faelle) {
    const values = usable.map((f) => f.restMonate!);
    const med = median(values)!;
    const openShare = usable.filter((f) => f.laeuftNoch).length / usable.length;
    const medianIstUntergrenze = openShare >= 0.5;
    restMonate = { min: Math.min(...values), median: round(med, 1), max: Math.max(...values), medianIstUntergrenze };
    if (med >= p.fenster_mehrjaehrig_ab_monate.wert) klasse = 'mehrjaehrig';
    else if (med < p.fenster_kurz_unter_monate.wert) klasse = medianIstUntergrenze ? 'unbestimmt' : 'kurz';
    else klasse = 'mittel';
  }

  // Vorlauf: ausgewiesene Angabe je Bereich und Merkmal, sonst gemessen aus Pilotprojekten.
  let vorlauf: WindowResult['vorlauf'] = {
    pilotTage: null,
    verkaufsreifeTage: null,
    aufwandTage: null,
    grundlage: null,
    pilotTermin: null,
    verkaufsreifeTermin: null,
  };
  const stated = area ? inputs.leadTimes?.rows.find((r) => r.area === area && r.featureKey === featureKey) : undefined;
  if (stated) {
    vorlauf = {
      ...vorlauf,
      pilotTage: stated.pilotDays,
      verkaufsreifeTage: stated.sellableDays,
      aufwandTage: stated.effortDays,
      grundlage: stated.basis === 'measured' ? 'gemessen' : stated.basis === 'estimated' ? 'geschaetzt' : 'annahme',
    };
  } else if (area && inputs.finance) {
    const pilotLeads = inputs.finance.rows
      .filter((r) => r.area === area && r.isPilot && r.featureKeys.includes(featureKey) && r.decidedAt && r.firstInvoiceAt)
      .map((r) => (Date.parse(r.firstInvoiceAt!) - Date.parse(r.decidedAt!)) / 86_400_000)
      .filter((d) => d >= 0);
    if (pilotLeads.length >= 3) {
      vorlauf = { ...vorlauf, pilotTage: Math.round(median(pilotLeads)!), grundlage: 'gemessen' };
    }
  }
  if (vorlauf.pilotTage !== null) vorlauf.pilotTermin = addDays(inputs.asOf, vorlauf.pilotTage);
  if (vorlauf.verkaufsreifeTage !== null) vorlauf.verkaufsreifeTermin = addDays(inputs.asOf, vorlauf.verkaufsreifeTage);

  let pilotErreichbar: WindowResult['pilotErreichbar'] = 'unbekannt';
  let verkaufsreifeErreichbar: WindowResult['verkaufsreifeErreichbar'] = 'unbekannt';
  if (restMonate) {
    // Liegt nur eine Untergrenze vor, lässt sich "erreichbar" bejahen, aber nicht verneinen.
    if (vorlauf.pilotTage !== null) {
      const months = vorlauf.pilotTage / DAYS_PER_MONTH;
      pilotErreichbar = months < restMonate.median ? 'ja' : restMonate.medianIstUntergrenze ? 'unbekannt' : 'nein';
    }
    if (vorlauf.verkaufsreifeTage !== null) {
      const months = vorlauf.verkaufsreifeTage / DAYS_PER_MONTH;
      const limit = restMonate.median * (1 - p.verkaufsreife_restanteil.wert);
      verkaufsreifeErreichbar = months <= limit ? 'ja' : restMonate.medianIstUntergrenze ? 'unbekannt' : 'nein';
    }
  }

  return { klasse, restMonate, vergleichsfaelle: faelle, auswertbar: usable.length, vorlauf, pilotErreichbar, verkaufsreifeErreichbar };
}

/* --- Wirtschaftlichkeit -------------------------------------------------------------------- */

function projectsInHorizon(inputs: EvaluationInputs, rules: Ruleset) {
  const { area } = inputs.subject;
  const currency = rules.parameter.waehrung.wert;
  const von = addDays(inputs.asOf, -rules.parameter.betrachtungszeitraum_monate.wert * DAYS_PER_MONTH).slice(0, 10);
  const bis = inputs.asOf.slice(0, 10);
  return (inputs.finance?.rows ?? []).filter((r) => {
    const at = r.finishedAt ?? r.firstInvoiceAt;
    return (
      r.area === area &&
      at !== null &&
      at >= von &&
      at <= bis &&
      r.revenue !== null &&
      r.directCosts !== null &&
      r.effortDays !== null &&
      r.effortDays > 0 &&
      (r.currency ?? currency) === currency
    );
  });
}

function countFeatureProjects(inputs: EvaluationInputs, rules: Ruleset): number {
  return projectsInHorizon(inputs, rules).filter((r) => r.featureKeys.includes(inputs.subject.featureKey)).length;
}

function economics(inputs: EvaluationInputs, rules: Ruleset): EconomicsResult {
  const p = rules.parameter;
  const origin = (status: string): 'festgelegt' | 'annahme' | 'offen' =>
    status === 'bestaetigt' ? 'festgelegt' : status === 'offen' ? 'offen' : 'annahme';
  const eingaben: EconomicsResult['eingaben'] = [
    { name: 'Währung', herkunft: origin(p.waehrung.status), wert: p.waehrung.wert },
    { name: 'Kapazitätseinheit', herkunft: origin(p.kapazitaetseinheit.status), wert: p.kapazitaetseinheit.wert },
    { name: 'Betrachtungszeitraum', herkunft: origin(p.betrachtungszeitraum_monate.status), wert: `${p.betrachtungszeitraum_monate.wert} Monate` },
    {
      name: 'Schwelle Deckungsbeitrag je Einheit',
      herkunft: origin(p.min_db_pro_einheit.status),
      wert: p.min_db_pro_einheit.wert === null ? 'nicht festgelegt' : String(p.min_db_pro_einheit.wert),
    },
  ];
  const base: EconomicsResult = {
    status: 'nicht_verfuegbar',
    grund: '',
    dbProEinheit: null,
    basisBereich: null,
    schwelle: p.min_db_pro_einheit.wert,
    waehrung: p.waehrung.wert,
    einheit: p.kapazitaetseinheit.wert,
    zeitraumMonate: p.betrachtungszeitraum_monate.wert,
    eingaben,
  };
  if (!inputs.subject.area) return { ...base, grund: 'Ohne Zuordnung zu einem Bereich lässt sich keine Wirtschaftlichkeit rechnen.' };
  if (!inputs.finance) return { ...base, grund: 'Es liegen keine Abrechnungs- und Aufwandsdaten vor.' };

  const all = projectsInHorizon(inputs, rules);
  const withFeature = all.filter((r) => r.featureKeys.includes(inputs.subject.featureKey));
  const perUnit = (rows: typeof all) => {
    const margin = rows.reduce((s, r) => s + (r.revenue! - r.directCosts!), 0);
    const effort = rows.reduce((s, r) => s + r.effortDays!, 0);
    return effort > 0 ? round(margin / effort, 2) : null;
  };
  const min = rules.datenbasis.wirtschaftlichkeit.min_projekte;
  const basisWert = all.length >= min ? perUnit(all) : null;
  const basisBereich = basisWert !== null ? { wert: basisWert, projekte: all.length } : null;
  if (basisBereich) eingaben.push({ name: 'Deckungsbeitrag je Einheit im Bereich', herkunft: 'gemessen', wert: `${basisBereich.wert} aus ${all.length} Projekten` });

  const featureWert = withFeature.length >= min ? perUnit(withFeature) : null;
  if (featureWert === null) {
    return {
      ...base,
      basisBereich,
      grund: `Für das Merkmal liegen ${withFeature.length} abgerechnete Projekte im Betrachtungszeitraum vor (nötig: ${min}).`,
    };
  }
  eingaben.push({ name: 'Deckungsbeitrag je Einheit mit Merkmal', herkunft: 'gemessen', wert: `${featureWert} aus ${withFeature.length} Projekten` });
  const dbProEinheit = { wert: featureWert, projekte: withFeature.length };
  if (base.schwelle !== null) {
    const ok = featureWert >= base.schwelle;
    return { ...base, dbProEinheit, basisBereich, status: ok ? 'ueber_schwelle' : 'unter_schwelle', grund: `Gemessener Wert ${ok ? 'erreicht' : 'verfehlt'} die Schwelle von ${base.schwelle}.` };
  }
  if (!basisBereich) return { ...base, dbProEinheit, grund: 'Weder Schwelle noch Bereichsdurchschnitt als Vergleich verfügbar.' };
  const ok = featureWert >= basisBereich.wert;
  return {
    ...base,
    dbProEinheit,
    basisBereich,
    status: ok ? 'ueber_basis' : 'unter_basis',
    grund: `Keine Schwelle festgelegt; Vergleich mit dem Bereichsdurchschnitt (${basisBereich.wert}).`,
  };
}

/* --- Regeln -------------------------------------------------------------------------------- */

function firstMatch<T extends { id: string; wenn: Record<string, string[]> }>(rulesList: T[], facts: Record<string, string>): T {
  for (const rule of rulesList) {
    let ok = true;
    for (const [fact, allowed] of Object.entries(rule.wenn)) {
      const value = facts[fact];
      if (value === undefined) throw new Error(`Regel ${rule.id} verweist auf unbekanntes Faktum „${fact}“.`);
      if (!allowed.includes(value)) {
        ok = false;
        break;
      }
    }
    if (ok) return rule;
  }
  throw new Error('Keine Regel zutreffend; die Auffangregel fehlt.');
}

function renderNextStep(rules: Ruleset, decision: Decision, values: Record<string, string>): string {
  const template = rules.naechster_schritt[decision];
  if (!template) throw new Error(`Für die Entscheidung ${decision} ist kein nächster Schritt definiert.`);
  return template.replace(/\{(\w+)\}/g, (_m, name: string) => values[name] ?? `{${name}}`);
}

function reevaluationTriggers(feature: Feature, inputs: EvaluationInputs, v: PrevalenceResult, rules: Ruleset): string[] {
  const out = [
    `Neue oder geänderte Beobachtung zu „${feature.label}“ im Segment „${inputs.subject.segment}“`,
    'Quelle fällt aus oder wird wieder erreichbar',
    'Änderung des OKUN-Leistungskatalogs',
    'Neue Vertriebs-, Abrechnungs- oder Vorlaufdaten',
    `Neue Regelversion (aktuell ${rules.version})`,
  ];
  if (v.anteil !== null && v.anteil < rules.parameter.phase_entstehung_bis.wert) {
    out.push(`Verbreitung erreicht ${pct(rules.parameter.phase_entstehung_bis.wert)}`);
  } else if (v.anteil !== null && v.anteil < rules.parameter.phase_verbreitet_ab.wert) {
    out.push(`Verbreitung erreicht ${pct(rules.parameter.phase_verbreitet_ab.wert)}`);
  }
  return out;
}

function dedupeGaps(list: DataGap[]): DataGap[] {
  const seen = new Set<string>();
  return list.filter((g) => (seen.has(g.key) ? false : (seen.add(g.key), true)));
}

function pct(v: number | null): string {
  return v === null ? 'n. v.' : `${Math.round(v * 1000) / 10} %`;
}
