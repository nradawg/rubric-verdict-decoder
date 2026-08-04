import { OrdinalScale, RubricError, type Level } from './scale.js';
import { decode, type DecodeOptions, type Verdict } from './decode.js';

/**
 * Aggregation.
 *
 * There is no mean anywhere in this file and there is no exported way to get one.
 * Two things make it wrong rather than merely imprecise. A 4 on factuality and a
 * 4 on tone are not the same quantity, so adding them produces a number with no
 * unit. And within one criterion the ranks are positions, not distances, so the
 * step from rank 1 to rank 2 is not required to equal the step from rank 3 to
 * rank 4 and the sum depends on a spacing nobody declared.
 *
 * What is combinable is the pass or fail decision each criterion makes against
 * its own threshold. Those are commensurable because they are all answers to the
 * same question. So every level is reduced to a decision inside its own scale,
 * and only then are the decisions combined.
 */

export type CriterionRole = 'gate' | 'contributing';

export interface CriterionSpec {
  name: string;
  scale: OrdinalScale;
  /** A gate that fails on a real score fails the whole rubric, whatever else is unknown. */
  role?: CriterionRole;
  decode?: DecodeOptions;
}

export interface Criterion {
  readonly name: string;
  readonly scale: OrdinalScale;
  readonly role: CriterionRole;
  readonly decode: DecodeOptions;
}

export interface Rubric {
  readonly id: string;
  readonly criteria: readonly Criterion[];
}

export interface RubricSpec {
  id: string;
  criteria: readonly CriterionSpec[];
}

export function defineRubric(spec: RubricSpec): Rubric {
  if (typeof spec.id !== 'string' || spec.id.trim() === '') {
    throw new RubricError('A rubric needs a non empty id, so that a stored aggregate can be traced back to the rubric version that produced it.', 'badRubric');
  }
  if (!Array.isArray(spec.criteria) || spec.criteria.length === 0) {
    throw new RubricError(`Rubric "${spec.id}" declares no criteria. An empty rubric would return a passing decision for every input, because there is nothing left that could fail.`, 'badRubric');
  }
  const seen = new Set<string>();
  const criteria: Criterion[] = [];
  for (const c of spec.criteria) {
    if (c === undefined || typeof c.name !== 'string' || c.name.trim() === '') {
      throw new RubricError(`Rubric "${spec.id}" has a criterion with no name. Names are the keys used to line judge output up with the rubric, so an unnamed criterion can never receive a verdict.`, 'badRubric');
    }
    if (!(c.scale instanceof OrdinalScale)) {
      throw new RubricError(`Criterion "${c.name}" of rubric "${spec.id}" has no scale built by defineScale. Every criterion carries its own scale and its own threshold, because that is what makes the per criterion decisions comparable when nothing else about the criteria is.`, 'badRubric');
    }
    if (seen.has(c.name)) {
      throw new RubricError(`Rubric "${spec.id}" declares the criterion "${c.name}" twice. Judge output is keyed by name, so the second declaration would silently take the first one's verdict and one of the two criteria would never be evaluated.`, 'badRubric');
    }
    seen.add(c.name);
    criteria.push({ name: c.name, scale: c.scale, role: c.role ?? 'contributing', decode: c.decode ?? {} });
  }
  return { id: spec.id, criteria };
}

export interface DecodeRecordOptions {
  /** Default `throw`. An unexpected key usually means a misspelled criterion whose score is being dropped. */
  readonly onUnknownCriterion?: 'throw' | 'ignore';
  /** Applied to every criterion that does not carry its own decode options. */
  readonly decode?: DecodeOptions;
}

