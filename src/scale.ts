/**
 * Ordinal scales.
 *
 * A level carries a `rank`, which is a position in an ordering, and an optional
 * `numeric` anchor, which is the token the judge was asked to emit. Neither is a
 * quantity. Nothing in this file exposes addition, subtraction or a mean over
 * levels, because the distance between "poor" and "fair" is not knowable from the
 * labels and is not required to be the same as the distance between "good" and
 * "excellent". Everything downstream is built from comparison only.
 */

export type RubricErrorCode =
  | 'badScale'
  | 'badRubric'
  | 'badOptions'
  | 'badInput'
  | 'scaleMismatch'
  | 'unknownCriterion'
  | 'incompleteVerdicts';

export class RubricError extends Error {
  readonly code: RubricErrorCode;
  constructor(message: string, code: RubricErrorCode) {
    super(message);
    this.name = 'RubricError';
    this.code = code;
  }
}

export interface Level {
  readonly scaleId: string;
  readonly label: string;
  /** Position in the declared ordering. 0 is the worst level. Not a score. */
  readonly rank: number;
  /** The number the judge was asked to emit for this level, when one was declared. */
  readonly numeric: number | undefined;
}

export interface LevelSpec {
  label: string;
  aliases?: readonly string[];
  numeric?: number;
}

export interface OrdinalScaleSpec {
  id: string;
  /** Ordered from worst to best. */
  levels: readonly LevelSpec[];
  /** Label at or above which this criterion counts as passing. */
  passAtOrAbove: string;
}

/**
 * Apostrophes are removed rather than turned into separators so that "can't"
 * becomes one token, "cant", instead of the two tokens "can" and "t". Everything
 * that is not a letter or a digit becomes a boundary, which means "n/a", "n-a"
 * and "N / A" all tokenize identically and an alias only has to be written once.
 */
