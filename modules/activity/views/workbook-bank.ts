import {
  factId, isFactUnavailable, revisionsOnlyChangeGrants,
  type FactId, type FactSnapshot, type Json, type ReadContext, type ReadTransaction, type Revision,
} from '@mangekyo/kernel';
import { readIntakeWorkbookDiagram } from '@mangekyo/module-capture/views/intake-question-cards';
import {
  checkQuestionTeachingSources, checkSharedMaterialProvenance, formatQuestionPromptWithSharedMaterials,
  frozenBankQuestionBasis, questionAsset, type TextbookBasis,
} from '@mangekyo/module-content/views/asset-contract';
import { openQuestionForRelease, projectQuestionPrompt, readQuestionPartMaterial } from '@mangekyo/module-content/views/question-release';
import { assessmentRelease, type AssessmentRelease } from './assessment-values.ts';
import { inspectBankQuestion } from './iqdb-selection.ts';
import { matchesSourceQuestion } from './workbook-source-question.ts';
import { validateBankItem } from './question-assessment.ts';
import { allowsPurpose, memoAsync, openFactOrNull } from './validation.ts';
import { isWorkbookTextCriterion, workbookGradingConstraints } from './workbook-grading-rules.ts';
import {
  isWorkbookBankReference, sharedMaterialWitnesses, workbookAttempt, workbookAttemptType, workbookBankReference, workbookDraft,
  workbookPaper, workbookPaperType, WorkbookSourceMismatch,
  type WorkbookBankQuestion, type WorkbookPaper,
} from './workbook-values.ts';

export const includesBankReferences = (value: unknown) => {
  const questions = (value as { questions?: unknown } | null)?.questions;
  return Array.isArray(questions) && questions.some(isWorkbookBankReference);
};
export const hasUnverifiedBankQuestions = (paper: WorkbookPaper) =>
  paper.questions.some(q => q.kind === 'bank' && q.verification.status === 'unverified_ai');

const mapSourceError = (message: string) => (error: unknown): never => {
  if (error instanceof Error && !('code' in error)) throw new WorkbookSourceMismatch(message);
  throw error;
};

async function freezeQuestion(
  read: ReadContext,
  { ref, conceptIds }: NonNullable<ReturnType<typeof workbookBankReference>>,
  itemId: string,
  allowUnverifiedPractice: boolean,
  partEdge?: string,
) {
  const source = await read.fact(factId(ref.id), { mode: 'following', requirePurpose: 'teaching' });
  if (source.ref.rev !== ref.rev) throw new Error('题库题版已变化。');
  const inspected = allowUnverifiedPractice && await inspectBankQuestion(read, source.ref.id, ref.rev, { allowUnverifiedPractice });
  const unverifiedContract = inspected ? inspected.unverifiedBankContract : undefined;
  const released = unverifiedContract
    ? { ref: source.ref, asset: questionAsset(source.value), contract: unverifiedContract, verificationId: undefined }
    : await openQuestionForRelease(read, source.ref.id, 'practice');
  if (released.ref.rev !== ref.rev) throw new Error('题库题版已变化。');
  const item = { ...released.contract.items[0]!, itemId };
  validateBankItem(item, released.contract.releaseRef);
  const concepts = [...new Set([...(conceptIds ?? []), ...item.criteria.flatMap(c => c.kcLinks?.map(link => link.kcId) ?? [])])];
  const basis = new Map<string, TextbookBasis>();
  const tracked: ReadContext = {
    ...read,
    async fact<Value = Json>(...args: Parameters<ReadContext['fact']>) {
      const fact = await read.fact<Value>(...args);
      if (args[1].mode === 'pinned') {
        basis.set(JSON.stringify([fact.ref.id, fact.ref.rev]), { id: fact.ref.id, rev: fact.ref.rev, type: fact.type, epoch: fact.accessEpoch });
      }
      return fact;
    },
  };
  await checkQuestionTeachingSources(tracked, released.asset);
  const projection = await projectQuestionPrompt(tracked, released.asset, item.slots, ref);
  if (projection.kind !== 'ready') throw new Error('题库题面无法发放。');
  const { prompt, blocks, controls, sharedMaterials } = projection.content;
  if (!sharedMaterials.length && partEdge) {
    const link = await read.fact(factId(partEdge), { mode: 'following' });
    sharedMaterials.push(await readQuestionPartMaterial(tracked, source.ref, link.ref));
    basis.delete(JSON.stringify([ref.id, ref.rev]));
  }
  const question: WorkbookBankQuestion = {
    id: itemId, kind: 'bank', prompt, sourceQuestionRef: ref, sourceAccessEpoch: source.accessEpoch,
    explanation: null, sourceBasis: [...basis.values()],
    verification: released.verificationId ? { derivationId: released.verificationId } : { status: 'unverified_ai' },
    ...(concepts.length ? { conceptIds: concepts.slice(0, 20) } : {}),
    ...(blocks ? { blocks } : {}), ...(controls[0] ? { interaction: controls[0] } : {}),
    sharedMaterials: sharedMaterials.map(({ source: { id, rev, type }, ...material }) => ({ ...material, source: { id, rev, type } })),
  };
  for (const criterion of item.criteria.filter(isWorkbookTextCriterion)) {
    workbookGradingConstraints([criterion], formatQuestionPromptWithSharedMaterials(question));
  }
  return { question, item };
}