export function decodeRecord(raw: unknown, rubric: Rubric, options: DecodeRecordOptions = {}): Verdict[] {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new RubricError(
      `decodeRecord needs a plain object keyed by criterion name and received ${raw === null ? 'null' : Array.isArray(raw) ? 'an array' : typeof raw}. An array would have to be matched to criteria by position, and position is exactly the assumption that breaks the first time the judge reorders its output.`,
      'badInput',
    );
  }
  const record = raw as Record<string, unknown>;
  const known = new Set(rubric.criteria.map((c) => c.name));
  if ((options.onUnknownCriterion ?? 'throw') === 'throw') {
    const extra = Object.keys(record).filter((k) => !known.has(k));
    if (extra.length > 0) {
      throw new RubricError(
        `The judge output for rubric "${rubric.id}" contains ${extra.length} key(s) the rubric does not declare: ${extra.map((k) => JSON.stringify(k)).join(', ')}. The rubric declares ${[...known].map((k) => JSON.stringify(k)).join(', ')}. This is usually a spelling difference, in which case the real score is being thrown away and the criterion it belonged to is silently scored as missing. Fix the key, add the criterion, or pass onUnknownCriterion: "ignore" if the extra fields are commentary.`,
        'unknownCriterion',
      );
    }
  }
  return rubric.criteria.map((c) =>
    decode(Object.prototype.hasOwnProperty.call(record, c.name) ? record[c.name] : undefined, c.name, c.scale, {
      ...options.decode,
      ...c.decode,
    }),
  );
}

export type Status = 'pass' | 'fail' | 'undecided';

export interface Outcome {
  readonly criterion: string;
  readonly role: CriterionRole;
  readonly status: Status;
  /** Present only when the judge actually placed this criterion on its scale. */
  readonly level: Level | undefined;
  /** How an undecided criterion was counted under the chosen policy. */
  readonly assumed: 'pass' | 'fail' | undefined;
  readonly verdict: Verdict;
}

/**
 * What to do with a criterion the judge did not decide.
 *
 * There is no midpoint option. Substituting the middle of the scale is the single
 * most common way an eval harness reports a passing aggregate for a run in which
 * the judge broke down, because the midpoint sits at or above the threshold on
 * most rubrics and every abstention then votes to pass.
 */
export type MissingPolicy = 'indeterminate' | 'pessimistic' | 'optimistic';

export interface AggregateOptions {
  readonly missing?: MissingPolicy;
  /** Minimum number of criteria that must be decided by the judge itself. */
  readonly minDecided?: number;
}

export interface Aggregate {
  readonly rubricId: string;
  readonly decision: 'pass' | 'fail' | 'indeterminate';
  readonly outcomes: readonly Outcome[];
  readonly decided: number;
  readonly undecided: number;
  readonly failing: readonly string[];
  readonly undecidedCriteria: readonly string[];
  readonly gatesFailed: readonly string[];
  readonly policy: MissingPolicy;
  readonly explanation: string;
}

