import {
  createCommandReadContext, factId, FactNotFoundError, isFactUnavailable, isRecord,
  type FactId, type FactSnapshot, type ReadContext, type ReadTransaction,
} from '@mangekyo/kernel';
import {
  assetType, checkQuestionTeachingSources, freezeQuestionAssessment, questionAsset, questionPrompt,
  questionSolutionFields, refreshPurposeOnlyTeachingSources, type QuestionAsset,
} from '@mangekyo/module-content/views/asset-contract';
import { openQuestionForRelease, questionVerificationKey, questionVerificationType, readQuestionState, type QuestionVerification } from '@mangekyo/module-content/views/question-release';
import { parseQuestionMetaDraft } from '@mangekyo/module-content/views/question-state';
import { isLocalQuestionCriterion, validateBankItem } from './question-assessment.ts';
import { allowsPurpose, catchUnavailable, isFactUnavailableOrDenied, openFactOrNull, parseUniqueList, textValue, tryOr, unknownFieldsParser } from './validation.ts';
import { object } from './study-values.ts';
import { sourceQuestionRef, workbookRequestId } from './workbook-values.ts';

const use = 'practice';
const disallowUnknownFields = unknownFieldsParser(() => new Error('题库请求含有未声明字段。'));
const fields = (value: Record<string, unknown>, ...keys: readonly string[]) => disallowUnknownFields(value, keys);
const text = (value: unknown, label: string): string => textValue(value, () => new Error(`${label}无效。`), { preserveWhitespace: true });
const list = (value: unknown): readonly unknown[] => {
  if (!Array.isArray(value)) throw new Error('题库选项须是列表。');
  return value;
};
const questionRef = (input: unknown) => {
  const row = object(input);
  fields(row, 'id', 'rev');
  const { id, rev } = sourceQuestionRef(row)!;
  return { id: factId(id), rev };
};

export type QuestionRef = ReturnType<typeof questionRef>;

export function requiresBankPractice(asset: QuestionAsset): boolean {
  return asset.blocks.some(({ body }) => body.kind === 'interaction') || Boolean(asset.assessment_contract?.some(({ evaluator }) =>
    isRecord(evaluator) && typeof evaluator.id === 'string' && typeof evaluator.version === 'string' &&
    !(evaluator.id === 'frozen-value-match' && evaluator.version === '1') &&
    isLocalQuestionCriterion({ evaluator: { id: evaluator.id, version: evaluator.version } }),
  ));
}

const normalize = (value: string) => value.normalize('NFKC').toLowerCase();
const mentions = (question: { title: string; prompt: string }, term: string) => normalize(`${question.title}\n${question.prompt}`).includes(normalize(term));
const VALID_ERROR_STAGES = new Set(['reading', 'modeling', 'strategy', 'execution', 'expression']);
const VALID_NOVELTIES = new Set(['same', 'isomorphic', 'transfer']);

const uniqueTexts = (raw: unknown, label: string, maxCount: number, check: (s: string) => boolean): string[] =>
  parseUniqueList(
    list(raw ?? []), maxCount,
    v => {
      const s = text(v, label).trim();
      if (!check(s)) throw new Error('练习范围或时长无效。');
      return s;
    },
    v => v, () => new Error('练习范围或时长无效。'),
  );

export function parseProposal(row: Record<string, unknown>) {
  fields(row, 'requestId', 'need', 'durationMinutes', 'coverage', 'questionRefs', 'conceptIds', 'errorStageFocus', 'excludeQuestionIds', 'targetNovelty');
  const { durationMinutes } = row;
  const need = text(row.need, '练习需求').trim();
  const coverage = uniqueTexts(row.coverage, '覆盖目标', 20, v => v.length <= 120);
  const questionRefs = list(row.questionRefs ?? []).map(questionRef);
  const conceptIds = uniqueTexts(row.conceptIds, '知识点标识', 20, id => id.length > 0 && id.length <= 120);
  const errorStageFocus = uniqueTexts(row.errorStageFocus, '错因阶段', 5, s => VALID_ERROR_STAGES.has(s));
  const excludeQuestionIds = uniqueTexts(row.excludeQuestionIds, '排除题目', 50, id => id.length > 0 && id.length <= 120);
  const targetNovelty = row.targetNovelty === undefined ? undefined : text(row.targetNovelty, '新颖度目标').trim();
  if (typeof durationMinutes !== 'number' || !Number.isSafeInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 240 || need.length > 500 ||
      questionRefs.length > 20 || new Set(questionRefs.map(ref => ref.id)).size !== questionRefs.length || (targetNovelty !== undefined && !VALID_NOVELTIES.has(targetNovelty))) {
    throw new Error('练习范围或时长无效。');
  }
  return {
    requestId: workbookRequestId(row.requestId), need, durationMinutes, coverage, questionRefs,
    ...(conceptIds.length ? { conceptIds } : {}), ...(errorStageFocus.length ? { errorStageFocus } : {}),
    ...(excludeQuestionIds.length ? { excludeQuestionIds } : {}), ...(targetNovelty !== undefined ? { targetNovelty: targetNovelty as 'same' | 'isomorphic' | 'transfer' } : {}),
  };
}

