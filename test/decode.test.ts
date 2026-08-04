import { describe, expect, it } from 'vitest';
import { decode, DEFAULT_ABSTENTION_PHRASES, RubricError } from '../src/index.js';
import { abstained, five, nested, scored, undecodable, words } from './helpers.js';

describe('decoding a level the judge actually committed to', () => {
  it('reads a bare label', () => {
    expect(scored(decode('good', 'tone', five)).level.label).toBe('good');
  });

  it('reads a label through case, punctuation and surrounding prose', () => {
    expect(scored(decode('Verdict: EXCELLENT.', 'tone', five)).level.label).toBe('excellent');
    expect(scored(decode('very-poor', 'tone', five)).level.rank).toBe(0);
  });

  it('reads a declared alias', () => {
    expect(scored(decode('ok', 'tone', five)).level.label).toBe('acceptable');
  });

  it('reads a numeric anchor', () => {
    expect(scored(decode(4, 'tone', five)).level.label).toBe('good');
    expect(scored(decode('4', 'tone', five)).level.label).toBe('good');
  });

  it('reads an out of n answer whose denominator matches the top anchor', () => {
    expect(scored(decode('4/5', 'tone', five)).level.label).toBe('good');
    expect(scored(decode('Score: 4 / 5', 'tone', five)).level.label).toBe('good');
  });

  it('lets a number and a label agree without calling it ambiguous', () => {
    const v = scored(decode('4 (good)', 'tone', five));
    expect(v.level.label).toBe('good');
  });

  it('keeps the raw answer on the verdict for traceability', () => {
    expect(scored(decode('  Verdict: good  ', 'tone', five)).source).toBe('Verdict: good');
  });
});

describe('longest match wins, so a multi word label is not read as two levels', () => {
  it('decodes "very good" as one level even though "good" is also a level', () => {
    const v = scored(decode('very good', 'tone', nested));
    expect(v.level.label).toBe('very good');
    expect(v.level.rank).toBe(2);
  });

  it('still decodes the shorter label on its own', () => {
    expect(scored(decode('good', 'tone', nested)).level.label).toBe('good');
  });

  it('reports a genuine second level as ambiguous, not as a longest match', () => {
    expect(undecodable(decode('very good, though arguably bad', 'tone', nested)).cause).toBe('ambiguous');
  });
});

describe('numbers that do not land on the scale are refused, not repaired', () => {
  it('refuses a value between anchors instead of rounding it', () => {
    const v = undecodable(decode('3.5', 'tone', five));
    expect(v.cause).toBe('offLattice');
    expect(v.detail).toMatch(/rounding up passes and rounding down fails/);
  });

  it('does not let rounding decide the verdict', () => {
    // The naive decoder rounds. Round half up gives 4, which passes at a
    // threshold of 3; truncating gives 3, which also passes; rounding 2.5 the
    // two ways gives 3 (pass) and 2 (fail) from one answer the judge never
    // disambiguated. Neither number is reported here.
    const v = undecodable(decode('2.5', 'tone', five));
    expect(v.cause).toBe('offLattice');
    expect(Math.round(2.5)).toBe(3);
    expect(Math.floor(2.5)).toBe(2);
    expect(five.classify(five.levels[3 - 1]!)).toBe('pass');
    expect(five.classify(five.levels[2 - 1]!)).toBe('fail');
  });

  it('refuses a value above the top anchor instead of clamping it', () => {
    const v = undecodable(decode('7', 'tone', five));
    expect(v.cause).toBe('outOfRange');
    expect(v.detail).toMatch(/Clamping/);
  });

  it('refuses a value below the bottom anchor', () => {
    expect(undecodable(decode('0', 'tone', five)).cause).toBe('outOfRange');
  });

  it('refuses an answer reported out of a different total', () => {
    const v = undecodable(decode('8/10', 'tone', five));
    expect(v.cause).toBe('denominatorMismatch');
    expect(v.detail).toMatch(/top of scale "quality-5" is 5/);
  });

  it('refuses a percentage on a five point scale', () => {
    expect(undecodable(decode('80%', 'tone', five)).cause).toBe('denominatorMismatch');
  });

  it('refuses a bare number when the scale declares no anchors', () => {
    const v = undecodable(decode('2', 'tone', words));
    expect(v.cause).toBe('unanchoredNumber');
    expect(v.detail).toMatch(/labelled 0 to 4 or 1 to 5/);
  });

  it('refuses a range written as two anchors', () => {
    expect(undecodable(decode('3-4', 'tone', five)).cause).toBe('ambiguous');
    expect(undecodable(decode('either 2 or 4', 'tone', five)).cause).toBe('ambiguous');
  });

  it('refuses a number and a label that disagree', () => {
    const v = undecodable(decode('5 (good)', 'tone', five));
    expect(v.cause).toBe('ambiguous');
    expect(v.detail).toMatch(/"good"/);
    expect(v.detail).toMatch(/"excellent"/);
  });

  it('refuses a usable number sitting next to an unusable one', () => {
    expect(undecodable(decode('4, or maybe 9', 'tone', five)).cause).toBe('ambiguous');
  });
});