export function aggregate(verdicts: readonly Verdict[], rubric: Rubric, options: AggregateOptions = {}): Aggregate {
  const policy = options.missing ?? 'indeterminate';
  // Validated rather than left to fall through a chain of comparisons. An
  // unrecognised policy would match none of them, fill nothing in, and reach the
  // final return as a pass, so a typo in the option name would certify a run in
  // which the judge abstained on everything.
  if (policy !== 'indeterminate' && policy !== 'pessimistic' && policy !== 'optimistic') {
    throw new RubricError(
      `The missing policy is ${JSON.stringify(policy)}, which is not one of "indeterminate", "pessimistic" or "optimistic". In particular there is no midpoint policy: on most rubrics the middle of the scale sits at or above the threshold, so filling abstentions with it makes every criterion the judge could not answer vote to pass, and a run that broke down completely comes back as a clean result.`,
      'badOptions',
    );
  }
  const minDecided = options.minDecided ?? 0;
  if (!Number.isInteger(minDecided) || minDecided < 0) {
    throw new RubricError(`minDecided is ${String(options.minDecided)} and must be a non negative integer. It counts criteria the judge decided on its own, so a fractional or negative value has no reading.`, 'badOptions');
  }
  if (minDecided > rubric.criteria.length) {
    throw new RubricError(`minDecided is ${minDecided} but rubric "${rubric.id}" only has ${rubric.criteria.length} criteria, so the requirement can never be met and every run would come back indeterminate. Lower it or add criteria.`, 'badOptions');
  }

  const byName = new Map<string, Verdict>();
  for (const v of verdicts) {
    if (byName.has(v.criterion)) {
      throw new RubricError(`Two verdicts were supplied for the criterion "${v.criterion}". Keeping either one would discard a judgement that was actually made, and there is no rule here for reconciling them. If you are combining several judge runs, reconcile them first and pass one verdict per criterion.`, 'incompleteVerdicts');
    }
    byName.set(v.criterion, v);
  }
  const unexpected = [...byName.keys()].filter((n) => !rubric.criteria.some((c) => c.name === n));
  if (unexpected.length > 0) {
    throw new RubricError(`Verdicts were supplied for ${unexpected.map((n) => JSON.stringify(n)).join(', ')}, which rubric "${rubric.id}" does not declare. Aggregating them would mean weighing criteria that are not part of the rubric being reported.`, 'unknownCriterion');
  }

  const outcomes: Outcome[] = [];
  for (const c of rubric.criteria) {
    const v = byName.get(c.name);
    if (v === undefined) {
      throw new RubricError(
        `No verdict was supplied for the criterion "${c.name}" of rubric "${rubric.id}". Every criterion needs a verdict, including the ones the judge failed to answer, because an absent criterion and an abstaining criterion get counted differently and this function cannot tell which one you meant. Use decodeRecord, which produces an undecodable verdict for missing fields.`,
        'incompleteVerdicts',
      );
    }
    if (v.kind === 'scored') {
      const status = c.scale.classify(v.level);
      outcomes.push({ criterion: c.name, role: c.role, status, level: v.level, assumed: undefined, verdict: v });
    } else {
      const assumed = policy === 'pessimistic' ? 'fail' : policy === 'optimistic' ? 'pass' : undefined;
      outcomes.push({ criterion: c.name, role: c.role, status: 'undecided', level: undefined, assumed, verdict: v });
    }
  }

  const decided = outcomes.filter((o) => o.status !== 'undecided').length;
  const undecidedCriteria = outcomes.filter((o) => o.status === 'undecided').map((o) => o.criterion);
  const failing = outcomes.filter((o) => o.status === 'fail').map((o) => o.criterion);
  const gatesFailed = outcomes.filter((o) => o.status === 'fail' && o.role === 'gate').map((o) => o.criterion);

  const base = {
    rubricId: rubric.id,
    outcomes,
    decided,
    undecided: undecidedCriteria.length,
    failing,
    undecidedCriteria,
    gatesFailed,
    policy,
  };

  // A gate that failed on a real score settles the result before anything else is
  // considered. This is not a shortcut: no verdict on any other criterion, and no
  // policy for the unknown ones, can turn a failed gate into a pass, so reporting
  // indeterminate here would hide a certain answer behind missing data.
  if (gatesFailed.length > 0) {
    return {
      ...base,
      decision: 'fail',
      explanation: `Rubric "${rubric.id}" fails because the gate criterion ${gatesFailed.map((n) => JSON.stringify(n)).join(' and ')} scored below its threshold. ${undecidedCriteria.length > 0 ? `${undecidedCriteria.length} other criteria were not decided, but a failed gate cannot be reversed by them, so the result is reported as a failure rather than as indeterminate.` : 'Every criterion was decided.'}`,
    };
  }

  if (policy === 'indeterminate' && undecidedCriteria.length > 0) {
    return {
      ...base,
      decision: 'indeterminate',
      explanation: `Rubric "${rubric.id}" is indeterminate because ${undecidedCriteria.length} of ${outcomes.length} criteria were never placed on their scale: ${undecidedCriteria.map((n) => JSON.stringify(n)).join(', ')}. ${failing.length > 0 ? `The criteria ${failing.map((n) => JSON.stringify(n)).join(', ')} did fail, but none of them is a gate, so the overall answer still depends on the missing ones. ` : ''}Treat this as a run that produced no verdict rather than as a near miss, and either rerun the judge or choose an explicit policy with the missing option.`,
    };
  }

  if (decided < minDecided) {
    return {
      ...base,
      decision: 'indeterminate',
      explanation: `Rubric "${rubric.id}" is indeterminate because only ${decided} of ${outcomes.length} criteria were decided by the judge and minDecided is ${minDecided}. The missing policy "${policy}" would have filled the rest in, but the coverage floor applies first, so a run that mostly failed to produce judgements is not reported as a verdict.`,
    };
  }

  const effectiveFailures = outcomes
    .filter((o) => o.status === 'fail' || (o.status === 'undecided' && o.assumed === 'fail'))
    .map((o) => o.criterion);

  if (effectiveFailures.length > 0) {
    const assumedOnes = outcomes.filter((o) => o.status === 'undecided' && o.assumed === 'fail').map((o) => o.criterion);
    return {
      ...base,
      decision: 'fail',
      explanation: `Rubric "${rubric.id}" fails on ${effectiveFailures.map((n) => JSON.stringify(n)).join(', ')}. ${assumedOnes.length > 0 ? `Of those, ${assumedOnes.map((n) => JSON.stringify(n)).join(', ')} were never decided by the judge and were counted as failures because the missing policy is "pessimistic".` : 'Every criterion listed was scored below its own threshold.'} A rubric passes only when every criterion passes, so one failure is enough.`,
    };
  }

  return {
    ...base,
    decision: 'pass',
    explanation: `Rubric "${rubric.id}" passes: all ${outcomes.length} criteria are at or above their own thresholds. ${undecidedCriteria.length > 0 ? `${undecidedCriteria.length} of them were not decided by the judge and were counted as passes because the missing policy is "optimistic", so this result rests on ${undecidedCriteria.map((n) => JSON.stringify(n)).join(', ')} being assumed rather than measured.` : 'Every criterion was decided by the judge.'}`,
  };
}

