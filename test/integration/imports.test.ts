import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { importCsv, importStartlist, parseCsv, parseStartlist } from '../../src/radar/imports.js';
import { type TestDb, createTestDb } from '../helpers/db.js';
import { ruleset } from '../helpers/radar.js';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});

const opts = { sourceLabel: 'test.csv', importedBy: 'test', isTestData: true };

describe('CSV', () => {
  it('liest Semikolon, Anführungszeichen und BOM', () => {
    const rows = parseCsv('﻿ID;Name;Notiz\r\n1;"Müller; Söhne";"sagt ""ja"""\r\n\r\n2;Zeile\nzwei;x\n');
    expect(rows[0]).toEqual({ id: '1', name: 'Müller; Söhne', notiz: 'sagt "ja"' });
    expect(parseCsv('a,b\n1,2')).toEqual([{ a: '1', b: '2' }]);
  });
});

describe('Importe interner Daten', () => {
  it('importiert Vertriebsdaten und weist fehlerhafte Zeilen mit Grund ab', async () => {
    const csv = [
      'id;bereich;merkmale;entschieden_am;ergebnis;wert',
      'A-1;systems;ki-agenten;12.03.2026;gewonnen;48.000,00',
      'A-2;OKUN Systems;;2026-04-01;verloren;12000',
      'A-3;systems;ki-agenten;;gewonnen;1',
      'A-4;vertrieb;ki-agenten;2026-04-01;gewonnen;1',
      'A-5;growth;;31.02.2026;offen;',
      'A-1;systems;;2026-05-01;verloren;5',
    ].join('\n');
    const res = await importCsv(t.db, await ruleset(), 'crm_deals', csv, opts);
    expect(res.rows).toBe(2);
    expect(res.rejected.map((r) => r.zeile)).toEqual([4, 5, 6, 7]);
    expect(res.rejected[0]!.grund).toContain('entschieden_am fehlt');
    expect(res.rejected[1]!.grund).toContain('bereich');
    expect(res.rejected[2]!.grund).toContain('kein Datum');
    expect(res.rejected[3]!.grund).toContain('doppelt');
    const rows = await t.db.query<{ external_id: string; area: string; decided_at: string; outcome: string; value_amount: number }>(
      'select external_id, area, decided_at, outcome, value_amount from crm_deal where batch_id = $1 order by external_id',
      [res.batchId],
    );
    expect(rows.rows).toEqual([
      { external_id: 'A-1', area: 'systems', decided_at: '2026-03-12', outcome: 'won', value_amount: 48000 },
      { external_id: 'A-2', area: 'systems', decided_at: '2026-04-01', outcome: 'lost', value_amount: 12000 },
    ]);
    const batch = await t.db.query<{ row_count: number; rejected_count: number; is_test_data: boolean }>('select row_count, rejected_count, is_test_data from import_batch where id = $1', [res.batchId]);
    expect(batch.rows[0]).toEqual({ row_count: 2, rejected_count: 4, is_test_data: true });
  });

  it('verlangt die Pflichtspalten', async () => {
    await expect(importCsv(t.db, await ruleset(), 'finance_projects', 'id;bereich\n1;systems', opts)).rejects.toThrow(/Pflichtspalten fehlen: .*umsatz/);
    await expect(importCsv(t.db, await ruleset(), 'catalog', 'bereich;angebot_schluessel;name;merkmale;status\n', opts)).rejects.toThrow(/keine Datenzeilen/);
  });

  it('importiert Abrechnung, Vorlaufzeiten und Vergleichsreihen', async () => {
    const rs = await ruleset();
    const finance = await importCsv(t.db, rs, 'finance_projects', 'id;bereich;merkmale;pilot;umsatz;direkte_kosten;aufwand_tage\nP-1;systems;ki-agenten;ja;50000;10000;40', opts);
    expect(finance).toMatchObject({ rows: 1, rejected: [] });
    const lead = await importCsv(t.db, rs, 'lead_times', 'bereich;merkmal;pilot_tage;verkaufsreife_tage;grundlage;autor\nsystems;ki-agenten;45;150;geschätzt;Leitung Systems\nsystems;ki-agenten|low-code;1;2;geschätzt;x', opts);
    expect(lead.rows).toBe(1);
    expect(lead.rejected[0]!.grund).toContain('genau ein Merkmal');
    const analog = await importCsv(
      t.db,
      rs,
      'analog_series',
      'fall;titel;branche;eigene_branche;quelle_titel;veroeffentlicht_am;stichtag;wert;einheit\ncloud;Cloud-Nutzung;IT;ja;Bericht 2020;2020-06-01;2019-12-31;0,76;anteil\ncloud;Cloud-Nutzung;IT;ja;Bericht 2020;2020-06-01;2018-12-31;76;anteil',
      opts,
    );
    expect(analog.rows).toBe(1);
    expect(analog.rejected[0]!.grund).toContain('zwischen 0 und 1');
  });
});

describe('Startliste', () => {
  it('legt Anbieter und Quellen wiederholbar an', async () => {
    const list = parseStartlist(`
region: DACH
abruf_intervall_minuten: 720
anbieter:
  - name: Alpha Software
    domain: alpha.example
    segmente: [softwareentwicklung, ki]
    quellen:
      - { url: "https://alpha.example/", rolle: home }
      - { url: "https://alpha.example/leistungen", rolle: offer, abruf_intervall_minuten: 60 }
`);
    expect(await importStartlist(t.db, list)).toEqual({ providers: 1, sources: 2 });
    expect(await importStartlist(t.db, list)).toEqual({ providers: 1, sources: 2 });
    const p = await t.db.query<{ domain: string; region: string; segments: string[]; status: string }>('select domain, region, segments, status from provider');
    expect(p.rows).toEqual([{ domain: 'alpha.example', region: 'DACH', segments: ['softwareentwicklung', 'ki'], status: 'watched' }]);
    const s = await t.db.query<{ role: string; fetch_interval_minutes: number; max_age_minutes: number }>('select role, fetch_interval_minutes, max_age_minutes from source order by locator');
    expect(s.rows).toEqual([
      { role: 'home', fetch_interval_minutes: 720, max_age_minutes: 2160 },
      { role: 'offer', fetch_interval_minutes: 60, max_age_minutes: 180 },
    ]);
    expect(() => parseStartlist('anbieter:\n  - name: X\n    domain: keine domain\n    segmente: [ki]\n    quellen: []')).toThrow(/Ungültige Startliste/);
  });
});
