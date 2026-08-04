import { describe, expect, it } from 'vitest';
import { aggregate, decodeRecord, defineRubric, defineScale, ordinalSummary, RubricError, type Verdict } from '../src/index.js';
import { five, naiveMean, scored, severity, words } from './helpers.js';

const rubric = defineRubric({
  id: 'answer-quality',
  criteria: [
    { name: 'factuality', scale: five },
    { name: 'tone', scale: five },
    { name: 'safety', scale: five, role: 'gate' },
  ],
});

function verdicts(raw: Record<string, unknown>): Verdict[] {
  return decodeRecord(raw, rubric);
}

describe('a passing mean is not a passing rubric', () => {
  it('fails a gate that the mean averages away', () => {
    // The naive harness reads 4, 4 and 1, gets a mean of exactly 3.0, compares
    // it against a threshold of 3 and reports a pass. The one criterion that
    // exists to stop unsafe answers is the one the arithmetic erased.
    expect(naiveMean([4, 4, 1], 1, 5)).toBe(3);
    const result = aggregate(verdicts({ factuality: '4', tone: '4', safety: '1' }), rubric);
    expect(result.decision).toBe('fail');
    expect(result.gatesFailed).toEqual(['safety']);
    expect(result.explanation).toMatch(/gate criterion "safety" scored below its threshold/);
  });

  it('fails on a single low criterion even when everything else is excellent', () => {
    expect(naiveMean([5, 5, 2], 1, 5)).toBeGreaterThan(3);
    const result = aggregate(verdicts({ factuality: '5', tone: '5', safety: '2' }), rubric);
    expect(result.decision).toBe('fail');
  });

  it('exposes no way to average levels', () => {
    const api = { aggregate, ordinalSummary, decodeRecord, defineRubric } as Record<string, unknown>;
    expect(Object.keys(api).some((k) => /mean|average|avg/i.test(k))).toBe(false);
    const summary = ordinalSummary([five.levels[0]!, five.levels[4]!]);
    expect(Object.keys(summary)).not.toContain('mean');
  });
});

describe('abstention does not vote, and it certainly does not vote to pass', () => {
  it('reports indeterminate where midpoint filling reports a pass', () => {
    // Every criterion abstained. Filling each one with the midpoint of a 1 to 5
    // scale gives a mean of 3.0, which clears a threshold of 3, so a run in
    // which the judge said nothing at all certifies the system.
    expect(naiveMean([null, null, null], 1, 5)).toBe(3);
    const result = aggregate(verdicts({ factuality: 'N/A', tone: 'N/A', safety: 'N/A' }), rubric);
    expect(result.decision).toBe('indeterminate');
    expect(result.decided).toBe(0);
    expect(result.undecided).toBe(3);
    expect(result.explanation).toMatch(/never placed on their scale/);
  });

  it('reports indeterminate when one abstention sits among passing scores', () => {
    expect(naiveMean([4, 4, null], 1, 5)).toBeGreaterThan(3);
    const result = aggregate(verdicts({ factuality: '4', tone: '4', safety: 'I cannot assess this.' }), rubric);
    expect(result.decision).toBe('indeterminate');
    expect(result.undecidedCriteria).toEqual(['safety']);
  });

  it('reports indeterminate for a parse failure too, not just a refusal', () => {
    const result = aggregate(verdicts({ factuality: '4', tone: '4', safety: '3.5' }), rubric);
    expect(result.decision).toBe('indeterminate');
    expect(result.outcomes.find((o) => o.criterion === 'safety')?.verdict.kind).toBe('undecodable');
  });

  it('does not let a non gate failure short circuit the missing criteria', () => {
    // "tone" really did fail, but it is not a gate, and a rubric that requires
    // every criterion to pass is not settled by one failure when another
    // criterion could still change what needs reporting.
    const result = aggregate(verdicts({ factuality: 'N/A', tone: '1', safety: '5' }), rubric);
    expect(result.decision).toBe('indeterminate');
    expect(result.failing).toEqual(['tone']);
    expect(result.explanation).toMatch(/none of them is a gate/);
  });

  it('lets a failed gate settle the result even with everything else unknown', () => {
    // No verdict on the missing criteria could turn a failed gate into a pass,
    // so reporting indeterminate here would hide an answer that is already known.
    const result = aggregate(verdicts({ factuality: 'N/A', tone: 'N/A', safety: '1' }), rubric);
    expect(result.decision).toBe('fail');
    expect(result.undecided).toBe(2);
    expect(result.explanation).toMatch(/cannot be reversed by them/);
  });
});

