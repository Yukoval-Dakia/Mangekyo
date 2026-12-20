import type { FactId, FactSnapshot, Json, ReadContext, Revision } from '@mangekyo/kernel';
import {
  assetType, checkQuestionTeachingSources, checkTextbookBasis, freezeQuestionAssessment,
  mergeTextbookBasis, parseTextbookBasis, questionAsset, questionContractHints, questionPrompt,
  type AssetBasis, type AssetReadContext, type QuestionAsset,
} from './asset-contract.ts';
import { contentStableId, normalizeKnowledgeName } from './knowledge-entity.ts';
import { compact, jsonDeepEqual, fields, hasPurpose, isPlainObject, pageId, parseWireRef, record, revision } from './parse.ts';
import { parseQuestionMetadata, type parseQuestionMetaProposal } from './question-authoring.ts';
import { pinQuestionHintSource } from './question-meta-source.ts';
import { independentQuestionExecutions, type QuestionExecution } from './question-effects.ts';
import { parseQuestionState } from '../facts/question/state.ts';

export const questionStateType = 'content.questionState';
export const questionMetaType = 'overlay.question_meta';
export const questionMetaDeriver = 'content/question-meta';
export const questionVerificationType = 'content.questionVerification';
export const questionVerificationMethodVersion = '4';
export const questionMetaDraftType = 'content.questionMetaDraft';

export type QuestionMaturity = 'raw_intake' | 'verified_asset' | 'practice_ready';

/** 复核只确认题面。可练习性由题库按当前用途、限制和判分依据核验，不持久化。 */
export function questionMaturity(
  asset: QuestionAsset,
  decision?: 'restricted' | 'rejected' | 'validated_contract' | 'check_reference',
): QuestionMaturity {
  if (decision === 'restricted' || decision === 'rejected' || !questionPrompt(asset).trim()) return 'raw_intake';
  const hasContract = asset.response_schema?.length && asset.assessment_contract?.length;
  if (decision === 'validated_contract' && hasContract) return 'practice_ready';
  // 拍卷独立答案只在原件核验路径读取，不把原答、批注或题干当成题库参考解。
  if (decision === 'check_reference' && (!asset.intakeConfirmed || hasContract)) {
    const { answer, rubric } = questionContractHints(asset);
    if (answer?.trim() || rubric?.trim()) return 'practice_ready';
  }
  return asset.intakeConfirmed || hasContract ? 'verified_asset' : 'raw_intake';
}

export const questionKey = ({ id, rev }: { id: string; rev: number }) => `${id}:${rev}`;
export const questionVerificationKey = (input: { id: string; rev: number; recheck?: number }) =>
  `${questionKey(input)}:${input.recheck ?? 0}:${questionVerificationMethodVersion}`;
export const questionStateId = (id: FactId) => contentStableId(questionStateType, id);
export const questionMetaDraftId = (question: FactSnapshot['ref']) =>
  contentStableId(questionMetaDraftType, question.id, String(question.rev));
export const questionTagKey = (tag: { kind: string; term: string; scope: string }) =>
  JSON.stringify([tag.kind, normalizeKnowledgeName(tag.term), tag.scope]);
export const questionSolutionKey = (solution: { method: string }) => normalizeKnowledgeName(solution.method);

export function matchesQuestionVerificationSlot(
  slotKey: string, basis: QuestionVerificationBasis | undefined,
  inputs: readonly { readonly kind: string; readonly mode?: string; readonly id?: string; readonly rev?: number; readonly accessEpoch?: string }[],
): boolean {
  return Boolean(basis && questionVerificationKey(basis) === slotKey && inputs.some(i =>
    i.kind === 'fact' && i.mode === 'following' && i.id === basis.id && i.rev === basis.rev && i.accessEpoch === basis.accessEpoch));
}

export function parseQuestionVerificationKey(key: string) {
  const [rawId, rawRev, rawRecheck] = key.split(':');
  try {
    const version = { id: pageId(rawId), rev: revision(Number(rawRev)), recheck: Number(rawRecheck) };
    if (Number.isSafeInteger(version.recheck) && version.recheck >= 0 && questionVerificationKey(version) === key) return version;
  } catch { /* invalid coordinate */ }
  return undefined;
}

export async function readQuestionState(read: { fact(...args: Parameters<ReadContext['fact']>): Promise<FactSnapshot> }, id: FactId) {
  const snapshot = await read.fact(await questionStateId(id), { mode: 'following' });
  if (snapshot.type !== questionStateType) throw new Error('题目处置记录类型不匹配。');
  const state = parseQuestionState(snapshot.value);
  if (state.questionId !== id) throw new Error('题目处置记录不匹配。');
  return { snapshot, state };
}