export async function freezeWorkbookBank(
  read: ReadContext, id: FactId, input: Json, savedAt: string, allowUnverifiedPractice = false,
): Promise<WorkbookPaper> {
  const raw = input as { questions?: unknown; partEdges?: Record<string, string>; assessmentRelease?: unknown } | null;
  if (!raw || raw.assessmentRelease !== undefined || !Array.isArray(raw.questions) || !raw.questions.length || raw.questions.length > 100) {
    throw new Error('题库组卷格式无效。');
  }
  const questions = new Map<number, WorkbookBankQuestion>();
  const items: AssessmentRelease['items'][number][] = [];
  for (const [index, entry] of raw.questions.entries()) {
    const bank = workbookBankReference(entry);
    if (!bank) continue;
    const partEdge = raw.partEdges?.[`${bank.ref.id}:${bank.ref.rev}`];
    const frozen = await freezeQuestion(read, bank, `q${index + 1}`, allowUnverifiedPractice, partEdge)
      .catch(mapSourceError('题版、来源或独立核验当前不可用。'));
    questions.set(index, frozen.question);
    items.push(frozen.item);
  }
  if (!items.length) throw new Error('请选择题库题项。');
  return { ...workbookDraft(input, questions), savedAt, assessmentRelease: assessmentRelease({ releaseRef: { id, rev: 1 as Revision }, items }) };
}

type FrozenBankRead = { fact(id: FactId, options: Parameters<ReadContext['fact']>[1]): Promise<FactSnapshot> };

// 历史评定的输入和冻结共享材料都要核对原版本到当前版本的整条授权链。
export async function workbookGrantHistory(
  tx: ReadTransaction, read: FrozenBankRead, current: FactSnapshot, revision: number, epoch: string,
) {
  const { id, rev } = current.ref;
  if (revision > rev || BigInt(current.accessEpoch) - BigInt(epoch) !== BigInt(rev - revision)) return false;
  if (revision === rev) return true;
  if (!await revisionsOnlyChangeGrants(tx, id, revision as Revision, rev)) return false;
  for (let i = revision; i < rev; i++) {
    if (!await openFactOrNull(read, id, { mode: 'pinned', rev: i as Revision })) return false;
  }
  return true;
}