export type Median =
  | { readonly kind: 'exact'; readonly level: Level }
  /** An even count whose two middle levels differ. There is no level between them. */
  | { readonly kind: 'interval'; readonly lower: Level; readonly upper: Level };

export interface OrdinalSummary {
  readonly min: Level;
  readonly max: Level;
  readonly median: Median;
  /** Every level tied for the highest count, ordered worst to best. */
  readonly mode: readonly Level[];
  readonly count: number;
}

/**
 * Order statistics for levels drawn from one scale.
 *
 * The median of an even number of levels is reported as an interval when the two
 * middle levels differ, rather than as the thing halfway between them. On an
 * ordinal scale halfway between "major issues" and "minor issues" is not a state
 * the work can be in, and the number it would produce depends on anchors that
 * were chosen for readability rather than measured.
 */
function at(levels: readonly Level[], i: number): Level {
  const l = levels[i];
  if (l === undefined) throw new RubricError(`ordinalSummary was given a sparse array with a hole at index ${i}. Every entry has to be a real level, since a hole would otherwise be counted in the length and shift the median.`, 'badInput');
  return l;
}

export function ordinalSummary(levels: readonly Level[]): OrdinalSummary {
  if (levels.length === 0) {
    throw new RubricError('ordinalSummary needs at least one level. An empty set has no minimum, no maximum and no median, and returning a placeholder for any of them would put a level into a report that no judge produced.', 'badInput');
  }
  const first = at(levels, 0);
  for (const l of levels) {
    if (l.scaleId !== first.scaleId) {
      throw new RubricError(
        `ordinalSummary was given levels from scale "${first.scaleId}" and scale "${l.scaleId}". Ranks only order within one scale, so a minimum across two scales would be decided by which scale happens to have more levels rather than by the judgements. Summarise each scale separately, or reduce both to pass and fail decisions first.`,
        'scaleMismatch',
      );
    }
  }

  const sorted = [...levels].sort((a, b) => a.rank - b.rank);
  const lo = at(sorted, 0);
  const hi = at(sorted, sorted.length - 1);

  let median: Median;
  if (sorted.length % 2 === 1) {
    median = { kind: 'exact', level: at(sorted, (sorted.length - 1) / 2) };
  } else {
    const a = at(sorted, sorted.length / 2 - 1);
    const b = at(sorted, sorted.length / 2);
    median = a.rank === b.rank ? { kind: 'exact', level: a } : { kind: 'interval', lower: a, upper: b };
  }

  const counts = new Map<number, { level: Level; n: number }>();
  for (const l of sorted) {
    const entry = counts.get(l.rank);
    if (entry === undefined) counts.set(l.rank, { level: l, n: 1 });
    else entry.n += 1;
  }
  let best = 0;
  for (const e of counts.values()) best = Math.max(best, e.n);
  const mode = [...counts.values()].filter((e) => e.n === best).map((e) => e.level).sort((a, b) => a.rank - b.rank);

  return { min: lo, max: hi, median, mode, count: sorted.length };
}
