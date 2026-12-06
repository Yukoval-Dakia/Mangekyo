import { factId, type FactId, type FactSnapshot, type Json, type ReadContext, type Revision } from '@mangekyo/kernel';
import { readIntakeWorkbookDiagram } from '@mangekyo/module-capture/views/intake-question-cards';
import {
  checkQuestionTeachingSources,
  checkSharedMaterialProvenance,
  formatQuestionPromptWithSharedMaterials,
  frozenBankQuestionBasis,
  questionAsset,
  type TextbookBasis,
} from '@mangekyo/module-content/views/asset-contract';
import { openQuestionForRelease, projectQuestionPrompt, readQuestionPartMaterial } from '@mangekyo/module-content/views/question-release';
import { assessmentRelease, type AssessmentRelease } from './views/assessment-values.ts';
import { validateBankItem } from './question-assessment.ts';
import { allowsPurpose, memoAsync } from './validation.ts';
import { bankTextRubric, workbookGradingConstraints } from './workbook-grading-rules.ts';
import {
  sharedMaterialWitnesses,
  workbookAttempt,
  workbookAttemptType,
  workbookBankReference,
  workbookDraft,
  workbookPaper,
  workbookPaperType,
  WorkbookSourceMismatch,
  type WorkbookBankQuestion,
  type WorkbookPaper,
  type WorkbookSourceQuestionRef,
} from './views/workbook-values.ts';

export const includesBankReferences = (value: unknown) => {
  const questions = (value as { questions?: unknown } | null)?.questions;
  return (
    Array.isArray(questions) &&
    questions.some(q => q && typeof q === 'object' && Object.keys(q).length === 1 && Object.hasOwn(q, 'sourceQuestionRef'))
  );
};

