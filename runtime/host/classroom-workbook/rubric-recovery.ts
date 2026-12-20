import * as k from '@mangekyo/kernel/host-api';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  workbookRubricAssessment, workbookRubricAssessmentType, workbookRubricAssessmentVersion,
  type WorkbookAssessmentRequest, type WorkbookPaper, type WorkbookRubricAssessmentView, type WorkbookRubricQuestion,
} from '@mangekyo/module-activity/views/workbook-values';
import { rubricAssessmentIdentity } from '@mangekyo/module-activity/views/workbook-assessment-values';
import { isPurposeWidenedContinuation } from '@mangekyo/module-content/views/asset-contract';
import { quotaRejectionReason, TeachingError } from '@mangekyo/executor-llm-transport';
import { type loadSettings, providerAccount, RequestError, studioLearner } from '../core/index.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { verifyPaperSources } from '../knowledge/source-read.ts';
import { manifestValid } from './shared.ts';

const unresolvedMessages = {
  in_flight: '上一轮批改尚未确认结束，原作答已保留。请稍后刷新查看或核对原记录，不会重复发送。',
  outcome_unknown: '上一轮批改缺少可核验的结束回执，原作答已保留。请核对原记录状态，不会重复发送。',
  recipient_changed: '上一轮批改已发往其他模型账号或地址，原作答已保留。请核对当前模型设置，不会重复发送。',
  basis_blocked: '批改依据或授权已撤回或无法核实连续性，原作答已保留，不会重复发送。',
} as const;
type UnresolvedReason = keyof typeof unresolvedMessages;