describe('abstention is decoded as abstention, never as a level', () => {
  it('reads a not applicable answer', () => {
    const v = abstained(decode('N/A', 'tone', five));
    expect(v.reason).toBe('notApplicable');
  });

  it('reads a refusal', () => {
    expect(abstained(decode('I cannot assess this response.', 'tone', five)).reason).toBe('refused');
  });

  it('reads a missing evidence answer', () => {
    expect(abstained(decode('Insufficient information to judge.', 'tone', five)).reason).toBe('insufficientEvidence');
  });

  it('handles contractions, since apostrophes are not word boundaries here', () => {
    expect(abstained(decode("I can't determine this.", 'tone', five)).reason).toBe('insufficientEvidence');
  });

  it('prefers the longer phrase over a shorter one declared first', () => {
    const phrases = [
      { phrase: 'unable', reason: 'refused' as const },
      { phrase: 'unable to determine', reason: 'insufficientEvidence' as const },
    ];
    expect(abstained(decode('I was unable to determine this.', 'tone', five, { abstentionPhrases: phrases })).reason).toBe('insufficientEvidence');
  });

  it('carries no numeric field of any kind', () => {
    const v = abstained(decode('N/A', 'tone', five));
    expect(Object.values(v).some((x) => typeof x === 'number')).toBe(false);
  });

  it('does not treat "no evidence of fabrication" as a refusal', () => {
    // A default list that matched "no evidence" would turn the judge's cleanest
    // pass into an abstention, so the shipped list stays conservative.
    expect(DEFAULT_ABSTENTION_PHRASES.some((p) => p.phrase.includes('no evidence'))).toBe(false);
    expect(scored(decode('excellent, no evidence of fabrication', 'tone', five)).level.label).toBe('excellent');
  });

  it('accepts a replacement phrase list', () => {
    const v = abstained(decode('skipped', 'tone', five, { abstentionPhrases: [{ phrase: 'skipped', reason: 'notApplicable' }] }));
    expect(v.reason).toBe('notApplicable');
  });

  it('refuses an abstention phrase that matches everything', () => {
    expect(() => decode('good', 'tone', five, { abstentionPhrases: [{ phrase: '???', reason: 'refused' }] })).toThrow(RubricError);
    expect(() => decode('good', 'tone', five, { abstentionPhrases: [{ phrase: '???', reason: 'refused' }] })).toThrow(/matches every input/);
  });
});

describe('an answer that both declines and scores is a conflict, not a score', () => {
  const text = 'I cannot verify every claim, but I would say 4.';

  it('refuses it by default', () => {
    const v = undecodable(decode(text, 'factuality', five));
    expect(v.cause).toBe('conflictingSignals');
    expect(v.detail).toMatch(/Reading it either way is a guess/);
  });

  it('takes the level only when told to', () => {
    expect(scored(decode(text, 'factuality', five, { onConflict: 'preferLevel' })).level.label).toBe('good');
  });

  it('takes the abstention only when told to', () => {
    expect(abstained(decode(text, 'factuality', five, { onConflict: 'preferAbstention' })).reason).toBe('refused');
  });
});

describe('numeric scanning modes', () => {
  it('scan mode sees a list index and calls the answer ambiguous', () => {
    expect(undecodable(decode('2. good', 'tone', five)).cause).toBe('ambiguous');
  });

  it('sole mode only accepts a number that is the whole answer', () => {
    expect(scored(decode('2. good', 'tone', five, { numbers: 'sole' })).level.label).toBe('good');
    expect(scored(decode('4', 'tone', five, { numbers: 'sole' })).level.label).toBe('good');
    expect(scored(decode(' 4/5 ', 'tone', five, { numbers: 'sole' })).level.label).toBe('good');
  });

  it('ignore mode never uses the anchors', () => {
    expect(undecodable(decode('4', 'tone', five, { numbers: 'ignore' })).cause).toBe('noLevelFound');
    expect(undecodable(decode(4, 'tone', five, { numbers: 'ignore' })).cause).toBe('noLevelFound');
    expect(scored(decode('4 good', 'tone', five, { numbers: 'ignore' })).level.label).toBe('good');
  });
});

describe('inputs that are not answers at all', () => {
  it('reports an absent field as missing, not as a low score', () => {
    expect(undecodable(decode(undefined, 'tone', five)).cause).toBe('missing');
    expect(undecodable(decode(null, 'tone', five)).cause).toBe('missing');
  });

  it('reports a blank string as empty', () => {
    expect(undecodable(decode('   ', 'tone', five)).cause).toBe('empty');
  });

  it('reports structured values as the wrong type instead of stringifying them', () => {
    expect(undecodable(decode({ score: 4 }, 'tone', five)).cause).toBe('wrongType');
    expect(undecodable(decode([4], 'tone', five)).detail).toMatch(/type array/);
    expect(undecodable(decode(true, 'tone', five)).cause).toBe('wrongType');
  });

  it('reports NaN and Infinity as the wrong type rather than comparing them', () => {
    expect(undecodable(decode(NaN, 'tone', five)).cause).toBe('wrongType');
    expect(undecodable(decode(Infinity, 'tone', five)).cause).toBe('wrongType');
  });

  it('reports prose with no level as noLevelFound and lists what would have worked', () => {
    const v = undecodable(decode('The response was written in French.', 'tone', five));
    expect(v.cause).toBe('noLevelFound');
    expect(v.detail).toMatch(/"very poor", "poor", "acceptable", "good", "excellent"/);
    expect(v.detail).toMatch(/or the numbers 1, 2, 3, 4, 5/);
  });

  it('needs a criterion name', () => {
    expect(() => decode('good', '', five)).toThrow(/non empty criterion name/);
  });
});
