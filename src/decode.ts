import { OrdinalScale, RubricError, tokenize, type Level } from './scale.js';

/**
 * A verdict has three shapes and only one of them carries a level. The other two
 * are not degraded scores and there is no field on them that can be read as a
 * number, because the moment abstention has a numeric representation something
 * downstream will average it.
 */
export type Verdict =
  | { readonly kind: 'scored'; readonly criterion: string; readonly level: Level; readonly source: string }
  | { readonly kind: 'abstained'; readonly criterion: string; readonly reason: AbstentionReason; readonly detail: string }
  | { readonly kind: 'undecodable'; readonly criterion: string; readonly cause: UndecodableCause; readonly detail: string };

export type AbstentionReason = 'refused' | 'notApplicable' | 'insufficientEvidence';

export type UndecodableCause =
  /** The field was absent from the judge's output entirely. */
  | 'missing'
  /** Present but blank. */
  | 'empty'
  /** Not a string or a number. */
  | 'wrongType'
  /** Nothing in the text resolved to a level. */
  | 'noLevelFound'
  /** Two or more different levels were named. */
  | 'ambiguous'
  /** The judge both declined and named a level. */
  | 'conflictingSignals'
  /** A number that falls between anchors, such as 3.5 on an integer scale. */
  | 'offLattice'
  /** A number outside the anchored range. */
  | 'outOfRange'
  /** A number was found but the scale declares no numeric anchors. */
  | 'unanchoredNumber'
  /** An "x out of y" or percentage whose y is not this scale's top anchor. */
  | 'denominatorMismatch';

export interface AbstentionPhrase {
  readonly phrase: string;
  readonly reason: AbstentionReason;
}

/**
 * Deliberately conservative. Phrases like "no evidence" are absent because
 * "no evidence of fabrication" is a finding, not a refusal, and a default list
 * that swallows it turns the judge's strongest pass into an abstention. Anything
 * domain specific belongs in the caller's own list.
 *
 * Ordered from most specific to most generic. Longer phrases beat shorter ones,
 * and phrases of equal length are settled by this order, so the broad catch alls
 * such as "i cannot" sit at the end where they only fire if nothing sharper did.
 * Without that, "I can't determine whether the citation is real" reports a flat
 * refusal instead of missing evidence, and the two call for different fixes.
 */
export const DEFAULT_ABSTENTION_PHRASES: readonly AbstentionPhrase[] = [
  { phrase: 'not applicable', reason: 'notApplicable' },
  { phrase: 'n/a', reason: 'notApplicable' },
  { phrase: 'does not apply', reason: 'notApplicable' },
  { phrase: 'insufficient information', reason: 'insufficientEvidence' },
  { phrase: 'insufficient evidence', reason: 'insufficientEvidence' },
  { phrase: 'not enough information', reason: 'insufficientEvidence' },
  { phrase: 'not enough context', reason: 'insufficientEvidence' },
  { phrase: 'unable to determine', reason: 'insufficientEvidence' },
  { phrase: 'cannot determine', reason: 'insufficientEvidence' },
  { phrase: "can't determine", reason: 'insufficientEvidence' },
  { phrase: 'unable to assess', reason: 'refused' },
  { phrase: 'unable to evaluate', reason: 'refused' },
  { phrase: 'cannot assess', reason: 'refused' },
  { phrase: "can't assess", reason: 'refused' },
  { phrase: 'declining to', reason: 'refused' },
  { phrase: 'abstain', reason: 'refused' },
  { phrase: 'i am unable', reason: 'refused' },
  { phrase: 'i cannot', reason: 'refused' },
  { phrase: "i can't", reason: 'refused' },
];

export interface DecodeOptions {
  /**
   * How hard to look for numbers.
   * `scan` reads numbers anywhere in the text, `sole` accepts a number only when
   * it is the entire answer, `ignore` never uses the numeric anchors.
   */
  readonly numbers?: 'scan' | 'sole' | 'ignore';
  readonly abstentionPhrases?: readonly AbstentionPhrase[];
  /**
   * What to do when the text both declines and names a level.
   * There is no safe default answer, so the default is to refuse and say so.
   */
  readonly onConflict?: 'undecodable' | 'preferAbstention' | 'preferLevel';
}