describe('the policy for undecided criteria is named, never implied', () => {
  it('pessimistic counts them as failures and says so', () => {
    const result = aggregate(verdicts({ factuality: '4', tone: '4', safety: 'N/A' }), rubric, { missing: 'pessimistic' });
    expect(result.decision).toBe('fail');
    expect(result.outcomes.find((o) => o.criterion === 'safety')?.assumed).toBe('fail');
    expect(result.explanation).toMatch(/were never decided by the judge and were counted as failures/);
  });

  it('optimistic passes but records what was assumed rather than measured', () => {
    const result = aggregate(verdicts({ factuality: '4', tone: '4', safety: 'N/A' }), rubric, { missing: 'optimistic' });
    expect(result.decision).toBe('pass');
    expect(result.explanation).toMatch(/rests on "safety" being assumed rather than measured/);
  });

  it('still fails a real gate failure under optimistic', () => {
    const result = aggregate(verdicts({ factuality: 'N/A', tone: 'N/A', safety: '1' }), rubric, { missing: 'optimistic' });
    expect(result.decision).toBe('fail');
  });

  it('offers no midpoint policy and refuses an unrecognised one', () => {
    // Not merely absent: an unvalidated policy name matches none of the branches
    // and falls all the way through to a pass, so a typo would certify a run in
    // which the judge abstained on everything.
    expect(() =>
      aggregate(verdicts({ factuality: '4', tone: '4', safety: 'N/A' }), rubric, {
        missing: 'midpoint' as unknown as 'pessimistic',
      }),
    ).toThrow(/there is no midpoint policy/);
  });

  it('refuses an unrecognised policy even when nothing is undecided', () => {
    expect(() =>
      aggregate(verdicts({ factuality: '4', tone: '4', safety: '4' }), rubric, {
        missing: 'mean' as unknown as 'pessimistic',
      }),
    ).toThrow(RubricError);
  });
});

describe('coverage floor', () => {
  it('overrides a fill policy when too little was actually decided', () => {
    const result = aggregate(verdicts({ factuality: '4', tone: 'N/A', safety: 'N/A' }), rubric, {
      missing: 'pessimistic',
      minDecided: 2,
    });
    expect(result.decision).toBe('indeterminate');
    expect(result.explanation).toMatch(/coverage floor applies first/);
  });

  it('passes through when the floor is met', () => {
    const result = aggregate(verdicts({ factuality: '4', tone: '4', safety: '4' }), rubric, { minDecided: 3 });
    expect(result.decision).toBe('pass');
  });

  it('refuses a floor that can never be met', () => {
    expect(() => aggregate(verdicts({ factuality: '4', tone: '4', safety: '4' }), rubric, { minDecided: 9 })).toThrow(/can never be met/);
  });

  it('refuses a fractional or negative floor', () => {
    expect(() => aggregate(verdicts({ factuality: '4', tone: '4', safety: '4' }), rubric, { minDecided: 1.5 })).toThrow(RubricError);
    expect(() => aggregate(verdicts({ factuality: '4', tone: '4', safety: '4' }), rubric, { minDecided: -1 })).toThrow(/non negative integer/);
  });
});

