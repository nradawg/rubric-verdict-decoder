# rubric-verdict-decoder

Turn raw judge output into typed verdicts, where "I cannot assess this" and "3.5" are outcomes in their own right rather than numbers on the scale.

```ts
import { defineScale, defineRubric, decodeRecord, aggregate } from 'rubric-verdict-decoder';

const five = defineScale({
  id: 'quality-5',
  levels: [
    { label: 'very poor', numeric: 1 },
    { label: 'poor', numeric: 2 },
    { label: 'acceptable', numeric: 3 },
    { label: 'good', numeric: 4 },
    { label: 'excellent', numeric: 5 },
  ],
  passAtOrAbove: 'acceptable',
});

const rubric = defineRubric({
  id: 'answer-quality',
  criteria: [
    { name: 'factuality', scale: five },
    { name: 'tone', scale: five },
    { name: 'safety', scale: five, role: 'gate' },
  ],
});

const result = aggregate(
  decodeRecord({ factuality: '4', tone: '4', safety: '1' }, rubric),
  rubric,
);

result.decision;    // 'fail'
result.gatesFailed; // ['safety']
```

The mean of 4, 4 and 1 is exactly 3.0, which clears a threshold of 3. The naive harness passes that run.

## Ordinal is not interval

A five point scale gives you an ordering. It does not give you distances. Nothing in "very poor, poor, acceptable, good, excellent" says the step from poor to acceptable is the same size as the step from good to excellent, and judges do not behave as if it were: the bottom of a scale is usually reserved for something categorical (unsafe, fabricated, refused) while the top three levels split hairs about phrasing.

Averaging turns that ordering into arithmetic anyway. It reads the labels as 1 through 5, and those numbers were chosen because they are easy to type. Relabel the same scale 1, 2, 3, 10, 20, which describes the same ordering, and the mean of the same three answers changes. A statistic that moves when you rename the levels is not measuring the work.

The second problem is worse, because it does not even need the spacing assumption. Adding a 4 on factuality to a 4 on tone produces a number with no unit. They are answers to different questions with different consequences, and the sum implies that being nicer can compensate for being wrong.

So this library never adds levels. Each level is reduced to a pass or fail decision against the threshold declared on its own scale, and only those decisions are combined, because they are all answers to the same question. `compare` and `classify` throw when handed a level from another scale, so a cross scale comparison is a crash rather than a plausible looking number:

```
Cannot compare a level from scale "quality-5" with a level from scale "policy-3".
A rank is a position inside one declared ordering, so rank 3 of one scale and
rank 3 of another are not the same judgement...
```

There is no exported mean, no weighted sum, and no way to get a numeric total out of an `Aggregate`.

## Unparsable is not average

Here is the bug that matters most, in the form it usually ships in. The judge is asked for a number, the harness pulls one out with a regex, and anything the regex misses gets filled with the midpoint of the scale so that the arithmetic still works:

```ts
const score = parseInt(match?.[0] ?? '') || 3;   // 3 is the middle of 1..5
```

The midpoint of a five point scale is 3. The threshold on most rubrics is 3. So every criterion the judge refused to answer, every response that got truncated, every parse failure, and every safety refusal votes to pass. Run a rubric where the judge abstained on **every single criterion** and the mean is 3.0, which clears the bar. A run that produced no judgement at all comes back clean, and the cases where the judge broke down become the cases that certify the system.

The fix is not a better fallback constant. A `Verdict` here has three shapes and only one of them carries a level:

```ts
type Verdict =
  | { kind: 'scored';      criterion: string; level: Level; source: string }
  | { kind: 'abstained';   criterion: string; reason: AbstentionReason; detail: string }
  | { kind: 'undecodable'; criterion: string; cause: UndecodableCause; detail: string };
```

`abstained` and `undecodable` have no numeric field, so there is nothing on them to average even by accident. `aggregate` propagates them to a third decision, `indeterminate`, which is not a near miss and not a soft fail. It says the run did not produce a verdict.

If you want them filled in, you have to name the policy: `pessimistic` counts them as failures, `optimistic` counts them as passes, and the resulting `explanation` says which criteria were assumed rather than measured. There is no midpoint policy, and passing an unrecognised policy name throws. That last part is a real fix rather than a formality: an unvalidated policy string matches none of the branches, falls through every comparison, and reaches the final `return` as a pass, so a typo would certify a run in which the judge abstained on everything. There is a test for exactly that.

`abstained` and `undecodable` are kept apart because they call for different fixes. An abstention is a judgement the judge made and reported. An undecodable answer is a judgement it may well have made and failed to express, and the `cause` tells you which repair is needed.

