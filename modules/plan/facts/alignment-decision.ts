import { defineFact } from '@mangekyo/kernel';
import { alignmentDecisionType } from '../views/strategic-alignment.ts';
import { boundedText, instant, object, oneOf, strategicValue, text } from './common/fields.ts';

const parseAppliedTarget = (raw: unknown) => {
  const row = object(raw);
  return {
    factId: text(row.factId),
    factType: text(row.factType),
    change: boundedText(row.change, 400, '变更说明无效。'),
  };
};

const parse = strategicValue(row => {
  const base = {
    briefId: text(row.briefId),
    decision: text(row.decision),
    decidedAt: instant(row.decidedAt),
  };
  const kind = row.kind === undefined
    ? undefined
    : oneOf(row.kind, ['strategic_inflection', 'long_horizon_drift']);
  const optionId = row.optionId === undefined ? undefined : text(row.optionId);
  if (row.confirmedByLearner !== undefined && typeof row.confirmedByLearner !== 'boolean') {
    throw new Error('确认标记无效。');
  }
  const driftSummary = row.driftSummary === undefined
    ? undefined
    : boundedText(row.driftSummary, 1000, '偏航摘要无效。');
  const consequencePreview = row.consequencePreview === undefined
    ? undefined
    : boundedText(row.consequencePreview, 1000, '后果对比无效。');
  const tombstoneKey = row.tombstoneKey === undefined
    ? undefined
    : boundedText(row.tombstoneKey, 200, '墓碑标识无效。');
  const tombstoneTargetId = row.tombstoneTargetId === undefined
    ? undefined
    : boundedText(row.tombstoneTargetId, 200, '墓碑目标无效。');
  const tombstoneIntentKey = row.tombstoneIntentKey === undefined
    ? undefined
    : boundedText(row.tombstoneIntentKey, 200, '墓碑意图无效。');
  let appliedTargets: ReturnType<typeof parseAppliedTarget>[] | undefined;
  if (row.appliedTargets !== undefined) {
    if (!Array.isArray(row.appliedTargets) || row.appliedTargets.length > 8) {
      throw new Error('变更目标列表无效。');
    }
    appliedTargets = row.appliedTargets.map(parseAppliedTarget);
  }
  return {
    ...base,
    ...(kind ? { kind } : {}),
    ...(optionId ? { optionId } : {}),
    ...(row.confirmedByLearner !== undefined ? { confirmedByLearner: row.confirmedByLearner } : {}),
    ...(driftSummary ? { driftSummary } : {}),
    ...(consequencePreview ? { consequencePreview } : {}),
    ...(tombstoneKey ? { tombstoneKey } : {}),
    ...(tombstoneTargetId ? { tombstoneTargetId } : {}),
    ...(tombstoneIntentKey ? { tombstoneIntentKey } : {}),
    ...(appliedTargets ? { appliedTargets } : {}),
  };
});

export default defineFact({ type: alignmentDecisionType, schema: { parse } });