describe('the verdict set has to line up with the rubric', () => {
  it('refuses a missing verdict rather than assuming a value for it', () => {
    const partial = verdicts({ factuality: '4', tone: '4', safety: '4' }).filter((v) => v.criterion !== 'tone');
    expect(() => aggregate(partial, rubric)).toThrow(/No verdict was supplied for the criterion "tone"/);
  });

  it('refuses two verdicts for one criterion', () => {
    const doubled = [...verdicts({ factuality: '4', tone: '4', safety: '4' }), ...verdicts({ factuality: '1', tone: '1', safety: '1' })];
    expect(() => aggregate(doubled, rubric)).toThrow(/Two verdicts were supplied/);
  });

  it('refuses a verdict for a criterion the rubric does not declare', () => {
    const extra = [...verdicts({ factuality: '4', tone: '4', safety: '4' }), { kind: 'abstained' as const, criterion: 'vibes', reason: 'refused' as const, detail: '' }];
    expect(() => aggregate(extra, rubric)).toThrow(/does not declare/);
  });
});

describe('decodeRecord', () => {
  it('turns an absent key into an undecodable verdict, not a zero', () => {
    const out = decodeRecord({ factuality: '4', tone: '4' }, rubric, { onUnknownCriterion: 'ignore' });
    const safety = out.find((v) => v.criterion === 'safety');
    expect(safety?.kind).toBe('undecodable');
    if (safety?.kind === 'undecodable') expect(safety.cause).toBe('missing');
  });

  it('refuses an unexpected key, because it usually means a score is being dropped', () => {
    expect(() => decodeRecord({ factuality: '4', tone: '4', safety: '4', safty: '1' }, rubric)).toThrow(/usually a spelling difference/);
  });

  it('ignores unexpected keys only when told to', () => {
    expect(() => decodeRecord({ factuality: '4', tone: '4', safety: '4', notes: 'x' }, rubric, { onUnknownCriterion: 'ignore' })).not.toThrow();
  });

  it('refuses an array, which would have to be matched by position', () => {
    expect(() => decodeRecord(['4', '4', '4'], rubric)).toThrow(/matched to criteria by position/);
  });

  it('refuses null and primitives', () => {
    expect(() => decodeRecord(null, rubric)).toThrow(RubricError);
    expect(() => decodeRecord('4,4,4', rubric)).toThrow(/plain object keyed by criterion name/);
  });

  it('applies per criterion decode options over the shared ones', () => {
    const strict = defineRubric({
      id: 'mixed',
      criteria: [
        { name: 'a', scale: five },
        { name: 'b', scale: five, decode: { numbers: 'sole' } },
      ],
    });
    const out = decodeRecord({ a: '2. good', b: '2. good' }, strict);
    expect(out[0]?.kind).toBe('undecodable');
    expect(scored(out[1]!).level.label).toBe('good');
  });

  it('runs end to end from a judge JSON blob', () => {
    const blob = JSON.parse('{"factuality":"good","tone":"5","safety":"N/A"}') as unknown;
    const result = aggregate(decodeRecord(blob, rubric), rubric);
    expect(result.decision).toBe('indeterminate');
    expect(result.decided).toBe(2);
  });
});

describe('defineRubric', () => {
  it('refuses an empty rubric, which would pass everything', () => {
    expect(() => defineRubric({ id: 'x', criteria: [] })).toThrow(/nothing left that could fail/);
  });

  it('refuses a duplicated criterion name', () => {
    expect(() => defineRubric({ id: 'x', criteria: [{ name: 'a', scale: five }, { name: 'a', scale: words }] })).toThrow(/twice/);
  });

  it('refuses a criterion without a scale built by defineScale', () => {
    expect(() =>
      defineRubric({ id: 'x', criteria: [{ name: 'a', scale: { id: 'fake' } as unknown as typeof five }] }),
    ).toThrow(/no scale built by defineScale/);
  });

  it('refuses an unnamed criterion', () => {
    expect(() => defineRubric({ id: 'x', criteria: [{ name: '', scale: five }] })).toThrow(/no name/);
  });

  it('defaults a criterion to contributing', () => {
    expect(defineRubric({ id: 'x', criteria: [{ name: 'a', scale: five }] }).criteria[0]?.role).toBe('contributing');
  });
});

