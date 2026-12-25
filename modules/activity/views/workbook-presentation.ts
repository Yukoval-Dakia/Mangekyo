import {
  FactNotFoundError, factId, isFactMemoryHeld, isFactUnavailable, verifyGrantOnlyRevisions,
  type FactId, type ReadContext, type Revision, type Tick,
} from '@mangekyo/kernel';
import {
  AssetBasisError, assetType, checkQuestionTeachingSources, frozenBankQuestionBasis, questionAsset, questionPrompt,
} from '@mangekyo/module-content/views/asset-contract';
import { readQuestionState } from '@mangekyo/module-content/views/question-state';
import { classroomFact, classroomType } from './classroom-values.ts';
import { helpRef } from './help-exposure-values.ts';
import { openSealedPractice } from './sealed-practice.ts';
import { INT32_MAX, isInt32Revision, ITEM_ID_PATTERN } from './validation.ts';
import { object } from './study-values.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import { sameWorkbookJson, workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType } from './workbook-values.ts';
import {
  WorkbookPresentationError, workbookPresentation, workbookPresentationType,
} from './workbook-presentation-values.ts';

export function isWorkbookAnswerDisplay(value: unknown) {
  if (object(value).kind === 'bank_display') return false;
  const presentation = workbookPresentation(value);
  return presentation.kind === 'solution' && presentation.phase === 'displayed';
}

export function workbookReadingContext(value: unknown) {
  const { paperRev, itemId, ref, phase, permit, displayRef, attemptRef } = object(value);
  if (!isInt32Revision(paperRev) || typeof itemId !== 'string' || !ITEM_ID_PATTERN.test(itemId) || typeof ref !== 'string' || !/^[\w-]{43}$/.test(ref)) throw new WorkbookPresentationError('帮助引用格式无效。');
  const attempt = attemptRef === undefined ? undefined : helpRef(attemptRef);
  if (attempt && attempt.rev > INT32_MAX) throw new WorkbookPresentationError('作答版本无效。');
  const mount = { paperRev, itemId, ref, attemptRef: attempt };
  if (phase === 'opened' && typeof permit === 'string') return { ...mount, phase: 'opened' as const, permit: factId(permit) };
  if (phase === 'displayed' && typeof displayRef === 'string' && /^[\w-]{43}$/.test(displayRef)) return { ...mount, phase: 'displayed' as const, displayRef };
  throw new WorkbookPresentationError('缺少帮助呈现许可。');
}

export const printedWorkbookPresentation = (
  paper: ReturnType<typeof helpRef>, issued: { issuanceId: FactId; pages: readonly { pieces: readonly { itemId: string | null }[] }[] }, permit?: FactId,
) => workbookPresentation({
  kind: 'question', paper, items: [...new Set(issued.pages.flatMap(page => page.pieces.flatMap(piece => piece.itemId ? [piece.itemId] : [])))],
  issuanceId: issued.issuanceId, ...(permit ? { phase: 'displayed', permit } : { phase: 'permit' }),
});

export async function authorizeWorkbookPresentation(read: Pick<ReadContext, 'fact'>, data: ReturnType<typeof workbookPresentation>) {
  if (data.phase === 'displayed') {
    const { phase: _p, permit, ...scope } = data;
    if (!permit) throw new WorkbookPresentationError('缺少呈现许可。');
    const reservation = await read.fact(permit, { mode: 'following' });
    if (reservation.type !== workbookPresentationType || !sameWorkbookJson(reservation.value, { ...scope, phase: 'permit' })) throw new WorkbookPresentationError('许可与题面或反馈版本不匹配。');
  }
  const shown = await read.fact(data.paper.id, { mode: 'pinned', rev: data.paper.rev }).catch(error => {
    if (!(error instanceof FactNotFoundError) || data.kind !== 'question' || data.issuanceId || data.attemptRef || data.paper.rev !== 1) throw error;
    return undefined;
  });
  const paper = shown?.type === workbookPaperType ? workbookPaper(shown.value) : !shown ? (await openSealedPractice(read, data.paper.id))?.paper : undefined;
  if (!paper) throw new WorkbookPresentationError('需要已送达的普通试卷。');
  const submitted = data.kind === 'solution' ? data.submission : data.attemptRef;
  await readFrozenWorkbookBank(read, submitted && !paper.assessmentRelease
    ? { ...paper, questions: paper.questions.filter(q => data.items.includes(q.id)) }
    : paper);
  if (!data.items.every(id => paper.questions.some(q => q.id === id))) throw new WorkbookPresentationError('呈现题项与卷面不匹配。');
  if ('issuanceId' in data && data.issuanceId) {
    const issue = await read.fact(data.issuanceId, { mode: 'pinned', rev: helpRef({ id: data.issuanceId, rev: 1 }).rev });
    if (issue.type !== 'capture.paperIssuance' || issue.ref.rev !== 1 || !sameWorkbookJson(helpRef(object(issue.value).source), data.paper)) throw new WorkbookPresentationError('纸面发放与固定卷面不匹配。');
  }
  if (submitted) {
    const submission = await read.fact(submitted.id, { mode: 'pinned', rev: submitted.rev });
    if (submission.type !== workbookAttemptType) throw new WorkbookPresentationError('需要已送达的作答反馈。');
    const attempt = workbookAttempt(submission.value);
    if (attempt.paperId !== data.paper.id || !sameWorkbookJson(attempt.paper, paper) ||
        (data.kind === 'solution' && !data.items.every(id => attempt.feedback.some(item => item.questionId === id && item.result !== 'unanswered' && item.expected !== null && item.expected.kind !== 'rubric')))) {
      throw new WorkbookPresentationError('参考答案与实际反馈不匹配。');
    }
  }
}