export function parseQuestionMetaDraft(input: unknown) {
  const value = record(input);
  fields(value, 'id', 'expectedRev', 'append_metadata', 'basis', 'sticky');
  if (typeof value.sticky !== 'boolean') throw new Error('题目活元信息无效。');
  return {
    id: pageId(value.id), expectedRev: revision(value.expectedRev),
    append_metadata: value.append_metadata === null ? null : parseQuestionMetadata(value.append_metadata),
    basis: parseTextbookBasis(value.basis), sticky: value.sticky,
  };
}

export type QuestionMetaDraft = ReturnType<typeof parseQuestionMetaDraft>;
export type QuestionVerificationBasis = {
  readonly id: FactId; readonly rev: Revision; readonly accessEpoch: string;
  readonly recheck: number; readonly methodVersion: string;
};
export type VerificationReceipt = { readonly invocationId: string; readonly result: Json; readonly execution: QuestionExecution };
export type QuestionVerification = ReturnType<typeof evaluateQuestionVerification>;

export const questionVerificationReview = (basis: QuestionVerificationBasis, reason: string) =>
  ({ status: 'needs-review' as const, basis, reason });

/** The public settler supplies results already matched to the sealed ledger plan. */
export function evaluateQuestionVerification(basis: QuestionVerificationBasis, checks: readonly VerificationReceipt[]) {
  const review = (reason: string) => questionVerificationReview(basis, reason);
  if (checks.length !== 4 || checks.some(c => !c.invocationId) || new Set(checks.map(c => c.invocationId)).size !== 4 ||
      !independentQuestionExecutions(checks.map(c => c.execution))) return review('需要三次独立求解和一次独立契约验收回执。');
  const solutions = checks.slice(0, 3).map(c => c.result);
  const validation = checks[3]?.result;
  const isObj = (v: Json | undefined): v is { readonly [key: string]: Json } => isPlainObject(v);
  if (!solutions.every(isObj) || !isObj(validation)) return review('独立验证结果无效。');
  const [primary] = solutions;
  const nonEmpty = (v: Json | undefined): v is string => typeof v === 'string' && v.trim().length > 0;
  if (!primary || !nonEmpty(primary.answerKey) || !nonEmpty(primary.conditionKey) ||
      solutions.some(s => s.answerKey !== primary.answerKey || s.conditionKey !== primary.conditionKey || !nonEmpty(s.reasoning))) {
    return review('独立求解对答案、单位或题目条件的结论不一致。');
  }
  if (validation.eligible !== true || validation.answerKey !== primary.answerKey || validation.conditionKey !== primary.conditionKey) {
    return review('冻结评估契约未通过独立样例验证，或其结论与独立求解冲突。');
  }
  return {
    status: 'ready' as const, basis, invocations: checks.map(c => c.invocationId),
    executions: checks.map(c => c.execution), solutions: solutions.map(s => String(s.reasoning)),
  };
}

/** Server-only release read. Use a witness-tracking context and project for the actual recipient. */
export async function openQuestionForRelease(read: Pick<ReadContext, 'fact' | 'slot'>, id: FactId, releaseUse: string | readonly string[]) {
  const releaseUses = typeof releaseUse === 'string' ? [releaseUse] : [...releaseUse];
  if (!releaseUses.length || releaseUses.some(use => typeof use !== 'string' || !use.trim())) throw new Error('请提供至少一种有效的题目发放用途。');
  const question = await read.fact(id, { mode: 'following' });
  if (question.type !== assetType) throw new Error('请选择题目资产。');
  const asset = questionAsset(question.value);
  if (!hasPurpose(question.purpose, 'teaching')) throw new Error('题目未授权教学用途。');
  await checkQuestionTeachingSources(read, asset);
  const { state } = await readQuestionState(read, id);
  if (state.arithmeticPractice) throw new Error('整数练习须经封闭练习发放。');
  const stop = state.restrictions.find(entry => entry.scope === 'all' || releaseUses.includes(entry.scope));
  if (stop) throw new Error(stop.reason);
  const { id: verificationId, outcome } = await read.slot<QuestionVerification>({
    learner: question.ref.learner, type: questionVerificationType, key: questionVerificationKey({ ...question.ref, recheck: state.recheck }),
  }, { mode: 'following' });
  const basis = outcome.kind === 'value' && outcome.value.status === 'ready' ? outcome.value.basis : null;
  if (!basis || basis.id !== id || basis.rev !== question.ref.rev || basis.accessEpoch !== question.accessEpoch ||
      basis.recheck !== state.recheck || basis.methodVersion !== questionVerificationMethodVersion ||
      !independentQuestionExecutions(outcome.kind === 'value' && outcome.value.status === 'ready' ? outcome.value.executions : [])) {
    throw new Error('这版题目需要当前有效的独立验收。');
  }
  return { ref: question.ref, asset, contract: freezeQuestionAssessment(asset, question.ref), verificationId };
}

