import { describe, expect, it } from 'vitest';
import { SELF_TARGET, coverage, criticality, isSmoke, listTargets, loadCatalog, selectCases } from '../../src/qa/catalog.js';
import { rolesOf } from '../../src/qa/service.js';
import { TARGET, writeCatalog } from '../helpers/ziel.js';

/* Der Prüfkatalog ist die gepflegte Grundlage der Prüfinstanz: Er muss in sich stimmig sein, legt die
 * Reihenfolge und den Umfang der Läufe fest und meldet fehlende Testabdeckung. */

const withCases = (body: string) => loadCatalog(TARGET, writeCatalog({ cases: `faelle:\n${body}` }));
const START = `  - id: start
    titel: Startseite
    funktionen: [start]
    schritte:
      - oeffne: /
`;

describe('Prüfkatalog laden und prüfen', () => {
  it('lädt Einstellungen, Funktionsverzeichnis und Prüffälle eines Ziels', async () => {
    const catalog = (await loadCatalog(TARGET, writeCatalog()))!;
    expect(catalog.target).toBe(TARGET);
    expect(Object.keys(catalog.settings.ansichten)).toEqual(['mobil', 'desktop']);
    expect(catalog.settings.intervalle).toEqual({ rauchtest_minuten: 60, vollstaendig_stunden: 24 });
    expect(catalog.settings.direkte_uebergabe).toBe(true);
    expect(catalog.functions.map((f) => f.schluessel)).toEqual(['start', 'formular', 'intern', 'schnittstelle', 'ansicht', 'wackelig']);
    expect(catalog.cases.map((c) => c.id)).toEqual(['start', 'formular', 'intern', 'schnittstelle', 'ansicht', 'wackelig']);
    expect(rolesOf(catalog)).toEqual(['nutzer']);
  });

  it('kennt nur Ziele mit eigenem Verzeichnis', async () => {
    const root = writeCatalog();
    expect(await listTargets(root)).toEqual([TARGET]);
    expect(await loadCatalog('anderes-ziel', root)).toBeNull();
    expect(await loadCatalog('../etc', root)).toBeNull();
  });

  it.each([
    ['eine Funktion, die im Verzeichnis fehlt', START.replace('[start]', '[start, export]'), 'Prüffall start: Funktion export fehlt in funktionen.yaml.'],
    ['doppelte Kennungen', START + START, 'Prüffall start ist mehrfach beschrieben.'],
    ['Schreibzugriffe ohne Testkonto', `${START}    schreibend: true\n`, 'Prüffall start: Schreibende Fälle brauchen ein Testkonto („konto“).'],
    ['eine nicht beschriebene Bildschirmgröße', `${START}    ansichten: [tablet]\n`, 'Prüffall start: Ansicht tablet ist in einstellungen.yaml nicht beschrieben.'],
    ['Aufnahmen mit unzulässigem Namen', `${START}      - aufnahme: Übersicht Groß\n`, 'Aufnahmename „Übersicht Groß“'],
    ['doppelte Aufnahmenamen', `${START}      - aufnahme: seite\n      - aufnahme: seite\n`, 'Aufnahmenamen müssen innerhalb des Falls eindeutig sein.'],
    ['Schnittstellenschritte in einem Browser-Fall', `${START}      - anfrage: { pfad: /api/wert }\n`, '„anfrage“ und „erwarte“ gehören in Fälle der Art „schnittstelle“.'],
    ['Browser-Schritte in einem Schnittstellenfall', `${START}    art: schnittstelle\n`, 'Schnittstellenfälle bestehen nur aus „anfrage“ und „erwarte“.'],
    ['Aufräumen mit Aufnahme', `${START}    aufraeumen:\n      - aufnahme: danach\n`, '„aufraeumen“ nimmt Testdaten zurück – ohne Aufnahmen, Anfragen und Kontowechsel.'],
    ['Aufräumen mit Kontowechsel', `${START}    aufraeumen:\n      - anmelden: nutzer\n`, '„aufraeumen“ nimmt Testdaten zurück'],
    [
      'eine Voraussetzung in einem Schnittstellenfall',
      '  - id: wert\n    titel: Schnittstelle\n    funktionen: [schnittstelle]\n    art: schnittstelle\n    voraussetzung: { oeffne: /, sichtbar: { text: Willkommen }, sonst: Die Startseite fehlt noch. }\n    schritte:\n      - anfrage: { pfad: /api/wert }\n',
      'Prüffall wert: „voraussetzung“ gibt es nur für Fälle im Browser.',
    ],
  ])('weist %s zurück', async (_what, body, message) => {
    await expect(withCases(body)).rejects.toThrow(message);
  });

  it('weist unbekannte Schritte und Felder mit Datei und Stelle zurück', async () => {
    await expect(withCases(`${START}      - doppelklick: { knopf: Speichern }\n`)).rejects.toThrow(/Ungültiger Prüfkatalog \(testziel\/katalog\/10-faelle\.yaml\):\n\s+faelle\.0\.schritte\.1/);
    await expect(withCases(START.replace('titel: Startseite', 'titel: Startseite\n    prioritaet: hoch'))).rejects.toThrow(/faelle\.0: .*prioritaet/s);
    await expect(withCases(START.replace('id: start', 'id: Start Seite'))).rejects.toThrow(/faelle\.0\.id/);
  });

  it('verlangt für Fälle mit Testkonto eine beschriebene Anmeldung und ein passendes Ziel', async () => {
    const settings = 'ziel: testziel\nname: Testziel\nansichten:\n  desktop: { breite: 1280, hoehe: 800 }\n';
    const withAccount = `faelle:\n${START}    konto: nutzer\n`;
    await expect(loadCatalog(TARGET, writeCatalog({ settings, cases: withAccount }))).rejects.toThrow('Für die Anmeldung fehlt der Abschnitt „anmeldung“ in einstellungen.yaml.');
    await expect(loadCatalog(TARGET, writeCatalog({ settings: settings.replace('ziel: testziel', 'ziel: anderes') }))).rejects.toThrow('einstellungen.yaml nennt das Ziel „anderes“, das Verzeichnis heißt „testziel“.');
    await expect(loadCatalog(TARGET, writeCatalog({ settings: `${settings}browser: [netscape]\n` }))).rejects.toThrow(/Ungültiger Prüfkatalog \(testziel\/einstellungen\.yaml\):\n\s+browser\.0/);
  });

  it('weist ein Funktionsverzeichnis mit doppelten Schlüsseln zurück', async () => {
    const functions = 'funktionen:\n  - { schluessel: start, name: Startseite }\n  - { schluessel: start, name: Noch einmal }\n';
    await expect(loadCatalog(TARGET, writeCatalog({ functions, cases: `faelle:\n${START}` }))).rejects.toThrow('Funktion start ist mehrfach beschrieben.');
  });
});