async function freezeQuestion(read: ReadContext, ref: WorkbookSourceQuestionRef, itemId: string, partEdge?: string) {
  const source = await read.fact(factId(ref.id), { mode: 'following' });
  let verificationId: string | undefined;
  const released = await openQuestionForRelease(
    {
      fact: read.fact,
      async slot<Value = Json>(...args: Parameters<ReadContext['slot']>) {
        const found = await read.slot<Value>(...args);
        verificationId = found.id;
        return found;
      },
    },
    source.ref.id,
    'practice',
  );
  if (released.ref.rev !== ref.rev || source.ref.rev !== ref.rev || !verificationId) throw new Error('题库题版已变化。');
  const item = { ...released.contract.items[0]!, itemId };
  validateBankItem(item, released.contract.releaseRef);
  const basis = new Map<string, TextbookBasis>();
  const tracked: ReadContext = {
    ...read,
    async fact<Value = Json>(...args: Parameters<ReadContext['fact']>) {
      const fact = await read.fact<Value>(...args);
      if (args[1].mode === 'pinned')
        basis.set(JSON.stringify([fact.ref.id, fact.ref.rev]), {
          id: fact.ref.id,
          rev: fact.ref.rev,
          type: fact.type,
          epoch: fact.accessEpoch,
        });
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
    id: itemId,
    kind: 'bank',
    prompt,
    sourceQuestionRef: ref,
    sourceAccessEpoch: source.accessEpoch,
    explanation: null,
    sourceBasis: [...basis.values()],
    verification: { derivationId: verificationId },
    ...(blocks ? { blocks } : {}),
    ...(controls[0] ? { interaction: controls[0] } : {}),
    sharedMaterials: sharedMaterials.map(({ source: { id, rev, type }, ...material }) => ({ ...material, source: { id, rev, type } })),
  };
  if (bankTextRubric(item)) workbookGradingConstraints(item.criteria, formatQuestionPromptWithSharedMaterials(question));
  return { question, item };
}

export async function freezeWorkbookBank(read: ReadContext, id: FactId, input: Json, savedAt: string): Promise<WorkbookPaper> {
  const raw = input as { questions?: unknown; partEdges?: Record<string, string>; assessmentRelease?: unknown } | null;
  if (!raw || raw.assessmentRelease !== undefined || !Array.isArray(raw.questions) || !raw.questions.length || raw.questions.length > 100)
    throw new Error('题库组卷格式无效。');
  const questions = new Map<number, WorkbookBankQuestion>();
  const items: AssessmentRelease['items'][number][] = [];
  for (const [index, entry] of raw.questions.entries()) {
    const ref = workbookBankReference(entry);
    if (!ref) continue;
    try {
      const frozen = await freezeQuestion(read, ref, `q${index + 1}`, raw.partEdges?.[`${ref.id}:${ref.rev}`]);
      questions.set(index, frozen.question);
      items.push(frozen.item);
    } catch (error) {
      if (error instanceof Error && !('code' in error)) throw new WorkbookSourceMismatch('题版、来源或独立核验当前不可用。');
      throw error;
    }
  }
  if (!items.length) throw new Error('请选择题库题项。');
  return {
    ...workbookDraft(input, questions),
    savedAt,
    assessmentRelease: assessmentRelease({ releaseRef: { id, rev: 1 as Revision }, items }),
  };
}

type FrozenBankRead = { fact(id: FactId, options: Parameters<ReadContext['fact']>[1]): Promise<FactSnapshot> };

export async function readFrozenWorkbookBank(
  read: FrozenBankRead,
  paper: WorkbookPaper,
  track?: (fact: FactSnapshot, mode: 'pinned' | 'following') => void,
) {
  const tracked: FrozenBankRead = {
    fact: memoAsync((id: FactId, options: Parameters<ReadContext['fact']>[1]) =>
      read.fact(id, options).then(fact => {
        track?.(fact, options.mode);
        return fact;
      }),
    ),
  };
  const open = async (witness: TextbookBasis) => {
    const fact = await tracked.fact(factId(witness.id), { mode: 'pinned', rev: witness.rev, requirePurpose: 'teaching' });
    if (fact.type !== witness.type || fact.accessEpoch !== witness.epoch || !allowsPurpose(fact.purpose, 'teaching'))
      throw new WorkbookSourceMismatch('题目或来源当前不可读取。');
    return fact;
  };
  const mapSourceError =
    (message: string) =>
    (error: unknown): never => {
      if (error instanceof Error && !('code' in error)) throw new WorkbookSourceMismatch(message);
      throw error;
    };
  for (const question of paper.questions) {
    if (question.kind !== 'bank') {
      if (
        question.intakeDiagram &&
        (!paper.materialId || !(await readIntakeWorkbookDiagram(tracked, factId(paper.materialId), question.intakeDiagram)))
      ) {
        throw new WorkbookSourceMismatch('原卷题图来源当前不可读取。');
      }
      if (!question.sharedMaterials?.length) continue;
      let witnesses: readonly TextbookBasis[];
      try {
        witnesses = sharedMaterialWitnesses(question.sharedMaterials);
      } catch {
        throw new WorkbookSourceMismatch('共享材料来源见证无效。');
      }
      await checkSharedMaterialProvenance(tracked, witnesses).catch(mapSourceError('共享材料来源当前不可读取。'));
      continue;
    }
    const [original, ...basis] = frozenBankQuestionBasis(question);
    const source = await open(original);
    for (const witness of basis) await open(witness);
    await checkQuestionTeachingSources(tracked, questionAsset(source.value)).catch(mapSourceError('题目或来源当前不可读取。'));
  }
}

export async function readFrozenWorkbookRecord(
  read: FrozenBankRead,
  fact: FactSnapshot,
  track?: Parameters<typeof readFrozenWorkbookBank>[2],
) {
  if (fact.type === workbookPaperType) await readFrozenWorkbookBank(read, workbookPaper(fact.value), track);
  if (fact.type === workbookAttemptType) await readFrozenWorkbookBank(read, workbookAttempt(fact.value).paper, track);
}
