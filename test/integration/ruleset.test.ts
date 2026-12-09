import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml, stringify } from 'yaml';
import { collectSource } from '../../src/radar/collect.js';
import { evaluateAll, getEvaluation, verifyAll } from '../../src/radar/pipeline.js';
import { parseRuleset, registerRuleset } from '../../src/radar/rules.js';
import { type TestDb, createTestDb } from '../helpers/db.js';
import { FILLER, TestServer } from '../helpers/http.js';
import { addProvider, ruleset, testRadar } from '../helpers/radar.js';

let t: TestDb;
let web: TestServer;
const NOW = new Date('2026-12-01T08:00:00Z');

beforeAll(async () => {
  t = await createTestDb();
  web = await new TestServer().start();
  const radar = await testRadar(t.db, { now: () => new Date('2026-11-20T08:00:00Z') });
  for (let i = 0; i < 12; i += 1) {
    web.page(`/p${i}/`, `<p>Softwareentwicklung.${i < 5 ? ' Entwickler im Abruf für Ihr Projekt.' : ''}</p>${FILLER}`);
    const { sourceIds } = await addProvider(t.db, `r${String(i).padStart(2, '0')}.example`, ['software'], [{ url: `${web.url}/p${i}/`, role: 'home' }]);
    await collectSource(radar, sourceIds[0]!);
  }
});
afterAll(async () => {
  await web.stop();
  await t.drop();
});

describe('Versionierte Bewertungsregeln', () => {
  it('lässt eine registrierte Regelversion nicht nachträglich ändern', async () => {
    const rs = await ruleset();
    await registerRuleset(t.db, rs);
    await registerRuleset(t.db, rs); // unverändert: zulässig
    const changed = parseYaml(rs.body) as { parameter: { trend_schwelle: { wert: number } } };
    changed.parameter.trend_schwelle.wert = 0.2;
    await expect(registerRuleset(t.db, parseRuleset(stringify(changed)))).rejects.toThrow(/Regelversion .* verändert|bereits/i);
  });

  it('bewertet mit neuer Regelversion neu, behält alte Stände und rechnet beide nach', async () => {
    const v1 = await ruleset();
    const radar1 = await testRadar(t.db);
    await evaluateAll(radar1, { asOf: NOW, trigger: 'manuell', features: ['personal-auf-zeit'], segments: ['software'] });
    const first = (await t.db.query<{ id: string }>(`select id from evaluation where feature_key = 'personal-auf-zeit' order by created_at desc limit 1`)).rows[0]!.id;
    const before = (await getEvaluation(t.db, first))!;
    expect(before.ruleset_version).toBe(v1.rules.version);
    expect(before.result.verbreitung.zaehler).toBe(0);

    // Neue Version: erweiterte Taxonomie (neuer Suchbegriff) und geänderte Schwelle.
    const doc = parseYaml(v1.body) as {
      version: string;
      parameter: { trend_schwelle: { wert: number } };
      taxonomie: { version: string; merkmale: { key: string; begriffe: string[] }[] };
    };
    doc.version = '9.0.0';
    doc.taxonomie.version = '9.0.0';
    doc.taxonomie.merkmale.find((m) => m.key === 'personal-auf-zeit')!.begriffe.push('Entwickler im Abruf');
    const v2 = parseRuleset(stringify(doc));
    const radar2 = { ...(await testRadar(t.db)), ruleset: v2 };
    const res = await evaluateAll(radar2, { asOf: NOW, trigger: 'regelversion', features: ['personal-auf-zeit'], segments: ['software'] });
    expect(res.created).toBe(1);

    const rows = await t.db.query<{ id: string; ruleset_version: string; supersedes_id: string | null }>(
      `select id, ruleset_version, supersedes_id from evaluation where feature_key = 'personal-auf-zeit' and segment = 'software' order by created_at`,
    );
    expect(rows.rows.map((r) => r.ruleset_version)).toEqual([v1.rules.version, '9.0.0']);
    expect(rows.rows[1]!.supersedes_id).toBe(first);
    const after = (await getEvaluation(t.db, rows.rows[1]!.id))!;
    expect(after.result.verbreitung.zaehler).toBe(5);
    // Der alte Stand bleibt unverändert und mit seiner Regelversion nachrechenbar.
    expect((await getEvaluation(t.db, first))!.result).toEqual(before.result);
    expect((await verifyAll(t.db)).failed).toEqual([]);
    // Beobachtungen beider Taxonomieversionen liegen nebeneinander vor.
    const extractors = await t.db.query<{ extractor: string }>('select distinct extractor from extraction order by 1');
    expect(extractors.rows.map((r) => r.extractor)).toEqual([v1.extractor, 'regeln@9.0.0']);
  });
});