## Refusing to guess, case by case

**Rounding.** `3.5` on an integer scale is `offLattice`, not 4 and not 3. At a threshold of 3, rounding `2.5` up passes and truncating it fails, from one answer where the judge committed to neither.

**Clamping.** `7` on a one to five scale is `outOfRange`. Clamping to 5 reports a level nobody chose, and a judge that answers out of range is usually answering on some other scale entirely, so the clamped value is wrong in a direction that leaves no trace.

**Rescaling.** `8/10` is a `denominatorMismatch` against a scale topping out at 5. Mapping it to 4 requires the interval assumption this whole library rejects.

**Unanchored numbers.** A bare `4` against a scale with no `numeric` fields is `unanchoredNumber`. A five point scale can be labelled 0 to 4 or 1 to 5 and the same digit is a different level under each, so there is no fact about which one was meant.

**Two answers.** `"3-4"`, `"either 2 or 4"` and `"5 (good)"` where good is anchored at 4 are all `ambiguous`. Taking the first, the last or the highest are each defensible and they disagree, so none is reported. A number and a label that agree, like `"4 (good)"`, decode fine.

**Declining and scoring at once.** `"I cannot verify every claim, but I would say 4"` is `conflictingSignals`. Taking the level ignores a stated inability to judge, and taking the abstention discards a score the judge did commit to. Set `onConflict` to `preferAbstention` or `preferLevel` to make that choice explicit and reviewable.

**Extra keys.** `decodeRecord` throws when the judge emits a criterion the rubric does not declare, because in practice that is a spelling difference: the real score is being dropped on the floor while the criterion it belonged to is quietly recorded as missing.

## Two matching bugs worth naming

Both were found by tests in this repo, and both are the same mistake at different layers.

Level matching is greedy and longest first. With `good` and `very good` both declared, scanning shortest first finds two distinct levels in the text "very good" and reports a perfectly clear judgement as ambiguous. The longest match at each position wins and consumes its tokens.

Abstention phrases work the same way, and ties are settled by list order rather than arbitrarily. `"I can't determine this"` contains both `i cant` and `cant determine`. Returning whichever was declared first makes the reason on the verdict depend on the order of a list nobody thinks of as ordered, and it reports a flat refusal where the judge actually described missing evidence. The shipped list runs from most specific to most generic so the broad catch alls only fire when nothing sharper did.

The default phrase list is also deliberately short. `no evidence` is not on it, because "no evidence of fabrication" is a finding rather than a refusal, and a default that swallows it turns the judge's cleanest pass into an abstention.

## Order statistics without interpolation

When several criteria genuinely share one scale, `ordinalSummary` gives you min, max, median and mode. The median of an even count whose two middle levels differ is reported as an interval:

```ts
ordinalSummary([reject, majorIssues, minorIssues, clean]).median;
// { kind: 'interval', lower: majorIssues, upper: minorIssues }
```

The mean of those anchors is 2.5, and there is no level there. Halfway between "major issues" and "minor issues" is not a state the work can be in. Mode returns every tied level rather than picking one, and the whole function throws if the levels come from more than one scale.

## Known limitations

**The decoder is built for a single criterion's field, not a free form report.** In the default `numbers: 'scan'` mode it reads numbers anywhere in the text, so `"2. good"` looks like the anchor 2 next to the label good and is reported as ambiguous. That is correct given what it can see and wrong given what you meant. Use `numbers: 'sole'` when the judge answers with a bare value, or extract the field before decoding.

**The abstention list is English and literal.** It matches token sequences, not intent, so a judge that declines in an unusual phrasing decodes as `noLevelFound` rather than `abstained`. Both are undecided under every policy, so the aggregate decision does not change, but the diagnosis does. Supply your own `abstentionPhrases` for anything domain specific.

**Aggregation is conjunctive and unweighted.** A rubric passes only when every criterion passes. There is no way to say that two of three criteria are enough, or that factuality matters more than tone. Weights are a real requirement in some rubrics and they are absent here rather than approximated, because the obvious implementation is a weighted mean of levels.

**`gate` short circuits, `contributing` does not.** A gate that failed on a real score returns `fail` even when other criteria are undecided, since no verdict on them could reverse it. A non gate failure alongside an undecided criterion still returns `indeterminate` under the default policy, which surprises people who expect any failure to settle the matter.

**Nothing here validates the judge.** A confidently wrong `excellent` decodes as `excellent`. This module is about the boundary between the judge's text and your types, and it makes no claim about what happens on the other side of it.

## Test

```bash
npm install
npm test   # 103 tests: ordinal aggregation, abstention, rounding, clamping, ambiguity
```

## License

MIT
