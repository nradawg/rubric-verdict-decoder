export {
  defineScale,
  OrdinalScale,
  RubricError,
  type Level,
  type LevelSpec,
  type OrdinalScaleSpec,
  type RubricErrorCode,
} from './scale.js';

export {
  decode,
  DEFAULT_ABSTENTION_PHRASES,
  type AbstentionPhrase,
  type AbstentionReason,
  type DecodeOptions,
  type UndecodableCause,
  type Verdict,
} from './decode.js';

export {
  aggregate,
  decodeRecord,
  defineRubric,
  ordinalSummary,
  type Aggregate,
  type AggregateOptions,
  type Criterion,
  type CriterionRole,
  type CriterionSpec,
  type DecodeRecordOptions,
  type Median,
  type MissingPolicy,
  type OrdinalSummary,
  type Outcome,
  type Rubric,
  type RubricSpec,
  type Status,
} from './rubric.js';
