import { describe, expect, it } from 'vitest';
import { evaluate } from '../../src/radar/evaluate.js';
import { featurePoint, type SourceState } from '../../src/radar/state.js';
import { digest } from '../../src/util/canonical.js';
import { AS_OF, analogReport, baseInputs, deals, point, series } from '../helpers/inputs.js';
import { ruleset } from '../helpers/radar.js';

const PREV = '2026-09-02T00:00:00.000Z';

describe('Bewertung: Datenbasis', () => {
  it('bewertet ohne Daten nicht und nennt, was fehlt', async () => {
    const { rules } = await ruleset();
    const r = evaluate(baseInputs(), rules);
    expect(r.entscheidung.ausgabe).toBe('nicht_bewertbar');
    expect(r.verbreitung.belastbarkeit).toBe('nicht_belastbar');
    expect(r.verbreitung.anteil).toBeNull();
    const keys = r.datenluecken.map((g) => g.key);
    expect(keys.some((k) => k.startsWith('stichprobe:'))).toBe(true);
    expect(keys).toContain('katalog');
    for (const gap of r.datenluecken) {
      expect(gap.fehlt.length).toBeGreaterThan(10);
      expect(gap.ermoeglicht.length).toBeGreaterThan(10);
      expect(gap.naechsterSchritt.length).toBeGreaterThan(10);
    }
    // Der nächste Schritt einer nicht bewertbaren Empfehlung verweist auf die erste Datenanforderung.
    expect(r.entscheidung.naechsterSchritt).toContain(r.datenluecken[0]!.naechsterSchritt.slice(0, 20));
  });

  it('weist Zähler, Nenner, Abdeckung und Veränderung aus', async () => {
    const { rules } = await ruleset();
    const r = evaluate(baseInputs({ knownProviders: 50, market: { current: point(AS_OF, 12, 40), previous: point(PREV, 6, 40), series: [], seriesUsesCurrentProviderList: false } }), rules);
    expect(r.verbreitung).toMatchObject({ zaehler: 12, nenner: 40, anteil: 0.3, bekannteAnbieter: 50, abdeckung: 0.8, belastbarkeit: 'belastbar' });
    expect(r.verbreitung.vorperiode).toEqual({ zaehler: 6, nenner: 40, anteil: 0.15 });
    expect(r.verbreitung.veraenderung).toBe(0.15);
    expect(r.verbreitung.panel).toEqual({ anbieter: 40, vorher: 6, jetzt: 12, veraenderung: 0.15 });
    expect(r.verbreitung.trend).toBe('steigend');
    expect(r.verbreitung.trendGrundlage).toBe('identische_anbieterbasis');
    expect(r.verbreitung.phase).toBe('wachstum');
    expect(r.verbreitung.intervall95![0]).toBeLessThan(0.3);
    expect(r.verbreitung.intervall95![1]).toBeGreaterThan(0.3);
  });

  it('stuft kleine Stichproben und geringe Abdeckung herab', async () => {
    const { rules } = await ruleset();
    const small = evaluate(baseInputs({ knownProviders: 12, market: { current: point(AS_OF, 3, 12), previous: point(PREV, 3, 12), series: [], seriesUsesCurrentProviderList: false } }), rules);
    expect(small.verbreitung.belastbarkeit).toBe('eingeschraenkt');
    const lowCoverage = evaluate(baseInputs({ knownProviders: 100, market: { current: point(AS_OF, 10, 35), previous: point(PREV, 10, 35), series: [], seriesUsesCurrentProviderList: false } }), rules);
    expect(lowCoverage.verbreitung.belastbarkeit).toBe('eingeschraenkt');
    expect(lowCoverage.datenluecken.some((g) => g.key.startsWith('abdeckung:'))).toBe(true);
    const tiny = evaluate(baseInputs({ knownProviders: 4, market: { current: point(AS_OF, 4, 4), previous: point(PREV, 4, 4), series: [], seriesUsesCurrentProviderList: false } }), rules);
    expect(tiny.verbreitung.belastbarkeit).toBe('nicht_belastbar');
    expect(tiny.entscheidung.ausgabe).toBe('nicht_bewertbar');
  });

  it('zählt ausgefallene Quellen als Unsicherheit, nicht als Marktveränderung', async () => {
    const { rules } = await ruleset();
    const inputs = baseInputs({
      knownProviders: 40,
      market: { current: point(AS_OF, 12, 40), previous: point(PREV, 12, 40), series: [], seriesUsesCurrentProviderList: false },
      sourceHealth: { attempted: 40, failed: Array.from({ length: 12 }, (_, i) => ({ locator: `https://x${i}.example/`, status: 'http_error', at: AS_OF })) },
    });
    const r = evaluate(inputs, rules);
    expect(r.quellen).toMatchObject({ geprueft: 40, ausgefallen: 12, ausfall: 'hoch' });
    expect(r.verbreitung.zaehler).toBe(12);
    expect(r.unsicherheiten.join(' ')).toContain('12 von 40 Quellen');
    expect(r.datenluecken.some((g) => g.key.startsWith('quelle:'))).toBe(true);
  });
});