export async function readFrozenWorkbookBank(
  read: FrozenBankRead, paper: WorkbookPaper, track?: (fact: FactSnapshot, mode: 'pinned' | 'following') => void,
  historyTx?: ReadTransaction,
) {
  const tracked: FrozenBankRead = {
    fact: memoAsync((id: FactId, options: Parameters<ReadContext['fact']>[1]) =>
      read.fact(id, options).then(fact => { track?.(fact, options.mode); return fact; })),
  };
  const history = historyTx && ((current: FactSnapshot, rev: Revision, epoch: string) =>
    workbookGrantHistory(historyTx, tracked, current, rev, epoch));
  const open = async (witness: TextbookBasis) => {
    const fact = await tracked.fact(factId(witness.id), { mode: 'pinned', rev: witness.rev, requirePurpose: 'teaching' });
    if (fact.type !== witness.type || fact.accessEpoch !== witness.epoch || !allowsPurpose(fact.purpose, 'teaching')) {
      throw new WorkbookSourceMismatch('题目或来源当前不可读取。');
    }
    return fact;
  };
  for (const question of paper.questions) {
    if (question.kind !== 'bank') {
      const ref = question.sourceQuestionRef;
      if (ref && !matchesSourceQuestion(await tracked.fact(factId(ref.id), { mode: 'pinned', rev: ref.rev }), question)) {
        throw new WorkbookSourceMismatch('原题或判分依据当前无法核对。');
      }
      for (const w of question.intakeBasis ?? []) {
        const source = await tracked.fact(w.id, { mode: 'pinned', rev: w.rev });
        if (source.type !== w.type) throw new WorkbookSourceMismatch('拍卷题项的依据不可用。');
      }
      if (question.intakeDiagram && (!paper.materialId || !(await readIntakeWorkbookDiagram(tracked, factId(paper.materialId), question.intakeDiagram)))) {
        throw new WorkbookSourceMismatch('原卷题图来源当前不可读取。');
      }
      if (!question.sharedMaterials?.length) continue;
      let witnesses: readonly TextbookBasis[];
      try { witnesses = sharedMaterialWitnesses(question.sharedMaterials); }
      catch { throw new WorkbookSourceMismatch('共享材料来源见证无效。'); }
      await checkSharedMaterialProvenance(tracked, witnesses, history).catch(mapSourceError('共享材料来源当前不可读取。'));
      continue;
    }
    const [original, ...basis] = frozenBankQuestionBasis(question);
    const source = await open(original);
    for (const witness of basis) await open(witness);
    await checkQuestionTeachingSources(tracked, questionAsset(source.value)).catch(mapSourceError('题目或来源当前不可读取。'));
  }
}

// 仅供历史展示。正式发放合同仍须整卷有效，普通卷中失效的独立原题不能连带遮住其余题。
export async function readableWorkbookHistory(read: FrozenBankRead, paper: WorkbookPaper, tx: ReadTransaction) {
  if (paper.assessmentRelease || !paper.questions.some(q => q.kind !== 'bank' && q.sourceQuestionRef)) {
    await readFrozenWorkbookBank(read, paper, undefined, tx);
    return paper;
  }
  const questions = [];
  for (const q of paper.questions) {
    try {
      await readFrozenWorkbookBank(read, { ...paper, questions: [q] }, undefined, tx);
      questions.push(q);
    } catch (error) {
      if (q.kind === 'bank' || !q.sourceQuestionRef || !(isFactUnavailable(error) || error instanceof WorkbookSourceMismatch)) {
        throw error;
      }
    }
  }
  if (!questions.length) throw new WorkbookSourceMismatch('原题当前不可读取。');
  return questions.length === paper.questions.length ? paper : { ...paper, questions };
}

export async function readFrozenWorkbookRecord(
  read: FrozenBankRead, fact: FactSnapshot, track?: Parameters<typeof readFrozenWorkbookBank>[2],
) {
  if (fact.type === workbookPaperType) await readFrozenWorkbookBank(read, workbookPaper(fact.value), track);
  if (fact.type === workbookAttemptType) await readFrozenWorkbookBank(read, workbookAttempt(fact.value).paper, track);
}