export function parsePaper(row: Record<string, unknown>) {
  fields(row, 'requestId', 'sourceRef', 'proposalId');
  const requestId = workbookRequestId(row.requestId);
  if (row.proposalId !== undefined && row.sourceRef === undefined) return { requestId, proposalId: factId(text(row.proposalId, '提案标识')) };
  if (row.sourceRef !== undefined && row.proposalId === undefined) return { requestId, sourceRef: questionRef(row.sourceRef) };
  throw new Error('请选择提案或固定题版。');
}

export function recordedReferences(receipt: string) {
  const value: unknown = JSON.parse(receipt);
  return list(Array.isArray(value) ? value : object(value).questionRefs).map(questionRef);
}

export async function inspectStoredBankQuestion(read: Pick<ReadContext, 'fact'>, fact: FactSnapshot, pinned?: QuestionRef['rev']) {
  if (fact.type !== assetType || (pinned !== undefined && fact.ref.rev !== pinned)) return;
  const asset = questionAsset(fact.value);
  const { state } = await readQuestionState(read, fact.ref.id);
  const version = { id: fact.ref.id, rev: fact.ref.rev, recheck: state.recheck };
  const status: 'restricted' | 'draft' | 'needs_verification' = state.restrictions.some(e => e.scope === 'all' || e.scope === use) ? 'restricted'
    : asset.response_schema && asset.assessment_contract ? 'needs_verification' : 'draft';
  return {
    public: { id: fact.ref.id, rev: fact.ref.rev, title: asset.title, prompt: questionPrompt(asset), status, verificationStatus: 'pending' as const },
    version,
  };
}

export async function inspectBankQuestion(
  read: ReadContext, id: FactId, pinned?: QuestionRef['rev'], options?: { readonly allowUnverifiedPractice?: boolean },
) {
  const fact = await read.fact(id, { mode: 'following' });
  const stored = await inspectStoredBankQuestion(read, fact, pinned);
  if (!stored) return;
  const asset = questionAsset(fact.value);
  if (!allowsPurpose(fact.purpose, 'teaching')) return;
  await checkQuestionTeachingSources(read, asset);
  let status: 'restricted' | 'draft' | 'needs_verification' | 'release_ready' = stored.public.status;
  let reviewed = false;
  if (status === 'needs_verification') {
    try {
      const { outcome } = await read.slot<QuestionVerification>({ learner: fact.ref.learner, type: questionVerificationType, key: questionVerificationKey(stored.version) }, { mode: 'following' });
      reviewed = outcome.kind === 'value' && outcome.value.status === 'needs-review';
      if (outcome.kind === 'value' && outcome.value.status === 'ready') {
        const { contract } = await openQuestionForRelease(read, id, use);
        reviewed = true;
        status = tryOr(() => (validateBankItem(contract.items[0]!, contract.releaseRef), true)) ? 'release_ready' : 'restricted';
      }
    } catch (error) {
      if (!(error instanceof FactNotFoundError) && !(error instanceof Error && error.message === '这版题目需要当前有效的独立验收。')) throw error;
    }
  }
  let practiceReady = status === 'release_ready';
  let unverifiedBankContract: ReturnType<typeof freezeQuestionAssessment> | undefined;
  if (!practiceReady && options?.allowUnverifiedPractice && !reviewed && status !== 'restricted' && stored.public.prompt.trim()) {
    const { state } = await readQuestionState(read, fact.ref.id);
    if (!state.arithmeticPractice) {
      if (requiresBankPractice(asset)) {
        unverifiedBankContract = tryOr(() => {
          const contract = freezeQuestionAssessment(asset, fact.ref);
          validateBankItem(contract.items[0]!, contract.releaseRef);
          return contract;
        });
        practiceReady = unverifiedBankContract !== undefined;
      } else if (asset.response_schema && asset.assessment_contract) {
        const ref = { id: fact.ref.id, rev: fact.ref.rev };
        unverifiedBankContract = tryOr(() => {
          const contract = freezeQuestionAssessment(asset, ref);
          validateBankItem(contract.items[0]!, contract.releaseRef);
          return contract;
        });
        const sol = questionSolutionFields(asset);
        practiceReady = unverifiedBankContract !== undefined || Boolean(
          sol.answer || sol.rubric || asset.assessment_contract.some(c => c.parameters && typeof c.parameters === 'object'),
        );
      } else {
        const sol = questionSolutionFields(asset);
        practiceReady = Boolean(sol.answer || sol.rubric);
      }
    }
  }
  const verificationStatus: 'verified' | 'unverified_ai' | 'pending' | 'rejected' =
    status === 'release_ready' ? 'verified' : reviewed ? 'rejected' : practiceReady ? 'unverified_ai' : 'pending';
  return {
    public: { ...stored.public, status, ...(practiceReady ? { practiceReady: true } : {}), verificationStatus },
    version: stored.version,
    reviewed,
    unverifiedBankContract,
  };
}