describe('Bewertung: Zuordnung zu OKUN und nächster Schritt', () => {
  const market = { current: point(AS_OF, 20, 40), previous: point(PREV, 12, 40), series: [], seriesUsesCurrentProviderList: false };

  it('leitet ohne Leistungskatalog keine Handlungsempfehlung ab, weist die Marktverbreitung aber aus', async () => {
    const { rules } = await ruleset();
    const r = evaluate(
      baseInputs({ knownProviders: 40, market, sourceHealth: { attempted: 40, failed: [{ locator: 'https://weg.example/', status: 'http_error', at: AS_OF }] } }),
      rules,
    );
    expect(r.verbreitung).toMatchObject({ zaehler: 20, nenner: 40, belastbarkeit: 'belastbar', trend: 'steigend' });
    expect(r.entscheidung.ausgabe).toBe('nicht_bewertbar');
    expect(r.entscheidung.begruendung).toContain('Leistungskatalog');
    // Der nächste Schritt nennt die tragende Anforderung (Katalog), nicht die einzelne ausgefallene Quelle.
    expect(r.datenluecken[0]!.key).toBe('katalog');
    expect(r.datenluecken.at(-1)!.key).toBe('quelle:https://weg.example/');
    expect(r.entscheidung.naechsterSchritt).toContain('Katalog als CSV');
    expect(r.entscheidung.naechsterSchritt).not.toContain('weg.example');
  });

  it('fordert Vorlaufzeiten einmal an, solange keine vorliegen, und danach nur für passende Merkmale', async () => {
    const { rules } = await ruleset();
    const capability = { batchHash: 'k', offers: [{ offerKey: 'ki', area: 'systems' as const, name: 'KI-Team', status: 'capability', featureKeys: ['ki-agenten'] }] };
    const none = evaluate(baseInputs({ knownProviders: 40, market, catalog: capability }, { area: 'systems' }), rules);
    expect(none.datenluecken.map((g) => g.key)).toContain('vorlauf');
    const other = { batchHash: 'l', rows: [] };
    const relevant = evaluate(baseInputs({ knownProviders: 40, market, catalog: capability, leadTimes: other }, { area: 'systems' }), rules);
    expect(relevant.datenluecken.map((g) => g.key)).toContain('vorlauf:systems:ki-agenten');
    const irrelevant = evaluate(baseInputs({ knownProviders: 40, market, catalog: { batchHash: 'k', offers: [] }, leadTimes: other }, { area: 'systems' }), rules);
    expect(irrelevant.datenluecken.some((g) => g.key.startsWith('vorlauf'))).toBe(false);
    // Passt das Merkmal zum Bereich, fehlen aber Voraussetzungen, heißt die Empfehlung „gezielt vorbereiten“.
    expect(relevant.entscheidung.ausgabe).toBe('gezielt_vorbereiten');
    expect(relevant.entscheidung.naechsterSchritt).toContain('Vorlaufangabe');
  });

  it('verlangt für ein aktives Angebot ohne Ergebnisdaten zuerst die eigenen Daten', async () => {
    const { rules } = await ruleset();
    const active = { batchHash: 'k', offers: [{ offerKey: 'agenten', area: 'systems' as const, name: 'KI-Agenten', status: 'active', featureKeys: ['ki-agenten'] }] };
    const stable = { current: point(AS_OF, 20, 40), previous: point(PREV, 20, 40), series: [], seriesUsesCurrentProviderList: false };
    const r = evaluate(baseInputs({ knownProviders: 40, market: stable, catalog: active }, { area: 'systems' }), rules);
    expect(r.okun).toMatchObject({ angebot: 'aktiv', relevanz: 'hoch' });
    expect(r.entscheidung.ausgabe).toBe('gezielt_vorbereiten');
    expect(r.datenluecken.map((g) => g.key)).toContain('crm:systems');
  });
});

