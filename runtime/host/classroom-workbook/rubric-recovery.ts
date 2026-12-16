import * as k from '@mangekyo/kernel/host-api';
import type { WorkbookAssessmentRequest } from '@mangekyo/module-activity/views/workbook-values';
import { quotaRejectionReason, TeachingError } from '@mangekyo/executor-llm-transport';
import { RequestError, studioLearner } from '../core/index.ts';
import { manifestValid } from './shared.ts';

export const uncertainGrade = () => new RequestError(
  409, '批改结果尚未确认，原作答已保留。请稍后刷新查看，不会重复发送。', 'grading_unknown',
);

// The transport writes a JSON string. Never infer a refusal from completion text or an exception.
function refusal(raw: unknown) {
  if (typeof raw !== 'string') return;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return; }
  if (!k.isRecord(value) || Object.keys(value).some(key => key !== 'rejectedHttpStatus' && key !== 'rejectedReason')) return;
  const { rejectedHttpStatus: status, rejectedReason: reason } = value;
  if (reason !== undefined && typeof reason !== 'string') return;
  if (status === 400) return 'tool-fallback';
  if (status === 402) return 'quota';
  if (status === 429) return reason && reason === quotaRejectionReason(status) ? 'quota' : 'rate';
  if (typeof status === 'number' && status >= 500) return 'unknown';
  return undefined;
}

export function checkRubricReceipt(raw: string, index: number, toolFallback: boolean) {
  const kind = refusal(raw);
  if (kind === 'unknown') throw uncertainGrade();
  if (kind === 'quota' || kind === 'rate') {
    if (index !== 0 && !(index === 1 && toolFallback)) throw uncertainGrade();
    throw kind === 'quota'
      ? new RequestError(429, '批改模型额度不足，原作答已保留。请补足额度或切换模型，确认后再试。', 'grading_quota')
      : new RequestError(429, '批改模型暂时限流，原作答已保留。请稍后重试这道题。', 'grading_rate_limit');
  }
  return index === 0 && kind === 'tool-fallback';
}

export function rubricFailure(error: unknown, critique: boolean, durable: boolean) {
  const cause = error instanceof Error ? error.cause : undefined;
  if (cause instanceof RequestError) throw cause;
  if (cause instanceof k.EffectIdentityMismatch) throw uncertainGrade();
  if (error instanceof RequestError) throw error;
  if (critique) throw new RequestError(502, '批注未完成，原作答和此前批注已保留。');
  if (!durable && error instanceof TeachingError) {
    return { verdict: 'pending' as const, feedback: error.message, evidence: [], trace: [] };
  }
  throw new RequestError(502, '批改未完成，原作答已保留。');
}

type Steps = Map<string, Awaited<ReturnType<typeof k.listSessionEffectSteps>>[number]>;

function rejectedRound(steps: Steps) {
  const first = steps.get('0');
  if (!first) throw uncertainGrade();
  const fallback = refusal(first.result) === 'tool-fallback';
  const last = fallback ? steps.get('1') : first;
  if (!last) return;
  const kind = refusal(last.result);
  if (steps.size === (fallback ? 2 : 1) && (kind === 'quota' || kind === 'rate')) return last.endedTick;
  if ([...steps.values()].some(step => {
    const status = refusal(step.result);
    return status && status !== 'tool-fallback';
  })) throw uncertainGrade();
  return undefined;
}

export async function rubricGeneration(
  db: k.Db, attemptId: string, request: WorkbookAssessmentRequest, manifest: k.Manifest,
  { priorId, durable, confirmed }: { priorId: string | undefined; durable: boolean; confirmed: boolean },
) {
  const prefix = `rubric:${request.questionId}:`;
  const root = priorId ?? k.stableId(
    'rubric-input', JSON.stringify(manifest.inputs), request.providerBaseUrl, request.publicSearchQuery ?? '',
  );
  // Persist the choice even for the first click. A replay of a failed retry must not advance again.
  const chosen = await k.recordLocalRead(db, {
    learner: studioLearner, ownerKind: 'session', ownerId: attemptId, label: 'workbook-rubric-request',
    stepKey: k.stableId(request.questionId, request.requestId), input: { questionId: request.questionId },
  }, async tx => {
    const rows = await k.listSessionEffectSteps(tx, attemptId, 'workbook-rubric', prefix);
    const rounds = new Map<string, Steps>();
    for (const row of rows) {
      // Bind even a losing click, so replay after the winner settles cannot turn it into a retry.
      if (row.result == null || !row.endedTick) return 'unresolved';
      const [generation, index] = row.stepKey.slice(prefix.length).split(':');
      if (!generation || !index) throw uncertainGrade();
      const steps = rounds.get(generation) ?? new Map();
      steps.set(index, row);
      rounds.set(generation, steps);
    }
    let generation = root;
    for (let n = 1; rounds.has(generation); n++) {
      const ended = rejectedRound(rounds.get(generation)!);
      // A concurrent click that started before settlement belongs to the same attempt.
      if (!ended || BigInt(ended) > BigInt(manifest.gatherTick)) return generation;
      if (durable) throw new RequestError(429, '模型已拒绝本次批改，请在原作答上确认后重试。');
      if (!confirmed) throw new RequestError(409, '请重新确认接收作答的模型。');
      rounds.delete(generation);
      generation = root + '~' + n;
    }
    // Changing the destination or search input cannot bypass an unresolved call.
    if (!priorId) for (const steps of rounds.values()) {
      if (durable || !confirmed || !rejectedRound(steps)) throw uncertainGrade();
    }
    return generation;
  }, async tx => {
    if (!await manifestValid(tx, manifest)) throw new RequestError(409, '批改依据已经变化。');
  });
  if (chosen === 'unresolved') throw uncertainGrade();
  if (chosen !== root && !chosen.startsWith(root + '~')) throw new RequestError(409, '批改依据已经变化，请刷新后再试。');
  return chosen;
}