export async function inspectPurposeGrantedBankQuestion(storage: Pick<ReadContext, 'fact'>, teaching: ReadContext, fact: FactSnapshot, pinned?: QuestionRef['rev']) {
  const stored = await inspectStoredBankQuestion(storage, fact, pinned);
  if (!stored) return;
  await checkQuestionTeachingSources(teaching, { basis: await refreshPurposeOnlyTeachingSources(storage, questionAsset(fact.value).basis ?? []) });
  return {
    ...stored,
    public: { ...stored.public, verificationStatus: 'pending' as const },
    reviewed: false,
    unverifiedBankContract: undefined,
  };
}

const isUnavailableFact = (error: unknown) =>
  isFactUnavailableOrDenied(error) || (error instanceof Error &&
    (error.message.includes(' does not allow read purpose ') || error.message.endsWith(' does not exist for this learner')));
const basisChanged = (error: unknown) => error instanceof Error && error.message === '题目来源未授权教学用途或依据已变化。';
const isGrantUnavailable = (error: unknown) => isFactUnavailable(error) || basisChanged(error);

export async function inspectTeachingBankQuestion(
  teaching: ReadContext, storage: Pick<ReadContext, 'fact'>, id: FactId, pinned?: QuestionRef['rev'],
  options?: { readonly allowUnverifiedPractice?: boolean },
): Promise<NonNullable<Awaited<ReturnType<typeof inspectBankQuestion>>> | undefined> {
  const fact = await openFactOrNull(storage, id, { mode: 'following' }, isUnavailableFact);
  if (!fact || fact.type !== assetType || !allowsPurpose(fact.purpose, 'teaching')) return;
  try { return await inspectBankQuestion(teaching, id, pinned, options); }
  catch (error) {
    if (!basisChanged(error) && !isUnavailableFact(error)) throw error;
    return catchUnavailable(() => inspectPurposeGrantedBankQuestion(storage, teaching, fact, pinned), isGrantUnavailable);
  }
}

export async function storedIqdbQuestionView(
  tx: ReadTransaction, { id, purposes, teachingOnly, teachingPurpose }: { id: FactId; purposes: readonly string[]; teachingOnly: boolean; teachingPurpose: string },
) {
  const storage = createCommandReadContext(tx, 'storage');
  const fact = await openFactOrNull(storage, id);
  const stored = fact ? await catchUnavailable(() => inspectStoredBankQuestion(storage, fact), isFactUnavailable) : undefined;
  if (!fact || !stored) return;
  if (!allowsPurpose(purposes, 'teaching')) return teachingOnly ? undefined : { view: stored, teachingAuthorized: false };
  const opened = await catchUnavailable(
    () => inspectPurposeGrantedBankQuestion(storage, createCommandReadContext(tx, teachingPurpose), fact), isGrantUnavailable,
  );
  return opened ? { view: opened, teachingAuthorized: true } : teachingOnly ? undefined : { view: stored, teachingAuthorized: false };
}

export const selectBankQuestions = (input: ReturnType<typeof parseProposal>, questions: readonly { id: FactId; rev: QuestionRef['rev']; title: string; prompt: string }[]) =>
  questions.filter(q => [input.need, ...input.coverage].some(term => mentions(q, term))).slice(0, 20).map(({ id, rev }) => ({ id, rev }));

export function questionSourceMaterialIds(question: FactSnapshot, metadata: FactSnapshot): ReadonlySet<FactId> {
  const [asset, draft] = [questionAsset(question.value), parseQuestionMetaDraft(metadata.value)];
  if (draft.id !== question.ref.id || draft.expectedRev !== question.ref.rev) throw new Error('题目活元信息与题版不匹配。');
  return new Set([...asset.basis ?? [], ...draft.basis].filter(source => source.type === 'activity.textMaterial').map(source => source.id));
}

export function bankProposalView(
  input: ReturnType<typeof parseProposal>, proposalId: string, requested: readonly QuestionRef[],
  selected: readonly NonNullable<Awaited<ReturnType<typeof inspectBankQuestion>>>[],
) {
  const canIssue = (entry: (typeof selected)[number]) => entry.public.status === 'release_ready' || entry.public.practiceReady === true;
  const issue = selected.length > 0 && selected.length === requested.length && selected.every(canIssue);
  const gaps = [
    'duration_unestimated', ...(input.coverage.length ? ['coverage_unconfirmed'] : []), ...(!requested.length ? ['no_matching_question'] : []),
    ...(selected.length !== requested.length ? ['question_unavailable'] : []),
    ...selected.flatMap(({ public: q }) =>
      q.status === 'release_ready' ? [] : q.practiceReady ? ['unverified_ai_question'] : [q.status],
    ),
  ];
  return {
    ...input, proposalId, questionRefs: selected.map(({ public: { id, rev } }) => ({ id, rev })),
    coverage: input.coverage.map(target => ({ target, status: selected.some(({ public: q }) => mentions(q, target)) ? 'mentioned' : 'unconfirmed' })),
    gaps: [...new Set(gaps)], next: issue ? 'issue' : 'review_questions',
  };
}