describe('Bewertung: Reproduzierbarkeit', () => {
  it('liefert für gleiche Eingaben das gleiche Ergebnis', async () => {
    const { rules } = await ruleset();
    const inputs = baseInputs({ knownProviders: 40, market: { current: point(AS_OF, 12, 40), previous: point(PREV, 6, 40), series: [], seriesUsesCurrentProviderList: false } });
    const a = evaluate(inputs, rules);
    const b = evaluate(JSON.parse(JSON.stringify(inputs)) as typeof inputs, rules);
    expect(digest(a)).toBe(digest(b));
  });

  it('kennzeichnet Bewertungen mit unbestätigten Parametern als vorläufig', async () => {
    const { rules } = await ruleset();
    const r = evaluate(baseInputs(), rules);
    expect(r.entscheidung.vorlaeufig).toBe(true);
    expect(r.entscheidung.unbestaetigteParameter.length).toBeGreaterThan(0);
  });
});

describe('Bewertung: Wirkung für OKUN getrennt von der Marktverbreitung', () => {
  const catalog = { batchHash: 'k', offers: [{ offerKey: 'agenten', area: 'systems' as const, name: 'KI-Agenten', status: 'active', featureKeys: ['ki-agenten'] }] };

  it('misst eine Wirkung nur bei ausreichend entschiedenen Angeboten', async () => {
    const { rules } = await ruleset();
    const few = evaluate(baseInputs({ catalog, deals: deals('systems', 'ki-agenten', 3, 1, 4, 6) }, { area: 'systems' }), rules);
    expect(few.wirkung.status).toBe('nicht_messbar');
    expect(few.datenluecken.some((g) => g.key.startsWith('crm:'))).toBe(true);

    const positive = evaluate(baseInputs({ catalog, deals: deals('systems', 'ki-agenten', 32, 8, 12, 28) }, { area: 'systems' }), rules);
    expect(positive.wirkung.status).toBe('positiv');
    expect(positive.wirkung.mitMerkmal).toMatchObject({ gewonnen: 32, entschieden: 40, quote: 0.8 });
    expect(positive.wirkung.ohneMerkmal).toMatchObject({ gewonnen: 12, entschieden: 40, quote: 0.3 });

    const neutral = evaluate(baseInputs({ catalog, deals: deals('systems', 'ki-agenten', 16, 24, 14, 26) }, { area: 'systems' }), rules);
    expect(neutral.wirkung.status).toBe('neutral');
  });

  it('leitet aus hoher Marktverbreitung allein keine Wirkung ab', async () => {
    const { rules } = await ruleset();
    const r = evaluate(
      baseInputs({ knownProviders: 40, catalog, market: { current: point(AS_OF, 36, 40), previous: point(PREV, 36, 40), series: [], seriesUsesCurrentProviderList: false } }, { area: 'systems' }),
      rules,
    );
    expect(r.verbreitung.phase).toBe('verbreitet');
    expect(r.wirkung.status).toBe('nicht_messbar');
    expect(r.wirkung.grund).toContain('Vertriebsdaten');
  });
});

