import { type Area, type EvaluationInputs, type FeaturePoint, type SeriesPoint } from '../../src/radar/evaluate.js';

export const AS_OF = '2026-12-01T00:00:00.000Z';

/** Marktstand: `present` von `total` Anbietern zeigen das Merkmal. */
export function point(asOf: string, present: number, total: number, prefix = 'anbieter'): FeaturePoint {
  return {
    asOf,
    windowDays: 90,
    providers: Array.from({ length: total }, (_, i) => ({
      domain: `${prefix}${String(i).padStart(3, '0')}.example`,
      name: `Anbieter ${i}`,
      state: i < present ? ('present' as const) : ('absent' as const),
      sources: [
        {
          locator: `https://${prefix}${i}.example/leistungen`,
          role: 'offer' as const,
          perspective: 'public',
          origin: 'live',
          checkedAt: asOf,
          contentHash: `h${i}`,
          present: i < present,
          evidence: i < present ? 'Beleg' : null,
        },
      ],
    })),
  };
}

export function series(values: [string, number, number][]): SeriesPoint[] {
  return values.map(([asOf, zaehler, nenner]) => ({ asOf: `${asOf}T00:00:00.000Z`, zaehler, nenner }));
}

export function baseInputs(over: Partial<EvaluationInputs> = {}, subject: Partial<EvaluationInputs['subject']> = {}): EvaluationInputs {
  return {
    subject: { featureKey: 'ki-agenten', segment: 'gesamt', area: null, ...subject },
    asOf: AS_OF,
    knownProviders: 0,
    market: { current: point(AS_OF, 0, 0), previous: point('2026-09-02T00:00:00.000Z', 0, 0), series: [], seriesUsesCurrentProviderList: false },
    sourceHealth: { attempted: 0, failed: [] },
    analogs: [],
    analogReports: [],
    catalog: null,
    deals: null,
    finance: null,
    leadTimes: null,
    ...over,
  };
}

export function deals(area: Area, featureKey: string, withWon: number, withLost: number, withoutWon: number, withoutLost: number): NonNullable<EvaluationInputs['deals']> {
  const rows: NonNullable<EvaluationInputs['deals']>['rows'] = [];
  const add = (n: number, keys: string[], outcome: 'won' | 'lost') => {
    for (let i = 0; i < n; i += 1) rows.push({ area, featureKeys: keys, outcome, decidedAt: '2026-06-15' });
  };
  add(withWon, [featureKey], 'won');
  add(withLost, [featureKey], 'lost');
  add(withoutWon, [], 'won');
  add(withoutLost, [], 'lost');
  return { batchHash: 'deals', rows };
}

/** Vergleichsreihen, in denen das Niveau erreicht wurde und die Nachfrage `months` Monate später endete. */
export function analogReport(caseKey: string, startYear: number, months: number): EvaluationInputs['analogReports'][number] {
  const start = new Date(Date.UTC(startYear, 0, 1));
  const end = new Date(start.getTime() + months * 30.4375 * 86_400_000);
  const mid = new Date((start.getTime() + end.getTime()) / 2);
  const d = (x: Date) => x.toISOString().slice(0, 10);
  return {
    caseKey,
    title: `Vergleichsfall ${caseKey}`,
    industry: 'IT-Dienstleistung',
    ownIndustry: true,
    sourceTitle: 'Testbericht',
    publishedAt: d(end),
    points: [
      { at: d(new Date(start.getTime() - 200 * 86_400_000)), value: 0.02 },
      { at: d(start), value: 0.3 },
      { at: d(mid), value: 0.6 },
      { at: d(end), value: 0.1 },
    ],
  };
}