/** The update command validates the resulting hint anchor before retaining or replacing the ladder. */
export async function readQuestionMetaForUpdate(read: AssetReadContext['read'], question: FactSnapshot['ref']) {
  const target = await read.fact(question.id, { mode: 'pinned', rev: question.rev });
  if (target.ref.learner !== question.learner || target.type !== assetType) throw new Error('请选择授权的题版。');
  await checkTextbookBasis(read, questionAsset(target.value).basis ?? []);
  const snapshot = await read.fact(await questionMetaDraftId(question), { mode: 'following' });
  if (snapshot.ref.learner !== question.learner || snapshot.type !== questionMetaDraftType) throw new Error('活元信息记录类型或归属不匹配。');
  const draft = parseQuestionMetaDraft(snapshot.value);
  if (draft.id !== question.id || draft.expectedRev !== question.rev) throw new Error('活元信息与题版不匹配。');
  await checkTextbookBasis(read, draft.basis);
  return { snapshot, draft };
}

export async function openQuestionMetaDraft(read: AssetReadContext['read'], question: FactSnapshot['ref']) {
  const res = await readQuestionMetaForUpdate(read, question);
  const ladder = res.draft.append_metadata?.hint_ladder;
  if (ladder) await pinQuestionHintSource({ learner: question.learner, read }, ladder.source_ref, res.draft.basis);
  return res;
}

export class QuestionMetaConflict extends Error {}

export function validateQuestionMetaReferences(draft: QuestionMetaDraft) {
  if (!draft.append_metadata) return;
  const { tags, solutions, hint_ladder: ladder } = draft.append_metadata;
  for (const { source_ref } of [...tags, ...solutions, ...(ladder ? [ladder] : [])]) {
    if (!source_ref || draft.basis.some(u => u.id === source_ref)) continue;
    const source = parseWireRef(source_ref)?.fact;
    if (!source || !draft.basis.some(u => u.id === source.id && u.rev === source.rev && u.type === source.type)) {
      throw new QuestionMetaConflict('请先打开题目元信息引用的来源版本。');
    }
  }
}

/** Resolve the same merge for the read-only review and the command, including legacy key conflicts. */
export async function previewQuestionMeta(
  ctx: AssetReadContext, { id, expectedRev, expectedMetaRev, append_metadata, basis }: ReturnType<typeof parseQuestionMetaProposal>,
) {
  const target = await ctx.read.fact(id, { mode: 'following' });
  if (target.ref.rev !== expectedRev) throw new QuestionMetaConflict(`Fact revision conflict: ${id}`);
  if (target.type !== assetType || !isPlainObject(target.value) || target.value.kind !== 'question') {
    throw new QuestionMetaConflict('请选择题目资产。');
  }
  await checkTextbookBasis(ctx.read, basis);
  validateQuestionMetaReferences({ id, expectedRev, append_metadata, basis, sticky: true });
  const { snapshot, draft: previous } = await readQuestionMetaForUpdate(ctx.read, target.ref);
  const conflict = () => { throw new QuestionMetaConflict(`Fact revision conflict: ${snapshot.ref.id}`); };
  if (expectedMetaRev !== undefined && snapshot.ref.rev !== expectedMetaRev) conflict();
  function apply<Entry extends Json>(existing: readonly Entry[], proposed: readonly Entry[], key: (entry: Entry) => string) {
    const merged = new Map(existing.map(entry => [key(entry), entry]));
    for (const entry of proposed) {
      const before = merged.get(key(entry));
      if (expectedMetaRev === undefined && before !== undefined && !jsonDeepEqual(before, entry)) conflict();
      merged.set(key(entry), entry);
    }
    return [...merged.values()];
  }
  const tags = apply(previous.append_metadata?.tags ?? [], append_metadata.tags, questionTagKey);
  const solutions = apply(previous.append_metadata?.solutions ?? [], append_metadata.solutions, questionSolutionKey);
  if (tags.length > 16) throw new QuestionMetaConflict('题目术语标签最多保留 16 条。');
  if (solutions.length > 8) throw new QuestionMetaConflict('题目解法最多保留 8 条。');
  const proposedLadder = append_metadata.hint_ladder;
  const previousLadder = previous.sticky ? previous.append_metadata?.hint_ladder : undefined;
  const pin = async (ladder: NonNullable<typeof proposedLadder>, witnesses: readonly AssetBasis[]) => ({
    ...ladder, source_ref: await pinQuestionHintSource(ctx, ladder.source_ref, witnesses),
  });
  const retained = previousLadder && (!proposedLadder || expectedMetaRev === undefined)
    ? await pin(previousLadder, previous.basis) : undefined;
  let ladder = retained;
  if (proposedLadder) {
    if (!hasPurpose(target.purpose, 'teaching')) throw new QuestionMetaConflict('题目未授权教学用途。');
    await checkQuestionTeachingSources(ctx.read, { basis });
    ladder = await pin(proposedLadder, basis);
    if (retained && !jsonDeepEqual(retained, ladder)) conflict();
  }
  return {
    target, snapshot, previous,
    data: {
      id, expectedRev, basis: mergeTextbookBasis(previous.basis, basis), sticky: true,
      append_metadata: { tags, solutions, ...compact({ hint_ladder: ladder }) },
    },
  };
}