describe('Bewertung: Nachfragefenster und Entscheidung', () => {
  const market = { current: point(AS_OF, 10, 40), previous: point(PREV, 4, 40), series: [], seriesUsesCurrentProviderList: false };
  const capability = { batchHash: 'k', offers: [{ offerKey: 'ki-team', area: 'systems' as const, name: 'KI-Team', status: 'capability', featureKeys: ['ki-agenten'] }] };
  const lead = (pilotDays: number, sellableDays: number) => ({
    batchHash: 'l',
    rows: [{ area: 'systems' as const, featureKey: 'ki-agenten', pilotDays, sellableDays, effortDays: 30, basis: 'estimated' as const }],
  });
  const longAnalogs = [analogReport('cloud', 2012, 60), analogReport('mobile', 2010, 48), analogReport('bi', 2008, 72)];
  const shortAnalogs = [analogReport('a', 2018, 8), analogReport('b', 2019, 6), analogReport('c', 2020, 9)];

  it('empfiehlt einen Test, wenn das Fenster mehrjährig und der Pilot erreichbar ist', async () => {
    const { rules } = await ruleset();
    const r = evaluate(baseInputs({ knownProviders: 40, market, catalog: capability, analogReports: longAnalogs, leadTimes: lead(45, 150) }, { area: 'systems' }), rules);
    expect(r.zeitfenster.klasse).toBe('mehrjaehrig');
    expect(r.zeitfenster.auswertbar).toBe(3);
    expect(r.zeitfenster.restMonate?.median).toBeCloseTo(60, 0);
    expect(r.zeitfenster.pilotErreichbar).toBe('ja');
    expect(r.zeitfenster.vorlauf.pilotTermin?.slice(0, 10)).toBe('2027-01-15');
    expect(r.zeitfenster.vorlauf.verkaufsreifeTermin?.slice(0, 10)).toBe('2027-04-30');
    expect(r.okun).toMatchObject({ angebot: 'keins', relevanz: 'mittel' });
    expect(r.entscheidung.ausgabe).toBe('jetzt_testen');
    expect(r.entscheidung.naechsterSchritt).toContain('2027-01-15');
    expect(r.unsicherheiten.join(' ')).toContain('geschätzt');
  });

  it('stellt zurück, wenn das Fenster kürzer ist als der Vorlauf', async () => {
    const { rules } = await ruleset();
    const r = evaluate(baseInputs({ knownProviders: 40, market, catalog: capability, analogReports: shortAnalogs, leadTimes: lead(300, 500) }, { area: 'systems' }), rules);
    expect(r.zeitfenster.klasse).toBe('kurz');
    expect(r.zeitfenster.pilotErreichbar).toBe('nein');
    expect(r.entscheidung.ausgabe).toBe('zurueckstellen');
  });

  it('bewertet ohne Bezug zum OKUN-Angebot zurückhaltend', async () => {
    const { rules } = await ruleset();
    const none = { batchHash: 'k', offers: [] };
    const r = evaluate(baseInputs({ knownProviders: 40, market, catalog: none, analogReports: longAnalogs, leadTimes: lead(45, 150) }, { area: 'growth' }), rules);
    expect(r.okun.relevanz).toBe('gering');
    expect(r.entscheidung.ausgabe).toBe('zurueckstellen');
  });

  it('nennt die angewandte Regel und die genutzten Fakten', async () => {
    const { rules } = await ruleset();
    const r = evaluate(baseInputs({ knownProviders: 40, market, catalog: capability, analogReports: longAnalogs, leadTimes: lead(45, 150) }, { area: 'systems' }), rules);
    expect(rules.entscheidung.regeln.map((x) => x.id)).toContain(r.entscheidung.regel);
    expect(r.fakten['markt.trend']).toBe('steigend');
    expect(r.fakten.belegstaerke).toBe(r.belegstaerke.klasse);
    expect(r.neubewertungsAusloeser.length).toBeGreaterThan(3);
  });

  it('erkennt Rückgang gegenüber einem früheren Höchststand', async () => {
    const { rules } = await ruleset();
    const r = evaluate(
      baseInputs({
        knownProviders: 40,
        market: {
          current: point(AS_OF, 6, 40),
          previous: point(PREV, 8, 40),
          series: series([['2022-12-01', 4, 30], ['2023-12-01', 18, 36], ['2024-12-01', 14, 38], ['2025-12-01', 9, 40]]),
          seriesUsesCurrentProviderList: true,
        },
      }),
      rules,
    );
    expect(r.verbreitung.hoechststand).toEqual({ anteil: 0.5, asOf: '2023-12-01T00:00:00.000Z' });
    expect(r.verbreitung.phase).toBe('rueckgang');
    expect(r.unsicherheiten.join(' ')).toContain('Auswahlverzerrung');
  });
});

