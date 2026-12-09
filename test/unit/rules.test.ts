import { describe, expect, it } from 'vitest';
import { parse as parseYaml, stringify } from 'yaml';
import { parseRuleset, unconfirmedParameters } from '../../src/radar/rules.js';
import { ruleset } from '../helpers/radar.js';

describe('Bewertungsregeln', () => {
  it('lädt die Regelversion des Repositories', async () => {
    const rs = await ruleset();
    expect(rs.rules.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(rs.extractor).toBe(`regeln@${rs.rules.taxonomie.version}`);
    expect(rs.contentHash).toHaveLength(64);
    expect(rs.rules.taxonomie.merkmale.length).toBeGreaterThan(20);
  });

  it('weist unbestätigte Parameter aus', async () => {
    const rs = await ruleset();
    const open = unconfirmedParameters(rs.rules);
    expect(open).toContain('parameter.min_db_pro_einheit');
    expect(open.length).toBeGreaterThan(0);
  });

  it('lehnt fehlerhafte Regeln ab', async () => {
    const rs = await ruleset();
    const broken = parseYaml(rs.body) as { taxonomie: { merkmale: { begriffe: string[] }[] }; entscheidung: { regeln: unknown[] } };
    broken.taxonomie.merkmale[0]!.begriffe = ['(unbalanciert'];
    expect(() => parseRuleset(stringify(broken))).toThrow();

    const noFallback = parseYaml(rs.body) as { entscheidung: { regeln: { wenn: Record<string, string[]> }[] } };
    noFallback.entscheidung.regeln.at(-1)!.wenn = { 'markt.trend': ['steigend'] };
    expect(() => parseRuleset(stringify(noFallback))).toThrow(/Auffang/i);

    const unknownKey = parseYaml(rs.body) as Record<string, unknown>;
    unknownKey.zusatz = 1;
    expect(() => parseRuleset(stringify(unknownKey))).toThrow();
  });
});
