import { createHash } from 'node:crypto';
import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';

export interface Comparison {
  /** Anteil abweichender Bildpunkte (0 bis 1); 1 bei unterschiedlicher Bildgröße. */
  ratio: number;
  sameSize: boolean;
  /** Bild der Abweichungen (PNG); fehlt bei unterschiedlicher Bildgröße. */
  diff: Buffer | null;
}

export const imageHash = (png: Buffer): string => createHash('sha256').update(png).digest('hex');

export function imageSize(png: Buffer): { width: number; height: number } {
  const img = PNG.sync.read(png);
  return { width: img.width, height: img.height };
}

/** Vergleicht eine Aufnahme mit der freigegebenen Referenzansicht. */
export function compareImages(reference: Buffer, actual: Buffer): Comparison {
  const a = PNG.sync.read(reference);
  const b = PNG.sync.read(actual);
  if (a.width !== b.width || a.height !== b.height) return { ratio: 1, sameSize: false, diff: null };
  const diff = new PNG({ width: a.width, height: a.height });
  const changed = pixelmatch(a.data, b.data, diff.data, a.width, a.height, { threshold: 0.1 });
  return { ratio: changed / (a.width * a.height), sameSize: true, diff: changed > 0 ? PNG.sync.write(diff) : null };
}