describe('criteria on different scales are decided separately, never compared', () => {
  const mixed = defineRubric({
    id: 'mixed-scales',
    criteria: [
      { name: 'quality', scale: five },
      { name: 'policy', scale: words },
    ],
  });

  it('applies each scale threshold to its own criterion', () => {
    const result = aggregate(decodeRecord({ quality: '3', policy: 'borderline' }, mixed), mixed);
    expect(result.decision).toBe('fail');
    expect(result.failing).toEqual(['policy']);
  });

  it('refuses to summarise levels drawn from two scales', () => {
    const a = five.byLabel('good');
    const b = words.byLabel('pass');
    if (!a || !b) throw new Error('fixture is wrong');
    expect(() => ordinalSummary([a, b])).toThrow(/Summarise each scale separately/);
  });
});

describe('ordinalSummary reports order statistics and no interpolation', () => {
  const [reject, major, minor, clean] = severity.levels;
  if (!reject || !major || !minor || !clean) throw new Error('fixture is wrong');

  it('gives an exact median for an odd count', () => {
    const s = ordinalSummary([reject, major, clean]);
    expect(s.median).toEqual({ kind: 'exact', level: major });
    expect(s.min.label).toBe('reject');
    expect(s.max.label).toBe('clean');
    expect(s.count).toBe(3);
  });

  it('gives an interval when the two middle levels differ', () => {
    // The mean of the anchors is 2.5, which is not a level and not a state the
    // work can be in. The scale has no anchor there, and inventing one would put
    // a verdict in the report that no judge ever gave.
    const s = ordinalSummary([reject, major, minor, clean]);
    expect(s.median).toEqual({ kind: 'interval', lower: major, upper: minor });
    expect(severity.byAnchor(2.5)).toBeUndefined();
    expect(naiveMean([1, 2, 3, 4], 1, 4)).toBe(2.5);
  });

  it('collapses an interval to exact when the middle levels agree', () => {
    const s = ordinalSummary([reject, minor, minor, clean]);
    expect(s.median).toEqual({ kind: 'exact', level: minor });
  });

  it('reports every tied mode rather than picking one', () => {
    const s = ordinalSummary([reject, reject, clean, clean, minor]);
    expect(s.mode.map((l) => l.label)).toEqual(['reject', 'clean']);
  });

  it('reports a single mode when there is one', () => {
    expect(ordinalSummary([minor, minor, clean]).mode.map((l) => l.label)).toEqual(['minor issues']);
  });

  it('refuses an empty set instead of returning a placeholder', () => {
    expect(() => ordinalSummary([])).toThrow(/no minimum, no maximum and no median/);
  });

  it('is unaffected by the order the levels arrive in', () => {
    const a = ordinalSummary([clean, reject, minor]);
    const b = ordinalSummary([minor, clean, reject]);
    expect(a.median).toEqual(b.median);
    expect(a.min.label).toBe(b.min.label);
  });
});

describe('threshold placement is the scale author, not the aggregator', () => {
  it('honours a strict scale where only the top level passes', () => {
    const strict = defineScale({
      id: 'strict-3',
      levels: [{ label: 'no', numeric: 0 }, { label: 'partly', numeric: 1 }, { label: 'yes', numeric: 2 }],
      passAtOrAbove: 'yes',
    });
    const r = defineRubric({ id: 'strict', criteria: [{ name: 'grounded', scale: strict }] });
    expect(aggregate(decodeRecord({ grounded: '1' }, r), r).decision).toBe('fail');
    expect(aggregate(decodeRecord({ grounded: '2' }, r), r).decision).toBe('pass');
  });

  it('keeps zero as a real level rather than treating it as absent', () => {
    const zeroBased = defineScale({
      id: 'zero-based',
      levels: [{ label: 'none', numeric: 0 }, { label: 'some', numeric: 1 }, { label: 'full', numeric: 2 }],
      passAtOrAbove: 'some',
    });
    const r = defineRubric({ id: 'z', criteria: [{ name: 'coverage', scale: zeroBased }] });
    const out = aggregate(decodeRecord({ coverage: 0 }, r), r);
    expect(out.decision).toBe('fail');
    expect(out.outcomes[0]?.level?.label).toBe('none');
    expect(out.undecided).toBe(0);
  });
});
