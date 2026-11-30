import {
  commandId, createAuthorizedFactReader, derivationId, factId, isFactNotFound, isFactUnavailable, isKernelErrorKind, parseManifest,
  revalidateManifest, stableId, type CommandRuntimeOptions, type DbTransaction, type FactId, type FactReadOptions, type FactSnapshot, type HostCommandInput, type LearnerHost, type Manifest,
  type ManifestInput, type ReadTransaction,
} from '@mangekyo/kernel';
import type { AssessmentRelease, AssessmentRevisionRef } from '@mangekyo/module-content/facts/assessment';
import { formatQuestionPromptWithSharedMaterials } from '@mangekyo/module-content/facts/asset-contract';
import type { AssessmentResult } from '@mangekyo/module-activity/facts/assessment-values';
import { allAssessments } from '@mangekyo/module-activity/facts/learning-attempt-read';
import { evaluateBankCriterion, frozenWorkbookSubmission, isCodeTestSuiteCriterion, isLocalQuestionCriterion } from '@mangekyo/module-activity/facts/question-assessment';
import { matchingRubricAssessment, scoredFormalOutcome } from '@mangekyo/module-activity/facts/workbook-assessment-values';
import { readFrozenWorkbookBank } from '@mangekyo/module-activity/facts/workbook-bank';
import {
  gradeWorkbook, workbookAttempt, workbookAttemptType, workbookPaperType, WorkbookSourceMismatch,
  type WorkbookAssessmentVerdict,
} from '@mangekyo/module-activity/facts/workbook-values';
import {
  appealInput, bindWorkbookReviewWitness, resolveWorkbookAppeal, saveWorkbookSelfEvaluation, selfEvaluationInput,
  submitWorkbookAppeal, workbookGradeAppeal, workbookGradeAppealType, workbookReviewId, workbookReviewTarget,
  workbookSelfEvaluation, workbookSelfEvaluationType, type PriorWorkbookAssessment, type WorkbookAppealResolution,
  type WorkbookReviewTarget,
} from '@mangekyo/module-learner/facts/workbook-review-values';

const storage = 'storage';
const unavailableMessage = '作答或原题当前不可读取。';
const pendingMessage = '已留档，等待独立复核。';
type FactRead = { fact(id: FactId, options: FactReadOptions): Promise<FactSnapshot> };
type Score = { earned: number; maximum: number };
type Evaluation = { verdict: WorkbookAssessmentVerdict; score?: Score; feedback: string; model: string };
type SettledEvaluation = Evaluation & { verdict: Exclude<WorkbookAssessmentVerdict, 'pending'> };
type Appeal = ReturnType<typeof workbookGradeAppeal>;
type FormalView = { derivationId?: string; result?: AssessmentResult };
type RunnerInput = {
  id: FactId;
  rev: number;
  watermark: string;
  input: { question: string; rubric: string; answer: string; appeal: { reason: string; prior: PriorWorkbookAssessment } };
  verify: (tx: ReadTransaction, maySend: (fact: FactSnapshot) => boolean) => Promise<void>;
  facts: FactSnapshot[];
  manifest: Manifest;
  local?: Evaluation;
};
type Ports = {
  host: Pick<LearnerHost, 'snapshot' | 'lockedTx' | 'read' | 'trackingReader' | 'clock'>;
  command: (tx: DbTransaction, bindCommandRead: NonNullable<CommandRuntimeOptions['bindCommandRead']>, input: HostCommandInput) => Promise<unknown>;
  checkWatermark: (tx: ReadTransaction, watermark: string) => Promise<void>;
  fail: (status: number, message: string) => never;
  readFormal: (tx: ReadTransaction, release: AssessmentRelease, ref: AssessmentRevisionRef) => Promise<FormalView>;
  evaluate: (input: RunnerInput) => Promise<Evaluation | { pending: string }>;
};

export function resolveAppealEvaluation(prior: PriorWorkbookAssessment, evaluation: SettledEvaluation, resolvedAt: string): WorkbookAppealResolution {
  const sameVerdict = prior.verdict === evaluation.verdict;
  const sameScore = prior.score === undefined ||
    (prior.score.earned === evaluation.score?.earned && prior.score.maximum === evaluation.score?.maximum);
  const outcome = sameVerdict && sameScore ? 'upheld'
    : sameVerdict || evaluation.verdict === 'partial' ? 'partially_upheld' : 'overturned';
  const explanation = outcome === 'upheld' ? '独立复核与原判一致。'
    : outcome === 'partially_upheld' ? '独立复核调整了部分得分或判定。' : '独立复核得出不同判定。';
  return { outcome, verdict: evaluation.verdict, rationale: explanation + evaluation.feedback, model: evaluation.model,
    resolvedAt, ...(evaluation.score ? { score: evaluation.score } : {}) };
}

