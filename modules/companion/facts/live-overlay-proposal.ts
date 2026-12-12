import { defineFact, factId, isJson } from '@mangekyo/kernel';
import { isNonEmptyStr, requireObj } from '../views/faculty-parse.ts';

function parse(value: unknown) {
  const row = requireObj(value, '再解读提议格式无效。');
  const { attemptId, targetSlot, content, rationale, confidence, undo_token, runKey, createdAt } = row;
  if (!isNonEmptyStr(attemptId) || !isNonEmptyStr(targetSlot) || !isNonEmptyStr(content) || !isNonEmptyStr(rationale) ||
      !['derived_error_analysis', 'metacognitive_link', 'reinterpretation_note'].includes(targetSlot) ||
      !isNonEmptyStr(undo_token) || !isNonEmptyStr(runKey) || !isNonEmptyStr(createdAt) || !Number.isFinite(Date.parse(createdAt)) ||
      row.targetLayer !== 'live_overlay' || row.provenance !== 'system_inference' || row.mutatesFrozenAttempt !== false ||
      row.preservesSticky !== true || content.length > 4000 || rationale.length > 600 ||
      (confidence !== undefined && (typeof confidence !== 'number' || confidence < 0 || confidence > 1 || !isJson(confidence))))
    throw new Error('再解读只能提议补充未锁定的分析。');
  return {
    attemptId: factId(attemptId), targetSlot, content, rationale, undo_token, runKey, createdAt,
    targetLayer: 'live_overlay', provenance: 'system_inference', mutatesFrozenAttempt: false, preservesSticky: true,
    ...(confidence === undefined ? {} : { confidence }),
  };
}

export default defineFact({ type: 'companion.liveOverlayProposal', schema: { parse } });