describe('Umfang und Reihenfolge der Läufe', () => {
  it('ordnet die Fälle nach der Kritikalität ihrer Funktionen und lässt aus, was für die Umgebung nicht vorgesehen ist', async () => {
    const catalog = (await loadCatalog(TARGET, writeCatalog()))!;
    // Der schreibende Fall ist nur für Abnahme und lokal vorgesehen.
    expect(selectCases(catalog, 'production', 'vollstaendig', null).map((c) => c.id)).toEqual(['schnittstelle', 'start', 'intern', 'ansicht', 'wackelig']);
    expect(selectCases(catalog, 'acceptance', 'vollstaendig', null).map((c) => c.id)).toEqual(['schnittstelle', 'start', 'formular', 'intern', 'ansicht', 'wackelig']);
    expect(selectCases(catalog, 'production', 'auswahl', ['wackelig', 'formular', 'start']).map((c) => c.id)).toEqual(['start', 'wackelig']);
    expect(selectCases(catalog, 'production', 'auswahl', null)).toEqual([]);
  });

  it('nimmt in den Rauchtest die Fälle der kritischsten Funktionen – oder was der Katalog ausdrücklich festlegt', async () => {
    const catalog = (await loadCatalog(TARGET, writeCatalog()))!;
    expect(selectCases(catalog, 'production', 'rauchtest', null).map((c) => c.id)).toEqual(['schnittstelle', 'start']);

    const body = `${START}    rauchtest: false
  - id: ansicht
    titel: Ansicht
    funktionen: [ansicht]
    rauchtest: true
    schritte:
      - oeffne: /ansicht
  - id: gemischt
    titel: Formular und Ansicht
    funktionen: [ansicht, formular]
    schritte:
      - oeffne: /formular
`;
    const adjusted = (await withCases(body))!;
    expect(selectCases(adjusted, 'production', 'rauchtest', null).map((c) => c.id)).toEqual(['ansicht']);
    // Bei mehreren Funktionen zählt die kritischste.
    const mixed = adjusted.cases.find((c) => c.id === 'gemischt')!;
    expect(criticality(adjusted, mixed)).toBe(2);
    expect(isSmoke(adjusted, mixed)).toBe(false);
  });
});