function evidenceText(outcomes: AssessmentResult['outcomes']) {
  return outcomes.map(entry => 'feedback' in entry ? entry.feedback : 'reason' in entry ? entry.reason : undefined)
    .filter(Boolean).join('\n');
}

async function optionalFact(read: FactRead, id: FactId) {
  try { return await read.fact(id, { mode: 'following' }); }
  catch (error) {
    if (isFactNotFound(error)) return null;
    throw error;
  }
}

function appealView(fact: FactSnapshot, appeal: Appeal, attemptRev: number, message = pendingMessage) {
  return {
    ...appeal, id: fact.ref.id, revision: fact.ref.rev, stale: appeal.attemptRef.rev !== attemptRev,
    ...(appeal.status === 'pending' ? { message } : {}),
  };
}

export function openWorkbookAppealHost({ host, command, checkWatermark, fail, readFormal, evaluate }: Ports) {
  const parse = <T>(input: () => T): T => {
    try { return input(); }
    catch (error) { return fail(400, error instanceof Error ? error.message : '复查请求无效。'); }
  };

  async function loadAttempt(read: FactRead, paperId: FactId, attemptId: FactId) {
    try {
      const [paper, submitted] = await Promise.all([
        read.fact(paperId, { mode: 'following' }), read.fact(attemptId, { mode: 'following' }),
      ]);
      if (paper.type !== workbookPaperType || submitted.type !== workbookAttemptType) return fail(404, unavailableMessage);
      const attempt = workbookAttempt(submitted.value);
      if (attempt.paperId !== paperId) return fail(404, unavailableMessage);
      if (attempt.paperRev !== undefined) await read.fact(paperId, { mode: 'pinned', rev: attempt.paperRev });
      await readFrozenWorkbookBank(read, attempt.paper);
      return { attempt, attemptRef: { id: submitted.ref.id, rev: submitted.ref.rev } };
    } catch (error) {
      if (isFactUnavailable(error) || error instanceof WorkbookSourceMismatch) return fail(404, unavailableMessage);
      throw error;
    }
  }

  async function loadItem(read: FactRead, target: WorkbookReviewTarget) {
    const { attempt, attemptRef } = await loadAttempt(read, target.paperId, target.attemptId);
    const question = attempt.paper.questions.find(entry => entry.id === target.itemId);
    const feedback = attempt.feedback.find(entry => entry.questionId === target.itemId);
    if (!question || !feedback) return fail(404, '找不到这次作答的该题。');
    return { attempt, attemptRef, question, feedback };
  }

  async function originalAssessment(tx: ReadTransaction, input: WorkbookReviewTarget, item: Awaited<ReturnType<typeof loadItem>>) {
    const { attempt, question, attemptRef, feedback } = item;
    const release = attempt.paper.assessmentRelease;
    if (release) {
      const formal = await readFormal(tx, release, attemptRef);
      const outcomes = formal.result?.outcomes.filter(entry => entry.itemId === input.itemId) ?? [];
      if (outcomes.length && formal.derivationId) {
        const score = scoredFormalOutcome(attempt.paper, input.itemId, outcomes);
        const verdict = score ? score.earned === score.maximum ? 'correct' : score.earned > 0 ? 'partial' : 'incorrect' : 'pending';
        return { attemptRef, source: 'formal', verdict, ...(score ? { score } : {}), feedback: evidenceText(outcomes),
          assessmentId: derivationId(formal.derivationId), releaseRef: release.releaseRef } satisfies PriorWorkbookAssessment;
      }
    }
    if (question.kind === 'rubric') {
      const grades = (await allAssessments(tx, input.paperId)).get(input.attemptId);
      const grade = grades?.find(entry => matchingRubricAssessment(attempt, question, entry, input.attemptId));
      if (grade) return { attemptRef, source: 'rubric', verdict: grade.verdict, feedback: grade.feedback,
        assessmentId: derivationId(grade.id), ...(grade.score ? { score: grade.score } : {}) } satisfies PriorWorkbookAssessment;
    }
    return { attemptRef, source: 'feedback', verdict: feedback.result, feedback: feedback.explanation ?? '' } satisfies PriorWorkbookAssessment;
  }

  function localEvaluation(item: Awaited<ReturnType<typeof loadItem>>): Evaluation | undefined {
    const { attempt, attemptRef, question, feedback } = item;
    const release = attempt.paper.assessmentRelease;
    const rule = release?.items.find(entry => entry.itemId === question.id);
    if (question.kind === 'bank' && release && rule && rule.criteria.every(isLocalQuestionCriterion)) {
      if (rule.criteria.some(isCodeTestSuiteCriterion)) return { verdict: 'pending', feedback: '待按原规则重新运行代码沙箱。', model: 'code-sandbox' };
      const submission = frozenWorkbookSubmission(release, attemptRef, attempt.answers, attempt.questionAttachments);
      const outcomes = rule.criteria.map(criterion => evaluateBankCriterion(rule, criterion, submission));
      const score = scoredFormalOutcome(attempt.paper, question.id, outcomes);
      if (!score) return { verdict: 'pending', feedback: '冻结评分标准所需的作答证据仍不足。', model: 'frozen-bank-rules' };
      const verdict = score.earned === score.maximum ? 'correct' : score.earned > 0 ? 'partial' : 'incorrect';
      return { verdict, score, model: 'frozen-bank-rules', feedback: '按原卷冻结规则逐项重新核验，得分 ' + score.earned + ' / ' + score.maximum + '。' };
    }
    if (feedback.answer === null || question.kind === 'rubric' || question.kind === 'bank' ||
        (question.kind === 'exact' && question.selfCheck)) return;
    const checked = gradeWorkbook({ ...attempt.paper, questions: [question] }, { [question.id]: String(feedback.answer) }).feedback[0];
    if (checked?.result !== 'correct' && checked?.result !== 'incorrect') return;
    return { verdict: checked.result, feedback: '已按交卷时冻结的参考答案和容差重新核对实际作答。', model: 'frozen-workbook-rules' };
  }

  async function get(paperId: string, attemptId: string) {
    return host.snapshot(async tx => {
      const read = host.read(tx, storage);
      const ids = { paperId: factId(paperId), attemptId: factId(attemptId) };
      const { attempt, attemptRef } = await loadAttempt(read, ids.paperId, ids.attemptId);
      const selfEvaluations = [];
      const appeals = [];
      for (const question of attempt.paper.questions) {
        const target = { ...ids, itemId: question.id };
        const self = await optionalFact(read, workbookReviewId(workbookSelfEvaluationType, target));
        if (self?.type === workbookSelfEvaluationType) selfEvaluations.push([question.id, workbookSelfEvaluation(self.value)]);
        const fact = await optionalFact(read, workbookReviewId(workbookGradeAppealType, target));
        if (fact?.type === workbookGradeAppealType)
          appeals.push([question.id, appealView(fact, workbookGradeAppeal(fact.value), attemptRef.rev)]);
      }
      return { selfEvaluations: Object.fromEntries(selfEvaluations), appeals: Object.fromEntries(appeals) };
    });
  }

  async function reevaluate(target: WorkbookReviewTarget, watermark: string, expectedReason?: string) {
    const id = workbookReviewId(workbookGradeAppealType, target);
    const gathered = await host.snapshot(async tx => {
      await checkWatermark(tx, watermark);
      const facts = new Map<string, FactSnapshot>();
      const inputs = new Map<string, ManifestInput>();
      const read = host.trackingReader(tx, storage, () => true, (fact, mode) => {
        facts.set(fact.ref.id, fact);
        inputs.set(JSON.stringify([fact.ref.id, mode, fact.ref.rev]), { kind: 'fact', id: fact.ref.id,
          rev: fact.ref.rev, mode: mode === 'pinned' ? 'pinned' : 'following', accessEpoch: fact.accessEpoch });
      });
      const item = await loadItem(read, target);
      const fact = await optionalFact(read, id);
      if (!fact || fact.type !== workbookGradeAppealType) return fail(404, '找不到该题的申诉。');
      const appeal = workbookGradeAppeal(fact.value);
      const manifest = parseManifest({ version: 1, learner: tx.learner, purpose: storage,
        gatherTick: await host.clock(tx), inputs: [...inputs.values()] });
      return { item, fact, appeal, manifest, facts: [...facts.values()] };
    });

    const { item, fact, appeal, manifest, facts } = gathered;
    const current = (message?: string) => appealView(fact, appeal, item.attemptRef.rev, message);
    if (appeal.status === 'resolved' || appeal.attemptRef.rev !== item.attemptRef.rev ||
        (expectedReason !== undefined && appeal.reason !== expectedReason)) return current();

    const verify = async (tx: ReadTransaction, maySend: (fact: FactSnapshot) => boolean) => {
      if ((await revalidateManifest(tx, manifest)).kind !== 'valid') fail(409, '复核依据已变化，请重新打开作答。');
      await loadItem(createAuthorizedFactReader(tx, storage, maySend), target);
    };

    const { question, feedback, attempt } = item;
    if (question.kind === 'exact' && question.selfCheck)
      return current('原卷只提供自查参考，当前缺少正式评分规则，申诉待复核。');
    const local = localEvaluation(item);
    const rule = attempt.paper.assessmentRelease?.items.find(entry => entry.itemId === target.itemId);
    if (!local && (feedback.answer === null || attempt.questionAttachments?.[target.itemId]?.length))
      return current('现有作答需按原卷核对附件或缺失证据，申诉待复核。');
    const maximum = rule?.criteria.reduce((sum, criterion) => sum + (criterion.maximum ?? 0), 0) ?? appeal.priorAssessmentSnapshot.score?.maximum;
    const rubric = question.kind === 'rubric' ? question.rubric
      : rule ? JSON.stringify(rule.criteria) : JSON.stringify(feedback.expected);
    const answer = String(feedback.answer ?? '');
    const prompt = formatQuestionPromptWithSharedMaterials(question);
    const input = { question: prompt, answer, rubric: maximum ? '总分 ' + maximum + ' 分\n' + rubric : rubric,
      appeal: { reason: appeal.reason, prior: appeal.priorAssessmentSnapshot } };
    if (!local && Math.max(input.question.length, input.answer.length, input.rubric.length) > 16_000)
      return current('原卷复核材料超出当前评阅容量，申诉待复核。');
    const result = await evaluate({ id, rev: fact.ref.rev, watermark, input, verify, facts, manifest, ...(local ? { local } : {}) });
    if ('pending' in result) return current(result.pending);
    const { verdict } = result;
    if (verdict === 'pending' || (maximum && result.score?.maximum !== maximum))
      return current(verdict === 'pending' ? result.feedback : '复核得分与原卷评分规则无法核对，申诉待复核。');

    return host.lockedTx(async tx => {
      const read = host.read(tx, storage);
      const latest = await optionalFact(read, id);
      if (!latest || latest.type !== workbookGradeAppealType) return fail(404, '找不到该题的申诉。');
      if (latest.ref.rev !== fact.ref.rev) {
        const live = await loadItem(read, target);
        return appealView(latest, workbookGradeAppeal(latest.value), live.attemptRef.rev);
      }
      await verify(tx, () => true);
      const now = new Date().toISOString();
      const resolution = resolveAppealEvaluation(appeal.priorAssessmentSnapshot, { ...result, verdict }, now);
      await command(tx, (_tx, _request, base) =>
        bindWorkbookReviewWitness(base, { ...target, attemptRef: item.attemptRef, now, resolution }), {
        type: resolveWorkbookAppeal, purpose: storage, deletionWatermark: watermark,
        id: commandId(stableId(resolveWorkbookAppeal, id, String(fact.ref.rev))), input: { ...target, expectedRev: fact.ref.rev },
      });
      const resolved = await read.fact(id, { mode: 'following' });
      return appealView(resolved, workbookGradeAppeal(resolved.value), item.attemptRef.rev);
    });
  }

  async function write(paperId: string, attemptId: string, body: Record<string, unknown>, requestId: string, watermark: string, action: 'self' | 'appeal') {
    const raw = { ...body, paperId, attemptId };
    const input = parse(() => action === 'self' ? selfEvaluationInput(raw) : appealInput(raw));
    const type = action === 'self' ? saveWorkbookSelfEvaluation : submitWorkbookAppeal;
    const id = workbookReviewId(action === 'self' ? workbookSelfEvaluationType : workbookGradeAppealType, input);
    if (action === 'appeal' && body.evaluateNow !== undefined && typeof body.evaluateNow !== 'boolean')
      fail(400, '复核选项无效。');
    const saved = await host.lockedTx(async tx => {
      const read = host.read(tx, storage);
      const item = await loadItem(read, input);
      const prior = action === 'appeal' ? await originalAssessment(tx, input, item) : undefined;
      try {
        await command(tx, (_tx, _request, base) => bindWorkbookReviewWitness(base, {
          ...input, attemptRef: item.attemptRef, now: new Date().toISOString(), ...(prior ? { prior } : {}),
        }), { type, purpose: storage, input, requestId, deletionWatermark: watermark });
      } catch (error) {
        if (isKernelErrorKind(error, 'duplicate_command')) fail(409, '请求标识已用于另一份复查记录。');
        throw error;
      }
      const fact = await read.fact(id, { mode: 'following' });
      if (action === 'self') return workbookSelfEvaluation(fact.value);
      const appeal = workbookGradeAppeal(fact.value);
      if ('reason' in input && appeal.reason !== input.reason) return fail(409, '这题的申诉理由已留档。');
      return appealView(fact, appeal, item.attemptRef.rev);
    });
    if ('reason' in input && body.evaluateNow !== false) return reevaluate(input, watermark, input.reason);
    return saved;
  }

  return { get, write, reevaluate: (paperId: string, attemptId: string, itemId: string, watermark: string) =>
    reevaluate(parse(() => workbookReviewTarget({ paperId, attemptId, itemId })), watermark) };
}
