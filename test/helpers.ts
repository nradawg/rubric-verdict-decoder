import { defineScale, type Verdict } from '../src/index.js';

/** 1 to 5, passing at 3. The shape most judge prompts ask for. */
export const five = defineScale({
  id: 'quality-5',
  levels: [
    { label: 'very poor', numeric: 1 },
    { label: 'poor', numeric: 2 },
    { label: 'acceptable', numeric: 3, aliases: ['ok'] },
    { label: 'good', numeric: 4 },
    { label: 'excellent', numeric: 5 },
  ],
  passAtOrAbove: 'acceptable',
});

/** Words only, no anchors. A bare number cannot be decoded against this. */
export const words = defineScale({
  id: 'verdict-words',
  levels: [{ label: 'fail' }, { label: 'borderline' }, { label: 'pass' }],
  passAtOrAbove: 'pass',
});

/** Overlapping labels, to pin down longest match. */
export const nested = defineScale({
  id: 'nested-3',
  levels: [{ label: 'bad' }, { label: 'good' }, { label: 'very good' }],
  passAtOrAbove: 'good',
});

/** Unevenly spaced by construction: the anchors are labels, not distances. */
export const severity = defineScale({
  id: 'severity-4',
  levels: [
    { label: 'reject', numeric: 1 },
    { label: 'major issues', numeric: 2 },
    { label: 'minor issues', numeric: 3 },
    { label: 'clean', numeric: 4 },
  ],
  passAtOrAbove: 'minor issues',
});

export function scored(v: Verdict) {
  if (v.kind !== 'scored') throw new Error(`expected a scored verdict, got ${v.kind}: ${JSON.stringify(v)}`);
  return v;
}

export function undecodable(v: Verdict) {
  if (v.kind !== 'undecodable') throw new Error(`expected an undecodable verdict, got ${v.kind}: ${JSON.stringify(v)}`);
  return v;
}

export function abstained(v: Verdict) {
  if (v.kind !== 'abstained') throw new Error(`expected an abstained verdict, got ${v.kind}: ${JSON.stringify(v)}`);
  return v;
}

/**
 * The implementation this library exists to refuse: pull a number out of every
 * criterion, fill the ones that have no number with the midpoint of the scale,
 * average, compare to the threshold.
 */
export function naiveMean(values: readonly (number | null)[], lo: number, hi: number): number {
  const mid = (lo + hi) / 2;
  const filled = values.map((v) => v ?? mid);
  return filled.reduce((a, b) => a + b, 0) / filled.length;
}