describe('Fehlende Testabdeckung', () => {
  const functions = `funktionen:
  - { schluessel: start, name: Startseite, kritikalitaet: 1 }
  - { schluessel: formular, name: Formular speichern }
  - { schluessel: export, name: Export, einschraenkung: 'Der Inhalt der erzeugten Datei wird nicht geprüft.' }
  - { schluessel: fehlerseiten, name: Fehlerseiten, ohne_route: true }
  - { schluessel: archiv, name: Archiv }
`;
  const cases = `faelle:
${START}  - id: formular
    titel: Formular speichert
    funktionen: [formular]
    konto: nutzer
    schreibend: true
    umgebungen: [acceptance, local]
    schritte:
      - oeffne: /formular
  - id: export
    titel: Export lädt
    funktionen: [export]
    schritte:
      - oeffne: /export
  - id: fehlerseite
    titel: Unbekannte Adresse
    funktionen: [fehlerseiten]
    schritte:
      - oeffne: /gibt-es-nicht
      - erwarte_status: 404
`;
  const load = async () => (await loadCatalog(TARGET, writeCatalog({ functions, cases })))!;

  it('meldet Funktionen ohne Prüffall, Routen ohne Funktion und unbekannte Funktionsschlüssel', async () => {
    const report = coverage(await load(), [
      { method: 'GET', url: '/', funktion: 'start' },
      { method: 'POST', url: '/formular', funktion: 'formular' },
      { method: 'GET', url: '/export', funktion: 'export' },
      { method: 'GET', url: '/archiv', funktion: 'archiv' },
      { method: 'GET', url: '/neu', funktion: null },
      { method: 'GET', url: '/berichte', funktion: 'berichte' },
      { method: 'GET', url: '/assets/app.css', funktion: null },
    ]);
    expect(report.functionsWithoutCase).toEqual(['archiv']);
    expect(report.routesWithoutFunction).toEqual(['GET /neu']);
    expect(report.unknownFunctions).toEqual(['berichte']);
    expect(report.unused).toEqual([]);
    expect(report.ok).toBe(false);
  });

  it('nennt, was nur in einem Teil der Umgebungen oder ausdrücklich nur teilweise geprüft wird', async () => {
    const report = coverage(await load(), null);
    expect(report.limited).toEqual([{ funktion: 'formular', umgebungen: ['acceptance', 'local'] }]);
    expect(report.partial).toEqual([{ funktion: 'export', einschraenkung: 'Der Inhalt der erzeugten Datei wird nicht geprüft.' }]);
  });

  it('meldet Funktionen des Verzeichnisses, die keine Route mehr nutzt', async () => {
    const report = coverage(await load(), [{ method: 'GET', url: '/', funktion: 'start' }]);
    // Allgemeines Verhalten ohne eigene Route (Fehlerseiten) zählt nicht dazu.
    expect(report.unused).toEqual(['archiv', 'export', 'formular']);
  });

  it('gilt als vollständig, wenn jede Funktion einen Prüffall und jede Route eine Funktion hat', async () => {
    const complete = (await loadCatalog(TARGET, writeCatalog({ functions: functions.replace("  - { schluessel: archiv, name: Archiv }\n", ''), cases })))!;
    const report = coverage(complete, [
      { method: 'GET', url: '/', funktion: 'start' },
      { method: 'POST', url: '/formular', funktion: 'formular' },
      { method: 'GET', url: '/export', funktion: 'export' },
    ]);
    expect(report).toMatchObject({ ok: true, functionsWithoutCase: [], routesWithoutFunction: [], unknownFunctions: [], unused: [] });
  });
});

describe('Prüfkatalog dieser Anwendung', () => {
  it('ist gültig, deckt jede beschriebene Funktion ab und verändert Daten nur mit Testkonto', async () => {
    const catalog = (await loadCatalog(SELF_TARGET))!;
    expect(catalog).not.toBeNull();
    expect(coverage(catalog, null).functionsWithoutCase).toEqual([]);
    expect(catalog.cases.filter((c) => c.schreibend && !c.konto)).toEqual([]);
    // Verwaltungsrechte haben Testkonten nur außerhalb der Produktion.
    expect(rolesOf(catalog).sort()).toEqual(['bearbeitung', 'lesen', 'verwaltung']);
    expect(rolesOf(catalog, 'production').sort()).toEqual(['bearbeitung', 'lesen']);
    // Der Rauchtest der Live-Version verändert keine Daten.
    expect(selectCases(catalog, 'production', 'rauchtest', null).filter((c) => c.schreibend)).toEqual([]);
    expect(selectCases(catalog, 'production', 'rauchtest', null).length).toBeGreaterThan(3);
  });
});
