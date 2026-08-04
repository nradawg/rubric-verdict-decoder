import { describe, expect, it } from 'vitest';
import { defineScale, RubricError } from '../src/index.js';
import { five, words } from './helpers.js';

describe('defineScale rejects definitions that cannot decode unambiguously', () => {
  it('refuses a scale with fewer than two levels', () => {
    expect(() => defineScale({ id: 'x', levels: [{ label: 'only' }], passAtOrAbove: 'only' })).toThrow(RubricError);
    expect(() => defineScale({ id: 'x', levels: [{ label: 'only' }], passAtOrAbove: 'only' })).toThrow(/at least 2/);
  });

  it('refuses an unnamed scale, since the id is the only cross scale guard', () => {
    expect(() => defineScale({ id: '   ', levels: [{ label: 'a' }, { label: 'b' }], passAtOrAbove: 'b' })).toThrow(/non empty id/);
  });

  it('refuses an alias that points at two levels', () => {
    expect(() =>
      defineScale({
        id: 'x',
        levels: [{ label: 'poor', aliases: ['weak'] }, { label: 'fine', aliases: ['Weak!'] }],
        passAtOrAbove: 'fine',
      }),
    ).toThrow(/both "poor" and "fine"/);
  });

  it('treats punctuation and case as the same alias when detecting a clash', () => {
    expect(() =>
      defineScale({ id: 'x', levels: [{ label: 'not good' }, { label: 'Not-Good' }], passAtOrAbove: 'Not-Good' }),
    ).toThrow(RubricError);
  });

  it('refuses an alias with no letters or digits, which would match nothing', () => {
    expect(() =>
      defineScale({ id: 'x', levels: [{ label: 'a', aliases: ['***'] }, { label: 'b' }], passAtOrAbove: 'b' }),
    ).toThrow(/matches nothing/);
  });

  it('refuses partial numeric anchoring', () => {
    expect(() =>
      defineScale({
        id: 'x',
        levels: [{ label: 'a', numeric: 1 }, { label: 'b' }, { label: 'c', numeric: 3 }],
        passAtOrAbove: 'c',
      }),
    ).toThrow(/Anchor every level or none/);
  });

  it('refuses anchors that contradict the declared ordering', () => {
    expect(() =>
      defineScale({
        id: 'x',
        levels: [{ label: 'worst', numeric: 5 }, { label: 'best', numeric: 1 }],
        passAtOrAbove: 'best',
      }),
    ).toThrow(/do not increase/);
  });

  it('refuses a repeated numeric anchor', () => {
    expect(() =>
      defineScale({
        id: 'x',
        levels: [{ label: 'a', numeric: 2 }, { label: 'b', numeric: 2 }],
        passAtOrAbove: 'b',
      }),
    ).toThrow(/two different levels at once/);
  });

  it('refuses a non finite anchor', () => {
    expect(() =>
      defineScale({ id: 'x', levels: [{ label: 'a', numeric: 1 }, { label: 'b', numeric: NaN }], passAtOrAbove: 'b' }),
    ).toThrow(/not a finite number/);
  });

  it('refuses a threshold that is not one of the levels', () => {
    expect(() => defineScale({ id: 'x', levels: [{ label: 'a' }, { label: 'b' }], passAtOrAbove: 'c' })).toThrow(/not one of its levels/);
  });

  it('refuses a threshold at the lowest level, where nothing can ever fail', () => {
    expect(() => defineScale({ id: 'x', levels: [{ label: 'a' }, { label: 'b' }], passAtOrAbove: 'a' })).toThrow(/can never fail on a score/);
  });

  it('refuses a missing threshold outright rather than defaulting to one', () => {
    expect(() =>
      defineScale({ id: 'x', levels: [{ label: 'a' }, { label: 'b' }] } as unknown as Parameters<typeof defineScale>[0]),
    ).toThrow(/needs passAtOrAbove/);
  });
});

describe('level lookup and classification', () => {
  it('resolves a label through punctuation and case differences', () => {
    expect(five.byLabel('Very  Poor')?.rank).toBe(0);
    expect(five.byLabel('very-poor')?.rank).toBe(0);
    expect(five.byLabel('OK')?.label).toBe('acceptable');
  });

  it('exposes anchors only when every level declares one', () => {
    expect(five.hasNumericAnchors).toBe(true);
    expect(words.hasNumericAnchors).toBe(false);
    expect(words.byAnchor(2)).toBeUndefined();
  });

  it('classifies at the threshold boundary, not above it', () => {
    const acceptable = five.byLabel('acceptable');
    const poor = five.byLabel('poor');
    if (!acceptable || !poor) throw new Error('fixture is wrong');
    expect(five.classify(acceptable)).toBe('pass');
    expect(five.classify(poor)).toBe('fail');
  });

  it('refuses to compare levels from different scales', () => {
    const a = five.byLabel('good');
    const b = words.byLabel('pass');
    if (!a || !b) throw new Error('fixture is wrong');
    expect(() => five.compare(a, b)).toThrow(/rank 3 of one scale and rank 3 of another/);
  });

  it('refuses to classify a level against a scale it does not belong to', () => {
    const b = words.byLabel('pass');
    if (!b) throw new Error('fixture is wrong');
    expect(() => five.classify(b)).toThrow(/Thresholds are declared per scale/);
  });

  it('compares within a scale by rank', () => {
    const good = five.byLabel('good');
    const poor = five.byLabel('poor');
    if (!good || !poor) throw new Error('fixture is wrong');
    expect(five.compare(good, poor)).toBeGreaterThan(0);
    expect(five.compare(poor, good)).toBeLessThan(0);
    expect(five.compare(good, good)).toBe(0);
  });

  it('reports the extremes of the scale', () => {
    expect(five.lowest.label).toBe('very poor');
    expect(five.highest.label).toBe('excellent');
  });
});
