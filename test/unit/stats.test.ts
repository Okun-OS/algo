import { describe, expect, it } from 'vitest';
import { addDays, median, monthsBetween, wilson } from '../../src/radar/stats.js';
import { canonicalJson, digest } from '../../src/util/canonical.js';

describe('Statistik', () => {
  it('berechnet das Wilson-Intervall', () => {
    const [lo, hi] = wilson(5, 20)!;
    expect(lo).toBeCloseTo(0.1119, 3);
    expect(hi).toBeCloseTo(0.4687, 3);
    expect(wilson(0, 0)).toBeNull();
    const [lo0, hi0] = wilson(0, 10)!;
    expect(lo0).toBe(0);
    expect(hi0).toBeGreaterThan(0.25);
  });

  it('berechnet Median und Zeitabstände', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(median([])).toBeNull();
    expect(monthsBetween('2025-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')).toBeCloseTo(12, 0);
    expect(addDays('2026-01-01T00:00:00.000Z', 31)).toBe('2026-02-01T00:00:00.000Z');
  });
});

describe('kanonische Darstellung', () => {
  it('ist unabhängig von der Schlüsselreihenfolge und von undefined', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe(canonicalJson({ a: [2, { c: 2, d: 1 }], b: 1 }));
    expect(digest({ a: 1, b: undefined })).toBe(digest({ a: 1 }));
    expect(digest({ a: 1 })).not.toBe(digest({ a: 2 }));
  });
});