type DisplayRead = Pick<ReadContext, 'fact'>;
type DisplayOwner = ReturnType<typeof helpRef>;
export type ResolvedBankDisplay = {
  readonly id: FactId; readonly rev: Revision; readonly itemId: string; readonly epoch: Tick;
  readonly owner: { readonly id: FactId; readonly rev: Revision };
};

async function ifAvailable<T>(load: () => Promise<T>) {
  try { return await load(); }
  catch (error) {
    if (!isFactUnavailable(error) && !(error instanceof AssetBasisError)) throw error;
    return undefined;
  }
}

export function displayQuestion(read: DisplayRead, id: FactId, frozen?: ReturnType<typeof frozenBankQuestionBasis>) {
  return ifAvailable(async () => {
    const guarded = {
      async fact(target: FactId, options: Parameters<ReadContext['fact']>[1]) {
        if (await isFactMemoryHeld(read, target)) throw new FactNotFoundError('题目依据已暂缓。');
        return read.fact(target, { ...options, requirePurpose: 'teaching' });
      },
    };
    const fact = await guarded.fact(id, { mode: 'following' });
    if (fact.type !== assetType || object(fact.value).kind !== 'question') return;
    const asset = questionAsset(fact.value);
    const { state } = await readQuestionState(guarded, id);
    if (state.restrictions.some(r => r.scope === 'all' || r.scope === 'practice')) return;
    await checkQuestionTeachingSources(guarded, frozen ? { basis: frozen } : asset);
    return { id, rev: fact.ref.rev, prompt: questionPrompt(asset) };
  });
}

async function currentQuestionPaper(read: DisplayRead, owner: DisplayOwner) {
  const current = await ifAvailable(() => read.fact(owner.id, { mode: 'following', requirePurpose: 'teaching' }));
  if (!current || current.type !== workbookPaperType) return undefined;
  if (current.ref.rev !== owner.rev &&
      (current.ref.rev < owner.rev || !await verifyGrantOnlyRevisions(read, owner.id, owner.rev, current.ref.rev))) return undefined;
  return current;
}

// 只持久化容器、版本、用途水位和题位。统计时从同版容器重开题目，不留另一份题目索引。
export async function resolveBankDisplays(
  read: DisplayRead, owner: DisplayOwner, items: readonly string[],
  source: 'classroom' | 'question' | { epoch: string },
) {
  if (await isFactMemoryHeld(read, owner.id)) return [];
  const fact = source === 'question'
    ? await currentQuestionPaper(read, owner)
    : await ifAvailable(() => read.fact(owner.id, { mode: 'pinned', rev: owner.rev, requirePurpose: 'teaching' }));
  if (!fact) return [];
  if (typeof source === 'object') {
    if (fact.accessEpoch !== source.epoch) return [];
  } else if (source === 'classroom') {
    if (fact.type !== classroomType) return [];
    const current = await ifAvailable(() => read.fact(owner.id, { mode: 'following', requirePurpose: 'teaching' }));
    if (current?.ref.rev !== owner.rev) return [];
  }
  const paper = fact.type === workbookPaperType ? workbookPaper(fact.value) : undefined;
  const room = fact.type === classroomType ? classroomFact(fact.value) : undefined;
  if (room && room.status !== 'active') return [];
  const result: ResolvedBankDisplay[] = [];
  for (const itemId of items) {
    const item = paper?.questions.find(q => q.id === itemId);
    const block = room?.handout?.blocks.find(b => b.id === itemId);
    const quiz = block?.kind === 'question' && block.status !== 'skipped' && block.questionRef.source === 'iqdb'
      ? block : undefined;
    const ref = item?.sourceQuestionRef ?? quiz?.questionRef;
    if (!ref) continue;
    const frozen = item?.kind === 'bank' ? frozenBankQuestionBasis(item) : undefined;
    const question = await displayQuestion(read, factId(ref.id), frozen);
    if (!question || question.rev !== ref.rev) continue;
    if (!frozen && question.prompt !== (quiz?.snapshot.prompt ?? item?.prompt)) continue;
    result.push({
      id: question.id, rev: question.rev, itemId, epoch: fact.accessEpoch,
      owner: { id: fact.ref.id, rev: fact.ref.rev },
    });
  }
  return result;
}