export function tokenize(text: string): string[] {
  return text.toLowerCase().replace(/['‘’ʼ]/g, '').match(/[\p{L}\p{N}]+/gu) ?? [];
}

function aliasKey(text: string): string {
  return tokenize(text).join(' ');
}

export class OrdinalScale {
  readonly id: string;
  readonly levels: readonly Level[];
  /** Rank of the lowest passing level. */
  readonly passRank: number;
  /** True when every level declares a numeric anchor. */
  readonly hasNumericAnchors: boolean;

  readonly lowest: Level;
  readonly highest: Level;

  private readonly byAlias: ReadonlyMap<string, Level>;
  private readonly byNumeric: ReadonlyMap<number, Level>;
  private readonly maxAliasTokens: number;

  /** @internal Use `defineScale`, which is the only thing that validates the spec. */
  constructor(
    id: string,
    levels: readonly [Level, Level, ...Level[]],
    passRank: number,
    byAlias: ReadonlyMap<string, Level>,
    byNumeric: ReadonlyMap<number, Level>,
    maxAliasTokens: number,
  ) {
    this.id = id;
    this.levels = levels;
    this.passRank = passRank;
    this.byAlias = byAlias;
    this.byNumeric = byNumeric;
    this.maxAliasTokens = maxAliasTokens;
    this.hasNumericAnchors = byNumeric.size === levels.length;
    this.lowest = levels[0];
    this.highest = levels[levels.length - 1] ?? levels[1];
  }

  byLabel(label: string): Level | undefined {
    return this.byAlias.get(aliasKey(label));
  }

  byAnchor(value: number): Level | undefined {
    return this.byNumeric.get(value);
  }

  /**
   * Greedy longest match, left to right, over a token stream.
   *
   * Scanning shortest first is the obvious implementation and it is wrong: with
   * the levels "good" and "very good" declared, the text "very good" matches both
   * and the decoder reports two distinct levels, so a perfectly clear judgement
   * is rejected as ambiguous. Taking the longest match at each position and then
   * consuming those tokens makes the multi word label win, which is the only
   * reading a human would give it.
   */
  scan(tokens: readonly string[]): Level[] {
    const hits: Level[] = [];
    let i = 0;
    while (i < tokens.length) {
      let consumed = 0;
      for (let n = Math.min(this.maxAliasTokens, tokens.length - i); n >= 1; n--) {
        const found = this.byAlias.get(tokens.slice(i, i + n).join(' '));
        if (found !== undefined) {
          hits.push(found);
          consumed = n;
          break;
        }
      }
      i += consumed > 0 ? consumed : 1;
    }
    return hits;
  }

  /** Compares by rank. Throws across scales, where rank means nothing. */
  compare(a: Level, b: Level): number {
    if (a.scaleId !== b.scaleId) {
      throw new RubricError(
        `Cannot compare a level from scale "${a.scaleId}" with a level from scale "${b.scaleId}". A rank is a position inside one declared ordering, so rank 3 of one scale and rank 3 of another are not the same judgement and comparing them silently invents a shared scale. Convert each level to a pass or fail decision against its own scale first, then combine the decisions.`,
        'scaleMismatch',
      );
    }
    return a.rank - b.rank;
  }

  /** Pass or fail for one level, decided against this scale's own threshold. */
  classify(level: Level): 'pass' | 'fail' {
    if (level.scaleId !== this.id) {
      throw new RubricError(
        `Level "${level.label}" belongs to scale "${level.scaleId}" and cannot be classified against scale "${this.id}". Thresholds are declared per scale, so applying one scale's threshold to another scale's rank produces a decision that has no relationship to what the judge was asked.`,
        'scaleMismatch',
      );
    }
    return level.rank >= this.passRank ? 'pass' : 'fail';
  }
}

export function defineScale(spec: OrdinalScaleSpec): OrdinalScale {
  if (typeof spec.id !== 'string' || spec.id.trim() === '') {
    throw new RubricError(
      'A scale needs a non empty id. The id is stamped onto every level it produces and is what stops a level from one scale being compared against a level from another, so an unnamed scale removes the only guard against that. Pass something like "helpfulness-5".',
      'badScale',
    );
  }
  if (!Array.isArray(spec.levels) || spec.levels.length < 2) {
    throw new RubricError(
      `Scale "${spec.id}" declares ${Array.isArray(spec.levels) ? spec.levels.length : 0} levels and an ordinal scale needs at least 2. With one level every verdict is the same verdict and the threshold cannot separate anything. List the levels worst first, best last.`,
      'badScale',
    );
  }

  const byAlias = new Map<string, Level>();
  const byNumeric = new Map<number, Level>();
  const levels: Level[] = [];
  let maxAliasTokens = 1;
  let anchored = 0;

  for (let rank = 0; rank < spec.levels.length; rank++) {
    const raw = spec.levels[rank];
    if (raw === undefined || typeof raw.label !== 'string' || raw.label.trim() === '') {
      throw new RubricError(
        `Level at position ${rank} of scale "${spec.id}" has no usable label. Every level needs a label, because the label is what appears in the decoded verdict and in the explanation of the aggregate decision.`,
        'badScale',
      );
    }
    if (raw.numeric !== undefined) {
      if (!Number.isFinite(raw.numeric)) {
        throw new RubricError(
          `Level "${raw.label}" of scale "${spec.id}" declares the numeric anchor ${String(raw.numeric)}, which is not a finite number. A non finite anchor can never equal anything the judge emits, so that level would become permanently unreachable through the numeric path.`,
          'badScale',
        );
      }
      anchored++;
    }
    const level: Level = { scaleId: spec.id, label: raw.label, rank, numeric: raw.numeric };
    levels.push(level);

    const keys = [raw.label, ...(raw.aliases ?? [])];
    for (const k of keys) {
      if (typeof k !== 'string') {
        throw new RubricError(
          `Level "${raw.label}" of scale "${spec.id}" has a non string alias. Aliases are matched as text against the judge's output, so anything that is not a string cannot match and is more likely a mistake in the scale definition than an intention.`,
          'badScale',
        );
      }
      const key = aliasKey(k);
      if (key === '') {
        throw new RubricError(
          `Level "${raw.label}" of scale "${spec.id}" has the alias ${JSON.stringify(k)}, which contains no letters or digits and therefore matches nothing. Remove it or replace it with the wording the judge actually produces.`,
          'badScale',
        );
      }
      const clash = byAlias.get(key);
      if (clash !== undefined && clash.rank !== rank) {
        throw new RubricError(
          `Scale "${spec.id}" maps ${JSON.stringify(k)} to both "${clash.label}" and "${raw.label}". Matching is case insensitive and ignores punctuation, so "Not Good" and "not-good" are the same key. An alias that points at two levels would resolve to whichever was declared first, which is an arbitrary choice the caller never made. Give each level a distinct wording.`,
          'badScale',
        );
      }
      byAlias.set(key, level);
      maxAliasTokens = Math.max(maxAliasTokens, key.split(' ').length);
    }

    if (raw.numeric !== undefined) {
      const numClash = byNumeric.get(raw.numeric);
      if (numClash !== undefined) {
        throw new RubricError(
          `Scale "${spec.id}" gives the numeric anchor ${raw.numeric} to both "${numClash.label}" and "${raw.label}". A judge emitting that number would be describing two different levels at once, so there is no correct way to decode it.`,
          'badScale',
        );
      }
      byNumeric.set(raw.numeric, level);
    }
  }

  // Partial anchoring is rejected rather than tolerated. If three of five levels
  // carry a number, a judge that answers with a number lands on a real level
  // sometimes and on nothing the rest of the time, and the resulting gaps look
  // like judge failures instead of a hole in the scale definition.
  if (anchored !== 0 && anchored !== levels.length) {
    throw new RubricError(
      `Scale "${spec.id}" declares numeric anchors on ${anchored} of its ${levels.length} levels. Anchor every level or none of them. With a partial set, a numeric answer decodes for some levels and is undecodable for the others, and the gaps are indistinguishable from the judge failing to follow the format.`,
      'badScale',
    );
  }

  if (anchored === levels.length) {
    for (let i = 1; i < levels.length; i++) {
      const prev = levels[i - 1];
      const cur = levels[i];
      if (prev === undefined || cur === undefined) continue;
      const a = prev.numeric;
      const b = cur.numeric;
      if (a === undefined || b === undefined) continue;
      if (b <= a) {
        throw new RubricError(
          `Scale "${spec.id}" lists "${prev.label}" before "${cur.label}", so "${cur.label}" is the better level, but their numeric anchors are ${a} and ${b} and do not increase. The ordering and the numbers then disagree, and a numeric answer would be decoded against one convention while the threshold is applied against the other. Either reverse the level order or fix the anchors.`,
          'badScale',
        );
      }
    }
  }

  if (typeof spec.passAtOrAbove !== 'string') {
    throw new RubricError(
      `Scale "${spec.id}" needs passAtOrAbove set to one of its labels. The threshold is what turns a level into a pass or fail decision, and it is required because a scale without one cannot say anything about a single criterion, let alone be combined with other criteria.`,
      'badScale',
    );
  }
  const threshold = byAlias.get(aliasKey(spec.passAtOrAbove));
  if (threshold === undefined) {
    throw new RubricError(
      `Scale "${spec.id}" sets passAtOrAbove to ${JSON.stringify(spec.passAtOrAbove)}, which is not one of its levels. The declared levels are ${levels.map((l) => JSON.stringify(l.label)).join(', ')}. Use one of those exactly, or add the wording as an alias on the level you meant.`,
      'badScale',
    );
  }
  if (threshold.rank === 0) {
    throw new RubricError(
      `Scale "${spec.id}" sets passAtOrAbove to its lowest level, "${threshold.label}", so every level passes and the criterion can never fail on a score. That is almost always an off by one in the threshold. If you really do want a criterion that only ever reports abstention, say so with a two level scale whose lower level is the failing one.`,
      'badScale',
    );
  }

  const [a, b, ...rest] = levels;
  if (a === undefined || b === undefined) throw new RubricError(`Scale "${spec.id}" lost levels during construction.`, 'badScale');
  return new OrdinalScale(spec.id, [a, b, ...rest], threshold.rank, byAlias, byNumeric, maxAliasTokens);
}