export const uncertainGrade = (reason?: UnresolvedReason) => new RequestError(
  409,
  reason ? unresolvedMessages[reason] : '批改结果尚未确认，原作答已保留。请稍后刷新查看，不会重复发送。',
  'grading_unknown',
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

export const isUncertainRubricReceipt = (raw: unknown) => refusal(raw) === 'unknown';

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

export function rubricRecipientKey(settings: Awaited<ReturnType<typeof loadSettings>>) {
  return k.stableId(
    settings.activeProviderId, settings.baseUrl, settings.protocol, providerAccount(settings)?.accountRevision ?? '',
  );
}

// Keep the assessment's exact input list for history. Only the outbound receipt needs the additional source witnesses.
export async function rubricDispatchBasis(
  tx: k.ReadTransaction, paper: WorkbookPaper, question: WorkbookRubricQuestion, assessment: k.Manifest,
) {
  const known = new Set(assessment.inputs.flatMap(i => i.kind === 'fact' ? [i.id + ':' + i.rev] : []));
  const additional = new Map<string, Extract<k.ManifestInput, { kind: 'fact' }>>();
  const track = ({ ref, accessEpoch }: k.FactSnapshot, mode: 'following' | 'pinned' = 'pinned') => {
    const key = ref.id + ':' + ref.rev;
    if (known.has(key) || additional.get(key)?.mode === 'following') return;
    additional.set(key, { kind: 'fact', id: ref.id, rev: ref.rev, accessEpoch, mode });
  };
  const verified = await verifyPaperSources(tx, paper, {
    recipient: 'workspace', purpose: assessment.purpose, track,
    maySend(fact) {
      // Asset projections report only the root to track, but every upstream read must respect holds.
      track(fact);
      return true;
    },
  }, question.id);
  if (!verified) throw new RequestError(403, '批改来源当前不可用。');
  const sources = [...additional.keys()].sort().map(key => additional.get(key)!);
  return {
    manifest: k.parseManifest({ ...assessment, inputs: [...assessment.inputs, ...sources] }),
    assessmentInputCount: assessment.inputs.length,
    conceptIds: question.conceptIds ?? [],
  };
}

type DispatchBasis = Awaited<ReturnType<typeof rubricDispatchBasis>>;

export async function authorizeRubricDispatch(tx: k.ReadTransaction, { manifest, conceptIds }: DispatchBasis) {
  const held = await listMemoryHolds(tx);
  if (manifest.inputs.some(i => i.kind === 'fact' && held.has(i.id)) || conceptIds.some(id => held.has(id))) {
    throw new RequestError(403, '这次批改涉及已暂缓的内容。', 'rubric_memory_held');
  }
  if (!await manifestValid(tx, manifest)) throw new RequestError(409, '批改依据已经变化。', 'basis_stale');
}

type RetryContext = {
  basis: DispatchBasis;
  prior: WorkbookRubricAssessmentView | undefined; durable: boolean; confirmed: boolean;
  assessmentId: string; paperId: string; providerId: string; protocol: string; recipientKey: string;
};

const inputGeneration = (manifest: k.Manifest, request: WorkbookAssessmentRequest) =>
  k.stableId('rubric-input', JSON.stringify(manifest.inputs), request.providerBaseUrl, request.publicSearchQuery ?? '');

const refusalDigest = (rejectedHttpStatus: number, rejectedReason?: string) =>
  createHash('sha256').update(JSON.stringify({ rejectedHttpStatus, rejectedReason })).digest('hex');
const rejectedDigests = new Set([402, 429].flatMap(status =>
  [refusalDigest(status), refusalDigest(status, quotaRejectionReason(status))]));

const recoverableRejectionCodes = ['basis_stale', 'auth_barrier_stale', 'rubric_provider_changed'] as const;
const isRecoverableRejection = (
  rejection: { readonly code: string; readonly status?: number } | undefined,
) => Boolean(rejection && rejection.status === 409 &&
  (recoverableRejectionCodes as readonly string[]).includes(rejection.code));

const sameManifestInputs = (before: k.Manifest, now: k.Manifest) =>
  before.learner === now.learner && before.purpose === now.purpose && isDeepStrictEqual(before.inputs, now.inputs);

const strictlyWidensPurposes = (prev: readonly string[], next: readonly string[]) =>
  !prev.includes('all') &&
  (next.includes('all') || (prev.every(p => next.includes(p)) && next.some(p => !prev.includes(p))));

const samePurposes = (prev: readonly string[], next: readonly string[]) =>
  prev.length === next.length && prev.every(p => next.includes(p));

async function nonRevokingEdit(
  tx: k.ReadTransaction,
  old: Extract<k.ManifestInput, { kind: 'fact' }>,
  next: Extract<k.ManifestInput, { kind: 'fact' }>,
) {
  const steps = next.rev - old.rev;
  if (steps <= 0 || steps > 16) return false;
  const revs = Array.from({ length: steps + 1 }, (_, i) => old.rev + i);
  const history = await k.readFactRevHistory(tx, { factIds: [old.id], revs });
  if (history.length !== revs.length) return false;
  let wideningHops = 0;
  for (let i = 0; i < history.length; i++) {
    const row = history[i]!;
    if (row.rev !== old.rev + i || row.kind !== 'value' || row.author !== 'learner' ||
        row.accessEpoch !== next.accessEpoch) return false;
    if (i === 0) continue;
    const prev = history[i - 1]!;
    if (row.correctsRev !== prev.rev) return false;
    const sameData = isDeepStrictEqual(prev.data, row.data);
    if (sameData && strictlyWidensPurposes(prev.purpose, row.purpose)) wideningHops++;
    else if (!(!sameData && samePurposes(prev.purpose, row.purpose))) return false;
  }
  return BigInt(next.accessEpoch) - BigInt(old.accessEpoch) === BigInt(wideningHops);
}

async function widenedBasis(
  tx: k.ReadTransaction, paperId: string, attemptId: string, before: k.Manifest, now: k.Manifest,
  allowAttemptEdit: boolean,
) {
  if (before.learner !== tx.learner || before.purpose !== now.purpose || before.inputs.length !== now.inputs.length) {
    return false;
  }
  const read = k.createCommandReadContext(tx, now.purpose);
  let changed = 0;
  for (let i = 0; i < before.inputs.length; i++) {
    const old = before.inputs[i]!, next = now.inputs[i]!;
    if (isDeepStrictEqual(old, next)) continue;
    if (old.kind !== 'fact' || next.kind !== 'fact' || old.id !== next.id ||
        (old.id !== paperId && old.id !== attemptId) ||
        old.mode !== 'following' || next.mode !== 'following' || old.rev >= next.rev) return false;
    const pinned = await read.fact(old.id, { mode: 'pinned', rev: old.rev as k.Revision });
    const widened = await k.revisionsOnlyChangeGrants(tx, old.id, pinned.ref.rev, next.rev as k.Revision) &&
      Boolean(await isPurposeWidenedContinuation(read, pinned, old.accessEpoch));
    if (!widened && !(allowAttemptEdit && old.id === attemptId && await nonRevokingEdit(tx, old, next))) return false;
    changed++;
  }
  return changed > 0;
}

// A pending derivation or confirmed settlement rejection proves finalization, never a grade or replay permission.
async function settledBeforeBasisChange(
  tx: k.ReadTransaction, attemptId: string, request: WorkbookAssessmentRequest, manifest: k.Manifest,
  generation: string, steps: Steps, context: RetryContext,
) {
  const first = steps.get('0')?.closed;
  if (!first || context.durable || !context.confirmed || request.publicSearchQuery) return false;
  const before = k.parseManifest(first.manifest);
  if (BigInt(before.gatherTick) > BigInt(manifest.gatherTick)) return false;
  let hasRejection = false;
  for (const step of steps.values()) {
    if (!step.closed || step.closed.provider !== request.providerBaseUrl ||
        !isDeepStrictEqual(step.closed.manifest, before) ||
        !step.endedTick || BigInt(step.endedTick) > BigInt(manifest.gatherTick)) return false;
    if (step.closed.rejection) {
      if (!isRecoverableRejection(step.closed.rejection)) return false;
      hasRejection = true;
    }
  }
  const base = inputGeneration(before, request);
  if (generation !== base && !generation.startsWith(base + '~')) return false;
  if (!await widenedBasis(tx, context.paperId, attemptId, before, manifest, hasRejection)) return false;
  const fallback = first.digest === refusalDigest(400);
  const last = steps.get(fallback ? '1' : '0')?.closed;
  if (!hasRejection && last?.digest && rejectedDigests.has(last.digest)) {
    return steps.size === (fallback ? 2 : 1);
  }
  const assessment = { ...before, inputs: before.inputs.slice(0, context.basis.assessmentInputCount) };
  const records = await k.readSlotDerivations(tx, {
    slotTypes: [workbookRubricAssessmentType], slotKey: context.assessmentId, isShadow: false,
  });
  let matchedAny = false;
  for (const row of records) {
    if (!row.effectiveTick || row.deriver !== workbookRubricAssessmentVersion ||
        !isDeepStrictEqual(row.manifest, assessment)) continue;
    const saved = workbookRubricAssessment(row.value);
    if (row.id !== k.stableId('rubric-result', context.assessmentId, generation, saved.requestId)) continue;
    matchedAny = true;
    if ((row.lifecycle !== 'stale' && row.lifecycle !== 'superseded') ||
        [...steps.values()].some(s => BigInt(s.endedTick!) > BigInt(row.effectiveTick!))) return false;
    const slot = k.stableId(...rubricAssessmentIdentity(k.factId(attemptId), { ...saved, id: saved.questionId }));
    const isPending = slot === context.assessmentId && saved.paperId === context.paperId &&
      saved.verdict === 'pending' && !saved.critique && !saved.score && saved.attemptId === attemptId &&
      saved.questionId === request.questionId && saved.consent === request.consent && !saved.publicSearchQuery &&
      saved.providerBaseUrl === request.providerBaseUrl && saved.providerId === context.providerId &&
      saved.providerProtocol === context.protocol;
    if (!isPending) return false;
  }
  return matchedAny || hasRejection;
}

function providerChangedRound(steps: Steps, manifest: k.Manifest, request: WorkbookAssessmentRequest) {
  if (request.publicSearchQuery || !steps.has('0')) return undefined;
  let hasProviderRejection = false;
  let maxEnded: k.Tick | undefined;
  for (const step of steps.values()) {
    if (!step.endedTick) throw uncertainGrade('in_flight');
    if (maxEnded === undefined || BigInt(step.endedTick) > BigInt(maxEnded)) maxEnded = step.endedTick;
    if (step.closed) {
      const rejection = step.closed.rejection;
      if (!rejection || rejection.code !== 'rubric_provider_changed' || rejection.status !== 409) return null;
      const before = k.parseManifest(step.closed.manifest);
      if (step.closed.provider !== request.providerBaseUrl ||
          BigInt(before.gatherTick) > BigInt(manifest.gatherTick) ||
          !sameManifestInputs(before, manifest)) return null;
      hasProviderRejection = true;
      continue;
    }
    if (typeof step.result !== 'string' || refusal(step.result) === 'unknown') return null;
  }
  return hasProviderRejection ? maxEnded : undefined;
}

export async function rubricGeneration(
  db: k.Db, attemptId: string, request: WorkbookAssessmentRequest, context: RetryContext,
) {
  const { prior, durable, confirmed } = context;
  const { manifest } = context.basis;
  const priorId = prior?.id;
  if (prior && (durable || !confirmed || prior.score || prior.providerBaseUrl !== request.providerBaseUrl ||
      prior.providerId !== context.providerId || prior.providerProtocol !== context.protocol)) throw uncertainGrade();
  const prefix = `rubric:${request.questionId}:`;
  const root = priorId ?? inputGeneration(manifest, request);
  // Persist the choice even for the first click. A replay of a failed retry must not advance again.
  const chosen = await k.recordLocalRead(db, {
    learner: studioLearner, ownerKind: 'session', ownerId: attemptId, label: 'workbook-rubric-request',
    stepKey: k.stableId(request.questionId, request.requestId), input: { questionId: request.questionId },
  }, async tx => {
    const rows = await k.listSessionEffectSteps(tx, attemptId, 'workbook-rubric', prefix);
    const rounds = new Map<string, Steps>();
    for (const row of rows) {
      // Bind even a losing click, so replay after the winner settles cannot turn it into a retry.
      if (row.recipientKey && row.recipientKey !== context.recipientKey) return 'unresolved:recipient_changed';
      if ((!row.closed && row.result == null) || !row.endedTick) {
        return row.endedTick ? 'unresolved:outcome_unknown' : 'unresolved:in_flight';
      }
      const [generation, index] = row.stepKey.slice(prefix.length).split(':');
      if (!generation || !index) throw uncertainGrade();
      const steps = rounds.get(generation) ?? new Map();
      steps.set(index, row);
      rounds.set(generation, steps);
    }
    for (const [key, steps] of rounds) {
      if (key === root || key.startsWith(root + '~')) continue;
      if (![...steps.values()].some(step => step.closed)) continue;
      if (!await settledBeforeBasisChange(tx, attemptId, request, manifest, key, steps, context)) {
        return 'unresolved:basis_blocked';
      }
      rounds.delete(key);
    }
    let generation = root;
    for (let n = 1; rounds.has(generation); n++) {
      const steps = rounds.get(generation)!;
      const providerEnded = providerChangedRound(steps, manifest, request);
      if (providerEnded === null) return 'unresolved:basis_blocked';
      const ended = providerEnded ?? rejectedRound(steps);
      // A concurrent click that started before settlement belongs to the same attempt.
      if (!ended || BigInt(ended) > BigInt(manifest.gatherTick)) return generation;
      if (durable) throw new RequestError(
        providerEnded ? 409 : 429,
        providerEnded ? '模型配置已变化，请在原作答上确认后重试。' : '模型已拒绝本次批改，请在原作答上确认后重试。',
      );
      if (!confirmed) throw new RequestError(409, '请重新确认接收作答的模型。');
      rounds.delete(generation);
      generation = root + '~' + n;
    }
    // Changing the destination or search input cannot bypass an unresolved call.
    if (!priorId) for (const steps of rounds.values()) {
      if (durable || !confirmed || !rejectedRound(steps)) throw uncertainGrade('basis_blocked');
    }
    return generation;
  }, tx => authorizeRubricDispatch(tx, context.basis));
  if (chosen === 'unresolved') throw uncertainGrade();
  if (chosen.startsWith('unresolved:')) throw uncertainGrade(chosen.slice(11) as UnresolvedReason);
  if (chosen !== root && !chosen.startsWith(root + '~')) throw new RequestError(409, '批改依据已经变化，请刷新后再试。');
  return chosen;
}