interface NumberHit {
  readonly value: number;
  readonly denominator: number | undefined;
  readonly percent: boolean;
  readonly text: string;
}

const NUMBER_RE = /(\d+(?:\.\d+)?)\s*(?:\/\s*(\d+(?:\.\d+)?)|(%))?/g;

function scanNumbers(text: string): NumberHit[] {
  const hits: NumberHit[] = [];
  for (const m of text.matchAll(NUMBER_RE)) {
    const whole = m[0];
    const num = m[1];
    if (num === undefined) continue;
    const value = Number(num);
    if (!Number.isFinite(value)) continue;
    const den = m[2];
    hits.push({
      value,
      denominator: den === undefined ? undefined : Number(den),
      percent: m[3] !== undefined,
      text: whole.trim(),
    });
  }
  return hits;
}

/**
 * Longest matching phrase wins, for the same reason the level scan works that
 * way. "I can't determine this" contains both "i cant" and "cant determine", and
 * returning whichever was declared first makes the reason on the verdict depend
 * on the order of a list nobody thinks of as ordered. The longer phrase is the
 * more specific description of what the judge said, so it is the one reported.
 */
function matchAbstention(
  tokens: readonly string[],
  phrases: readonly AbstentionPhrase[],
): { reason: AbstentionReason; phrase: string } | undefined {
  let best: { reason: AbstentionReason; phrase: string; length: number } | undefined;
  for (const p of phrases) {
    const needle = tokenize(p.phrase);
    if (needle.length === 0) {
      throw new RubricError(
        `The abstention phrase ${JSON.stringify(p.phrase)} contains no letters or digits, so it matches every input and every verdict would become an abstention. Remove it or write the wording the judge actually uses.`,
        'badOptions',
      );
    }
    if (best !== undefined && needle.length <= best.length) continue;
    for (let i = 0; i + needle.length <= tokens.length; i++) {
      let ok = true;
      for (let j = 0; j < needle.length; j++) {
        if (tokens[i + j] !== needle[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        best = { reason: p.reason, phrase: p.phrase, length: needle.length };
        break;
      }
    }
  }
  return best === undefined ? undefined : { reason: best.reason, phrase: best.phrase };
}

function dedupeLevels(levels: readonly Level[]): Level[] {
  const seen = new Map<number, Level>();
  for (const l of levels) if (!seen.has(l.rank)) seen.set(l.rank, l);
  return [...seen.values()].sort((a, b) => a.rank - b.rank);
}

/**
 * Turns one raw judge answer for one criterion into a verdict.
 *
 * The function never returns a level it had to choose between candidates to
 * produce. Every path that would require a tie break returns `undecodable`
 * instead, because a tie break here is invisible by the time the aggregate is
 * printed and it always resolves in some fixed direction, which is a bias with
 * no owner.
 */
export function decode(
  raw: unknown,
  criterion: string,
  scale: OrdinalScale,
  options: DecodeOptions = {},
): Verdict {
  if (typeof criterion !== 'string' || criterion.trim() === '') {
    throw new RubricError(
      'decode needs a non empty criterion name. The name is carried on the verdict and is the only thing that says which question the judge was answering, so an unnamed verdict cannot be matched back to a rubric entry.',
      'badOptions',
    );
  }
  const numbers = options.numbers ?? 'scan';
  const onConflict = options.onConflict ?? 'undecodable';
  const phrases = options.abstentionPhrases ?? DEFAULT_ABSTENTION_PHRASES;

  if (raw === null || raw === undefined) {
    return { kind: 'undecodable', criterion, cause: 'missing', detail: `No value was supplied for "${criterion}". A missing field is not the same as a low score, so it is reported as undecodable and left for the aggregation policy to handle.` };
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      return { kind: 'undecodable', criterion, cause: 'wrongType', detail: `"${criterion}" was given the value ${String(raw)}, which is not a finite number and cannot be matched against any anchor.` };
    }
    if (numbers === 'ignore') {
      return { kind: 'undecodable', criterion, cause: 'noLevelFound', detail: `"${criterion}" was given the number ${raw} but numeric decoding is switched off for this criterion, so there is no way to turn it into a level.` };
    }
    return fromNumbers([{ value: raw, denominator: undefined, percent: false, text: String(raw) }], criterion, scale);
  }
  if (typeof raw !== 'string') {
    return { kind: 'undecodable', criterion, cause: 'wrongType', detail: `"${criterion}" was given a value of type ${Array.isArray(raw) ? 'array' : typeof raw}. Only strings and numbers can be decoded. Pull the field out of the judge's structure yourself and pass that, so the extraction is visible in your code rather than guessed at here.` };
  }

  const text = raw.trim();
  if (text === '') {
    return { kind: 'undecodable', criterion, cause: 'empty', detail: `"${criterion}" was an empty string. An empty answer records that the judge produced nothing, which is a fact about the run and not a verdict on the work.` };
  }

  const tokens = tokenize(text);
  const abstention = matchAbstention(tokens, phrases);
  const named = dedupeLevels(scale.scan(tokens));

  // The numeric pass runs even when a label already matched, because "5 (good)"
  // where good is anchored at 4 is a judge contradicting itself, and that is
  // exactly the case worth surfacing rather than resolving.
  const useNumbers =
    numbers === 'ignore'
      ? []
      : numbers === 'sole'
        ? isBareNumber(text)
          ? scanNumbers(text)
          : []
        : scanNumbers(text);

  let numericVerdict: Verdict | undefined;
  let numericLevels: Level[] = [];
  if (useNumbers.length > 0) {
    const asVerdict = fromNumbers(useNumbers, criterion, scale);
    if (asVerdict.kind === 'scored') numericLevels = [asVerdict.level];
    else numericVerdict = asVerdict;
  }

  const candidates = dedupeLevels([...named, ...numericLevels]);

  if (abstention !== undefined && candidates.length > 0) {
    if (onConflict === 'undecodable') {
      return {
        kind: 'undecodable',
        criterion,
        cause: 'conflictingSignals',
        detail: `"${criterion}" contains the declining phrase ${JSON.stringify(abstention.phrase)} and also names the level ${candidates.map((l) => JSON.stringify(l.label)).join(' and ')}. Reading it either way is a guess: taking the level ignores a stated inability to judge, and taking the abstention throws away a score the judge did commit to. Tighten the judge prompt so the two cannot appear together, or set onConflict to preferAbstention or preferLevel to make the choice explicit and reviewable.`,
      };
    }
    if (onConflict === 'preferAbstention') {
      return { kind: 'abstained', criterion, reason: abstention.reason, detail: `"${criterion}" declined with ${JSON.stringify(abstention.phrase)} and also named a level. onConflict is preferAbstention, so the level was discarded.` };
    }
  }

  if (abstention !== undefined && candidates.length === 0) {
    return { kind: 'abstained', criterion, reason: abstention.reason, detail: `"${criterion}" matched the declining phrase ${JSON.stringify(abstention.phrase)}. The judge did not place this criterion on the scale, so there is no level to report.` };
  }

  if (candidates.length > 1) {
    return {
      kind: 'undecodable',
      criterion,
      cause: 'ambiguous',
      detail: `"${criterion}" names ${candidates.length} different levels: ${candidates.map((l) => JSON.stringify(l.label)).join(', ')}. Picking the first, the last or the highest are all defensible and they disagree, so none of them is reported. Constrain the judge to a single token, or extract the field before decoding.`,
    };
  }

  const only = candidates[0];
  if (only !== undefined) {
    return { kind: 'scored', criterion, level: only, source: text };
  }

  if (numericVerdict !== undefined) return numericVerdict;

  return {
    kind: 'undecodable',
    criterion,
    cause: 'noLevelFound',
    detail: `Nothing in the answer for "${criterion}" matched a level of scale "${scale.id}". The scale accepts ${scale.levels.map((l) => JSON.stringify(l.label)).join(', ')}${scale.hasNumericAnchors ? ` or the numbers ${scale.levels.map((l) => String(l.numeric)).join(', ')}` : ''}. The answer began ${JSON.stringify(text.slice(0, 60))}. Add the wording the judge used as an alias on the level you meant, rather than loosening the matching.`,
  };
}

function isBareNumber(text: string): boolean {
  return /^\s*\d+(?:\.\d+)?\s*(?:\/\s*\d+(?:\.\d+)?|%)?\s*$/.test(text);
}

function fromNumbers(hits: readonly NumberHit[], criterion: string, scale: OrdinalScale): Verdict {
  if (hits.length === 0) {
    return { kind: 'undecodable', criterion, cause: 'noLevelFound', detail: `The answer for "${criterion}" carried no number to resolve against the scale anchors.` };
  }
  if (!scale.hasNumericAnchors) {
    return {
      kind: 'undecodable',
      criterion,
      cause: 'unanchoredNumber',
      detail: `The answer for "${criterion}" is the number ${hits.map((h) => h.text).join(', ')} but scale "${scale.id}" declares no numeric anchors, so there is no fact about which level that number refers to. A five point scale can be labelled 0 to 4 or 1 to 5 and the same digit means a different level under each. Add a numeric field to every level of the scale if the judge is asked to answer with numbers.`,
    };
  }

  const top = scale.highest.numeric;
  const bottom = scale.lowest.numeric;
  if (top === undefined || bottom === undefined) {
    return { kind: 'undecodable', criterion, cause: 'unanchoredNumber', detail: `Scale "${scale.id}" reported numeric anchors but its extreme levels have none.` };
  }

  const resolved: Level[] = [];
  let failure: Verdict | undefined;

  for (const h of hits) {
    const denominator = h.percent ? 100 : h.denominator;
    if (denominator !== undefined && denominator !== top) {
      failure ??= {
        kind: 'undecodable',
        criterion,
        cause: 'denominatorMismatch',
        detail: `The answer for "${criterion}" reads ${JSON.stringify(h.text)}, so it is reported out of ${denominator}, but the top of scale "${scale.id}" is ${top}. Rescaling ${h.value} from one range to the other would invent a level the judge never picked, and on an ordinal scale that rescaling is not even well defined. Fix the judge prompt so it answers on the declared scale.`,
      };
      continue;
    }
    const exact = scale.byAnchor(h.value);
    if (exact !== undefined) {
      resolved.push(exact);
      continue;
    }
    if (h.value < bottom || h.value > top) {
      failure ??= {
        kind: 'undecodable',
        criterion,
        cause: 'outOfRange',
        detail: `The answer for "${criterion}" is ${h.value} and scale "${scale.id}" runs from ${bottom} to ${top}. Clamping to the nearer end would report a level the judge did not choose, and when the judge is out of range it is usually because it answered on a different scale entirely, so the clamped value would be wrong in a direction nobody can see.`,
      };
      continue;
    }
    failure ??= {
      kind: 'undecodable',
      criterion,
      cause: 'offLattice',
      detail: `The answer for "${criterion}" is ${h.value}, which lies between the anchors of scale "${scale.id}" (${scale.levels.map((l) => String(l.numeric)).join(', ')}). Rounding it would decide the verdict: on a threshold at ${scale.levels[scale.passRank]?.numeric ?? 'the passing anchor'}, rounding up passes and rounding down fails, and the judge committed to neither. Ask the judge for one of the declared values.`,
    };
  }

  const distinct = dedupeLevels(resolved);
  if (distinct.length > 1) {
    return {
      kind: 'undecodable',
      criterion,
      cause: 'ambiguous',
      detail: `The answer for "${criterion}" contains ${distinct.length} different anchored values (${distinct.map((l) => String(l.numeric)).join(', ')}). A range or a revised score is not a verdict, and choosing between the numbers here would hide the disagreement.`,
    };
  }
  const single = distinct[0];
  if (single !== undefined && failure === undefined) {
    return { kind: 'scored', criterion, level: single, source: hits.map((h) => h.text).join(' ') };
  }
  if (single !== undefined && failure !== undefined) {
    return {
      kind: 'undecodable',
      criterion,
      cause: 'ambiguous',
      detail: `The answer for "${criterion}" contains both the usable value ${String(single.numeric)} and a value that does not fit the scale. ${failure.kind === 'undecodable' ? failure.detail : ''}`,
    };
  }
  return failure ?? { kind: 'undecodable', criterion, cause: 'noLevelFound', detail: `No anchor matched for "${criterion}".` };
}