describe('Bewertung: Wirtschaftlichkeit', () => {
  it('rechnet den Deckungsbeitrag je Kapazitätseinheit und nennt die Herkunft der Eingaben', async () => {
    const { rules } = await ruleset();
    const project = (featureKeys: string[], revenue: number, directCosts: number, effortDays: number) => ({
      area: 'systems' as const, featureKeys, isPilot: false, decidedAt: '2026-03-01', firstInvoiceAt: '2026-04-01', finishedAt: '2026-08-01', revenue, directCosts, effortDays, currency: 'EUR',
    });
    const finance = {
      batchHash: 'f',
      rows: [
        ...Array.from({ length: 5 }, () => project(['ki-agenten'], 50_000, 10_000, 40)),
        ...Array.from({ length: 5 }, () => project([], 30_000, 10_000, 40)),
      ],
    };
    const catalog = { batchHash: 'k', offers: [{ offerKey: 'agenten', area: 'systems' as const, name: 'KI-Agenten', status: 'active', featureKeys: ['ki-agenten'] }] };
    const r = evaluate(baseInputs({ catalog, finance }, { area: 'systems' }), rules);
    expect(r.wirtschaftlichkeit.dbProEinheit).toEqual({ wert: 1000, projekte: 5 });
    expect(r.wirtschaftlichkeit.basisBereich).toEqual({ wert: 750, projekte: 10 });
    expect(r.wirtschaftlichkeit.status).toBe('ueber_basis');
    expect(r.wirtschaftlichkeit.eingaben.find((e) => e.name.startsWith('Schwelle'))?.herkunft).toBe('offen');
    expect(r.wirtschaftlichkeit.eingaben.some((e) => e.herkunft === 'gemessen')).toBe(true);

    const none = evaluate(baseInputs({ catalog }, { area: 'systems' }), rules);
    expect(none.wirtschaftlichkeit.status).toBe('nicht_verfuegbar');
    expect(none.datenluecken.some((g) => g.key.startsWith('finanzen:'))).toBe(true);
  });
});

describe('Marktstand je Anbieter', () => {
  const state = (domain: string, locator: string, role: SourceState['role'], features: Record<string, string>): SourceState => ({
    domain, name: domain, segments: ['ki'], knownSince: new Date('2020-01-01'), locator, role, perspective: 'public', origin: 'live',
    checkedAt: new Date(AS_OF), contentHash: 'x', features,
  });

  it('zählt mehrere Quellen und Anzeigen eines Anbieters als einen Anbieter', async () => {
    const { rules } = await ruleset();
    const feature = rules.taxonomie.merkmale.find((f) => f.key === 'ki-chatbot')!;
    const p = featurePoint(
      [
        state('a.example', 'https://a.example/', 'home', { 'ki-chatbot': 'Chatbots' }),
        state('a.example', 'https://a.example/leistungen', 'offer', { 'ki-chatbot': 'Chatbots' }),
        state('a.example', 'anzeige-1', 'ads', { 'ki-chatbot': 'Chatbot' }),
        state('a.example', 'anzeige-2', 'ads', { 'ki-chatbot': 'Chatbot' }),
        state('b.example', 'https://b.example/', 'home', {}),
        // Auf einer Profilseite ist das Merkmal nicht prüfbar: der Anbieter zählt weder im Zähler noch im Nenner.
        state('c.example', 'https://c.example/profil', 'profile', {}),
      ],
      feature,
      'ki',
      new Date(AS_OF),
      90,
    );
    expect(p.providers.map((x) => [x.domain, x.state])).toEqual([['a.example', 'present'], ['b.example', 'absent']]);
    expect(p.providers[0]!.sources).toHaveLength(4);
  });

  it('berücksichtigt nur Anbieter des Segments', async () => {
    const { rules } = await ruleset();
    const feature = rules.taxonomie.merkmale.find((f) => f.key === 'ki-chatbot')!;
    const states = [state('a.example', 'https://a.example/', 'home', { 'ki-chatbot': 'Chatbots' })];
    expect(featurePoint(states, feature, 'automatisierung', new Date(AS_OF), 90).providers).toHaveLength(0);
    expect(featurePoint(states, feature, 'gesamt', new Date(AS_OF), 90).providers).toHaveLength(1);
  });
});
