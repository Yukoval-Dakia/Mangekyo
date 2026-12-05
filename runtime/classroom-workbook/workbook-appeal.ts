import { bankTextRubric } from '../../modules/activity/workbook-grading-rules.ts';
import { assessWithAgent } from '../../executors/teaching/skills/assessment-skill.ts';
import {
  commandId, createAuthorizedFactReader, derivationId, factId, invalidateFactViewDependents,
  isFactNotFound, isFactUnavailable, isKernelErrorKind, manifestFactInputs, parseManifest,
  readDerivationSlot, readEffectiveDerivation, revalidateManifest, revisionsOnlyChangeGrants,
  stableId,
  type CommandHooks, type CommandRuntimeOptions, type Db, type DbTransaction, type FactId,
  type FactReadOptions, type FactSnapshot, type HostCommandInput, type Manifest, type ManifestInput,
  type ReadTransaction, type Revision,
} from '../../kernel/src/host-api.ts';
import { runEffect } from '../../kernel/src/work/index.ts';
import type { AssessmentResult } from '../../modules/activity/assessment-values.ts';
import { allAssessments } from '../../modules/activity/learning-attempt-read.ts';
import {
  evaluateCodeSandboxCriterion, type CodeSandboxRunner,
} from '../../modules/activity/code-sandbox-assessment.ts';
import {
  evaluateBankCriterion, frozenWorkbookSubmission, isCodeTestSuiteCriterion, isLocalQuestionCriterion,
} from '../../modules/activity/question-assessment.ts';
import { matchingRubricAssessment, scoredFormalOutcome, workbookGradingConstraints } from '../../modules/activity/workbook-assessment-values.ts';
import { readFrozenWorkbookBank } from '../../modules/activity/workbook-bank.ts';
import {
  gradeWorkbook, sharedMaterialWitnesses, mayAssessItem, workbookAssessmentPurpose, workbookAttempt, workbookAttemptType,
  workbookFormalAssessmentType, workbookPaperType, workbookRubricAssessmentType,
  type WorkbookAssessmentVerdict,
} from '../../modules/activity/workbook-values.ts';
import {
  checkQuestionTeachingSources, formatQuestionPromptWithSharedMaterials,
} from '@mangekyo/module-content/facts/asset-contract';
import {
  alignWorkbookAppealGradePurpose, readWorkbookAppealGrade, workbookAppealGradeId,
  workbookAppealGradePurposes,
} from '@mangekyo/module-learner/facts/workbook-appeal-grade';
import {
  appealInput, bindWorkbookReviewWitness, resolveAppealEvaluation, resolveWorkbookAppeal, saveWorkbookSelfEvaluation,
  selfEvaluationInput, submitWorkbookAppeal, workbookGradeAppeal, workbookGradeAppealType,
  workbookReviewId, workbookReviewTarget, workbookSelfEvaluation, workbookSelfEvaluationType,
  type PriorWorkbookAssessment, type WorkbookReviewTarget,
} from '@mangekyo/module-learner/facts/workbook-review-values';
import { createStudioCommandHooks } from '../host-core/command-hooks.ts';
import {
  confirmedEndpointCall, endpointRequestId, openStudioEndpointHost, RequestError, requestError,
  resolveAuthorizedProvider, type RoutePack,
} from '../host-core/endpoint-kit.ts';
import { sameActiveProvider } from '../host-core/harness.ts';
import { studioLearner, studioModule } from '../host-core/identity.ts';
import { isExternalSourceUnconfirmed } from '../../kernel/src/host-api.ts';
import { readWorkbookAssessment } from './workbook-assessment.ts';

export { resolveAppealEvaluation };

const storage = 'storage';
const teaching = 'teaching';
const teachingPending = '试卷、作答或复核依据的教学用途授权未能核实，申诉待复核。';
const revisionPending = '作答版本已变化，原申诉待复核。';
const unavailableMessage = '作答或原题当前不可读取。';
const pendingMessage = '已留档，等待独立复核。';

type FactWitness = Extract<ManifestInput, { kind: 'fact' }>;
type TeachingBasis = {
  facts: FactSnapshot[];
  manifest: Manifest;
  verify: (tx: ReadTransaction) => Promise<void>;
};
type FactRead = { fact(id: FactId, options: FactReadOptions): Promise<FactSnapshot> };
type Score = { earned: number; maximum: number };
type Evaluation = { verdict: WorkbookAssessmentVerdict; score?: Score; feedback: string; model: string };
type Appeal = ReturnType<typeof workbookGradeAppeal>;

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

function appealView(fact: FactSnapshot, appeal: Appeal, attemptRev: number, message = pendingMessage, applies = true) {
  return {
    ...appeal,
    id: fact.ref.id,
    revision: fact.ref.rev,
    stale: appeal.attemptRef.rev !== attemptRev || !applies,
    ...(appeal.status === 'pending' ? { message } : {}),
  };
}

export function openWorkbookAppealHost(
  db: Db,
  hooks: CommandHooks = createStudioCommandHooks(),
  options: { readonly runCodeSandbox?: CodeSandboxRunner } = {},
) {
  const host = openStudioEndpointHost(db, error => (isExternalSourceUnconfirmed(error)
    ? { status: 503, message: '暂时无法核对外部来源，请稍后重试。' }
    : undefined));
  const fail = (status: number, message: string): never => { throw requestError(status, message); };
  const command = async (tx: DbTransaction, bindCommandRead: NonNullable<CommandRuntimeOptions['bindCommandRead']>, input: HostCommandInput) =>
    host.boundHandler([await studioModule('learner')], hooks, tx, { bindCommandRead })(input);

  const parse = <T>(input: () => T): T => {
    try { return input(); }
    catch (error) { return fail(400, error instanceof Error ? error.message : '复查请求无效。'); }
  };

  async function loadAttempt(read: FactRead, paperId: FactId, attemptId: FactId) {
    try {
      const paper = await read.fact(paperId, { mode: 'following' });
      const submitted = await read.fact(attemptId, { mode: 'following' });
      if (paper.type !== workbookPaperType || submitted.type !== workbookAttemptType) return fail(404, unavailableMessage);
      const attempt = workbookAttempt(submitted.value);
      if (attempt.paperId !== paperId) return fail(404, unavailableMessage);
      if (attempt.paperRev !== undefined) await read.fact(paperId, { mode: 'pinned', rev: attempt.paperRev });
      return { attempt, attemptRef: { id: submitted.ref.id, rev: submitted.ref.rev } };
    } catch (error) {
      if (isFactUnavailable(error)) return fail(404, unavailableMessage);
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

  async function readTeachingBasis(
    tx: ReadTransaction,
    maySend: (fact: FactSnapshot) => boolean,
    target: WorkbookReviewTarget,
    prior: PriorWorkbookAssessment,
    renewed: boolean,
    consentedBankReview: boolean,
  ): Promise<TeachingBasis> {
    const facts = new Map<string, FactSnapshot>();
    const inputs = new Map<string, FactWitness>();
    // Assessment consent covers only this paper and submission. Every upstream
    // source still needs teaching access. Keep the resulting grade storage-only.
    const paperPurpose = consentedBankReview ? workbookAssessmentPurpose : teaching;
    const gradePurpose = consentedBankReview ? storage : teaching;
    const read = host.trackingReader(tx, gradePurpose, maySend, (fact, mode) => {
      const key = JSON.stringify([fact.ref.id, fact.ref.rev, mode]);
      facts.set(key, fact);
      inputs.set(key, {
        kind: 'fact', id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch,
        mode: mode === 'pinned' ? 'pinned' : 'following',
      });
    });
    const { attempt, question } = await loadItem(read, target);
    const grantOnly = renewed ? (id: FactId, before: Revision, after: Revision) =>
      revisionsOnlyChangeGrants(tx, id, before, after) : undefined;
    const checkUpstream = async (source: FactSnapshot) => {
      if (source.ref.id === target.paperId || source.ref.id === target.attemptId) return;
      await checkQuestionTeachingSources(read, {
        basis: [{ id: source.ref.id, rev: source.ref.rev, epoch: source.accessEpoch, type: source.type }],
      }, grantOnly);
    };
    if (question.kind === 'bank') await readFrozenWorkbookBank(read, { ...attempt.paper, questions: [question] });
    else await checkQuestionTeachingSources(read, { basis: sharedMaterialWitnesses(question.sharedMaterials) }, grantOnly);
    if (attempt.paper.materialId !== null)
      await checkUpstream(await read.fact(factId(attempt.paper.materialId), { mode: 'following' }));

    const rule = attempt.paper.assessmentRelease?.items.find(entry => entry.itemId === target.itemId);
    const refs = [question.sourceQuestionRef, rule?.promptRef, rule?.workRef, ...(rule?.criteria.map(entry => entry.source.ref) ?? [])];
    for (const ref of refs) {
      if (!ref) continue;
      await checkUpstream(await read.fact(factId(ref.id), { mode: 'pinned', rev: ref.rev }));
    }
    for (const basis of attempt.basis ?? []) {
      const source = await read.fact(basis.id, { mode: 'following' });
      if (source.ref.rev !== basis.rev || source.accessEpoch !== basis.epoch) {
        if (!grantOnly || source.ref.rev <= basis.rev || BigInt(source.accessEpoch) <= BigInt(basis.epoch) ||
            !await grantOnly(basis.id, basis.rev, source.ref.rev)) throw new Error(teachingPending);
        await read.fact(basis.id, { mode: 'pinned', rev: basis.rev });
      }
      await checkUpstream(source);
    }

    let priorWitness: Extract<ManifestInput, { kind: 'slot' }> | undefined;
    if (prior.source !== 'feedback') {
      const id = prior.assessmentId;
      const slot = id && await readDerivationSlot(tx, id);
      const type = prior.source === 'formal' ? workbookFormalAssessmentType : workbookRubricAssessmentType;
      if (!id || !slot || slot.slotType !== type) throw new Error(teachingPending);
      const row = await readEffectiveDerivation(tx, { ...slot, id });
      if (!row) throw new Error(teachingPending);
      const original = parseManifest(row.manifest);
      if ((await revalidateManifest(tx, original, paperPurpose)).kind !== 'valid') throw new Error(teachingPending);
      const witnesses = await manifestFactInputs(tx, original.inputs);
      if (![target.paperId, target.attemptId].every(wid => witnesses.some(witness => witness.id === wid)))
        throw new Error(teachingPending);
      for (const witness of witnesses) {
        const source = await read.fact(witness.id, witness.mode === 'following' ? { mode: 'following' } : { mode: 'pinned', rev: witness.rev as Revision });
        if (source.ref.rev !== witness.rev || source.accessEpoch !== witness.accessEpoch) throw new Error(teachingPending);
        await checkUpstream(source);
      }
      priorWitness = { kind: 'slot', ...slot, derivationId: id, mode: 'pinned' };
    }

    const manifest = parseManifest({
      version: 1, learner: tx.learner, purpose: gradePurpose,
      gatherTick: await host.clock(tx), inputs: [...inputs.values()],
    });
    const verify = async (inner: ReadTransaction) => {
      const reader = createAuthorizedFactReader(inner, teaching, maySend);
      const paperReader = consentedBankReview ? createAuthorizedFactReader(inner, paperPurpose, maySend) : reader;
      for (const witness of inputs.values()) {
        const own = witness.id === target.paperId || witness.id === target.attemptId;
        await (own ? paperReader : reader).reopen(witness);
      }
      if (priorWitness && (await revalidateManifest(inner, { ...manifest, purpose: paperPurpose, inputs: [priorWitness] })).kind !== 'valid')
        throw new Error(teachingPending);
    };
    await verify(tx);
    return { facts: [...facts.values()], manifest, verify };
  }

  async function originalAssessment(tx: ReadTransaction, input: WorkbookReviewTarget, item: Awaited<ReturnType<typeof loadItem>>) {
    const { attempt, question, attemptRef, feedback } = item;
    const release = attempt.paper.assessmentRelease;
    if (release) {
      const formal = await readWorkbookAssessment(tx, release, attemptRef);
      const formalResult = 'result' in formal ? formal.result : undefined;
      const formalDerivationId = 'derivationId' in formal ? formal.derivationId : undefined;
      const outcomes = formalResult?.outcomes.filter(entry => entry.itemId === input.itemId) ?? [];
      if (outcomes.length && formalDerivationId) {
        const score = scoredFormalOutcome(attempt.paper, input.itemId, outcomes);
        const verdict = score ? score.earned === score.maximum ? 'correct' : score.earned > 0 ? 'partial' : 'incorrect' : 'pending';
        return {
          attemptRef, source: 'formal', verdict, ...(score ? { score } : {}), feedback: evidenceText(outcomes),
          assessmentId: derivationId(formalDerivationId), releaseRef: release.releaseRef,
        } satisfies PriorWorkbookAssessment;
      }
    }
    if (question.kind === 'rubric') {
      const grades = (await allAssessments(tx, input.paperId)).get(input.attemptId);
      const grade = grades?.find(entry => matchingRubricAssessment(attempt, question, entry, input.attemptId));
      if (grade) return {
        attemptRef, source: 'rubric', verdict: grade.verdict, feedback: grade.feedback,
        assessmentId: derivationId(grade.id), ...(grade.score ? { score: grade.score } : {}),
      } satisfies PriorWorkbookAssessment;
    }
    return { attemptRef, source: 'feedback', verdict: feedback.result, feedback: feedback.explanation ?? '' } satisfies PriorWorkbookAssessment;
  }

  async function localEvaluation(item: Awaited<ReturnType<typeof loadItem>>): Promise<Evaluation | undefined> {
    const { attempt, attemptRef, question, feedback } = item;
    const release = attempt.paper.assessmentRelease;
    const rule = release?.items.find(entry => entry.itemId === question.id);
    if (question.kind === 'bank' && release && rule && rule.criteria.every(isLocalQuestionCriterion)) {
      const submission = frozenWorkbookSubmission(release, attemptRef, attempt.answers, attempt.questionAttachments);
      if (rule.criteria.some(isCodeTestSuiteCriterion)) {
        if (!options.runCodeSandbox) {
          return { verdict: 'pending', feedback: '当前未配置代码沙箱，暂无法按原规则重新运行测试。', model: 'code-sandbox' };
        }
        const outcomes = [];
        for (const criterion of rule.criteria) {
          outcomes.push(
            isCodeTestSuiteCriterion(criterion)
              ? await evaluateCodeSandboxCriterion(rule, criterion, submission, options.runCodeSandbox)
              : evaluateBankCriterion(rule, criterion, submission),
          );
        }
        const score = scoredFormalOutcome(attempt.paper, question.id, outcomes);
        if (!score) return { verdict: 'pending', feedback: '代码沙箱重跑未产出完整可核验得分。', model: 'code-sandbox' };
        const verdict = score.earned === score.maximum ? 'correct' : score.earned > 0 ? 'partial' : 'incorrect';
        return { verdict, score, model: 'code-sandbox', feedback: '已按原卷冻结代码测试套件重新在沙箱运行，得分 ' + score.earned + ' / ' + score.maximum + '。' };
      }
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

  async function evaluateAppeal(params: {
    id: FactId;
    rev: number;
    input: { question: string; rubric: string; answer: string; appeal: { reason: string; prior: PriorWorkbookAssessment } };
    openTeaching: (tx: ReadTransaction, maySend: (fact: FactSnapshot) => boolean) => Promise<TeachingBasis | { pending: string }>;
    local?: Evaluation;
  }): Promise<(Evaluation & { verify?: TeachingBasis['verify']; basis?: Manifest }) | { pending: string }> {
    const { id, rev, input, openTeaching, local } = params;
    if (local?.model === 'code-sandbox') return local;
    const route = await resolveAuthorizedProvider({ task: 'assessment', background: true });
    if (!route) return { pending: '尚无可用且获准的评阅模型，申诉待复核。' };
    if (local) return local;
    const basis = await host.snapshot(tx => openTeaching(tx, route.maySend));
    if ('pending' in basis) return basis;
    const authorize = async (tx: ReadTransaction) => {
      await basis.verify(tx);
      const live = await resolveAuthorizedProvider({ task: 'assessment', background: true });
      if (
        !live ||
        live.workspaceRevision !== route.workspaceRevision ||
        !sameActiveProvider(live.provider, route.provider) ||
        live.provider.apiKey !== route.provider.apiKey
      ) {
        throw new RequestError(409, '评阅模型或授权已变化，申诉待复核。');
      }
    };
    const result = await assessWithAgent(input, {
      provider: route.provider,
      requireDispatch: true,
      async runEffect(step, invoke) {
        const effect = await runEffect(
          db,
          {
            learner: studioLearner,
            ownerKind: 'session',
            ownerId: id,
            stepKey: `${rev}:${route.workspaceRevision}:${step.index}`,
            label: 'workbook-grade-appeal',
            input: { ...step },
          },
          (effectId, check) => invoke(effectId, async send => {
            const value = await confirmedEndpointCall(db, check, basis.facts, route.maySend, send, {}, studioLearner, 'teaching', authorize);
            if (value === undefined) throw new RequestError(502, '评阅模型未返回结果。');
            return value;
          }),
          authorize,
          { manifest: basis.manifest },
        );
        if (effect.kind !== 'done' || typeof effect.result !== 'string') throw new RequestError(503, '复核回执待核对。');
        return effect.result;
      },
    }).catch(error => ({ pending: error instanceof RequestError ? error.message : '本次未取得可核对的模型评阅，申诉待复核。' }));
    return 'pending' in result ? result : { ...result, model: result.reportedModel ?? route.provider.model, verify: basis.verify, basis: basis.manifest };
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
        if (fact?.type === workbookGradeAppealType) {
          const appeal = workbookGradeAppeal(fact.value);
          const applies = appeal.status === 'pending' || Boolean(await readWorkbookAppealGrade(read, ids.paperId, attemptRef, question.id));
          appeals.push([question.id, appealView(fact, appeal, attemptRef.rev, undefined, applies)]);
        }
      }
      return { selfEvaluations: Object.fromEntries(selfEvaluations), appeals: Object.fromEntries(appeals) };
    });
  }

  async function reevaluate(target: WorkbookReviewTarget, watermark: string, expectedReason?: string) {
    const id = workbookReviewId(workbookGradeAppealType, target);
    const gathered = await host.lockedTx(async tx => {
      await host.assertDeletionWatermark(tx, watermark);
      const storageRead = host.read(tx, storage);
      const existing = await optionalFact(storageRead, id);
      if (!existing || existing.type !== workbookGradeAppealType) return fail(404, '找不到该题的申诉。');
      const previous = workbookGradeAppeal(existing.value);
      const liveItem = await loadItem(storageRead, target);
      const applies = previous.attemptRef.rev === liveItem.attemptRef.rev &&
        previous.status === 'resolved' && Boolean(await readWorkbookAppealGrade(storageRead, target.paperId, liveItem.attemptRef, target.itemId));
      if (previous.status === 'resolved') {
        if (applies || previous.attemptRef.rev !== liveItem.attemptRef.rev || expectedReason !== undefined)
          return { view: appealView(existing, previous, liveItem.attemptRef.rev, undefined, applies) };
        const prior = await originalAssessment(tx, target, liveItem);
        await command(tx, (_tx, _request, base) => bindWorkbookReviewWitness(base, {
          ...target, attemptRef: liveItem.attemptRef, now: new Date().toISOString(), prior,
        }), {
          type: submitWorkbookAppeal, purpose: storage, deletionWatermark: watermark,
          id: commandId(stableId(submitWorkbookAppeal, id, String(existing.ref.rev))), input: { ...target, reason: previous.reason },
        });
      }
      const inputs = new Map<string, FactWitness>();
      const read = host.trackingReader(tx, storage, () => true, (fact, mode) => {
        inputs.set(JSON.stringify([fact.ref.id, mode, fact.ref.rev]), {
          kind: 'fact', id: fact.ref.id, rev: fact.ref.rev,
          mode: mode === 'pinned' ? 'pinned' : 'following', accessEpoch: fact.accessEpoch,
        });
      });
      const item = await loadItem(read, target);
      const fact = await optionalFact(read, id);
      if (!fact || fact.type !== workbookGradeAppealType) return fail(404, '找不到该题的申诉。');
      const appeal = workbookGradeAppeal(fact.value);
      const manifest = parseManifest({
        version: 1, learner: tx.learner, purpose: storage,
        gatherTick: await host.clock(tx), inputs: [...inputs.values()],
      });
      return { item, fact, appeal, manifest };
    });

    if ('view' in gathered) return gathered.view;
    const { item, fact, appeal, manifest } = gathered;
    const current = (message?: string) => appealView(fact, appeal, item.attemptRef.rev, message);
    if (expectedReason !== undefined && appeal.reason !== expectedReason) return current();

    const verifyArchive = async (tx: ReadTransaction) => {
      await host.assertDeletionWatermark(tx, watermark);
      if ((await revalidateManifest(tx, manifest)).kind !== 'valid') fail(409, '复核依据已变化，请重新打开作答。');
    };
    const openTeaching = async (tx: ReadTransaction, maySend: (f: FactSnapshot) => boolean): Promise<TeachingBasis | { pending: string }> => {
      try {
        const renewed = appeal.history.some(entry => entry.status === 'resolved' && entry.attemptRef.rev === appeal.attemptRef.rev);
        const consentedBankReview = item.question.kind === 'bank' && mayAssessItem(item.attempt.assessmentConsent, item.question.id) &&
          appeal.priorAssessmentSnapshot.source === 'formal';
        const basis = await readTeachingBasis(tx, maySend, target, appeal.priorAssessmentSnapshot, renewed, consentedBankReview);
        if (appeal.attemptRef.rev !== item.attemptRef.rev) return { pending: revisionPending };
        return {
          ...basis,
          async verify(inner) {
            await verifyArchive(inner);
            try { await basis.verify(inner); }
            catch { fail(409, teachingPending); }
          },
        };
      } catch {
        return { pending: teachingPending };
      }
    };

    const { question, feedback, attempt } = item;
    if (question.kind === 'exact' && question.selfCheck)
      return current('原卷只提供自查参考，当前缺少正式评分规则，申诉待复核。');
    const local = await localEvaluation(item);
    if (!local && question.kind === 'bank' && !mayAssessItem(attempt.assessmentConsent, question.id))
      return current('本题缺少外发评阅授权，申诉待复核。');
    if (local && appeal.attemptRef.rev !== item.attemptRef.rev) return current(revisionPending);
    const rule = attempt.paper.assessmentRelease?.items.find(entry => entry.itemId === target.itemId);
    if (!local && (feedback.answer === null || attempt.questionAttachments?.[target.itemId]?.length))
      return current('现有作答需按原卷核对附件或缺失证据，申诉待复核。');
    const maximum = rule?.criteria.reduce((sum, criterion) => sum + (criterion.maximum ?? 0), 0) ?? appeal.priorAssessmentSnapshot.score?.maximum;
    const bankRubric = question.kind === 'bank' && rule ? bankTextRubric(rule) : undefined;
    const rubric = question.kind === 'rubric' ? question.rubric : bankRubric ?? JSON.stringify(rule?.criteria ?? feedback.expected);
    const answer = String(feedback.answer ?? '');
    const prompt = formatQuestionPromptWithSharedMaterials(question);
    const input = {
      question: prompt,
      answer,
      ...((question.kind === 'rubric' || bankRubric) && rule ? workbookGradingConstraints(rule.criteria, prompt) : {}),
      rubric: maximum ? '总分 ' + maximum + ' 分\n' + rubric : rubric,
      appeal: { reason: appeal.reason, prior: appeal.priorAssessmentSnapshot },
    };
    if (!local && Math.max(input.question.length, input.answer.length, input.rubric.length) > 16_000)
      return current('原卷复核材料超出当前评阅容量，申诉待复核。');
    const result = await evaluateAppeal({ id, rev: fact.ref.rev, input, openTeaching, ...(local ? { local } : {}) });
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
      if (result.verify) {
        try { await result.verify(tx); }
        catch { return current(teachingPending); }
      } else {
        await verifyArchive(tx);
      }
      const localBasis = local ? await openTeaching(tx, () => true) : undefined;
      const assessmentBasis = result.basis ?? (localBasis && !('pending' in localBasis) ? localBasis.manifest
        : { ...manifest, inputs: manifest.inputs.filter(inp => inp.kind !== 'fact' || inp.id !== id) });
      const now = new Date().toISOString();
      const resolution = resolveAppealEvaluation(appeal.priorAssessmentSnapshot, { ...result, verdict }, now);
      await command(tx, (_tx, _request, base) =>
        bindWorkbookReviewWitness(base, { ...target, attemptRef: item.attemptRef, now, resolution, assessmentBasis }), {
        type: resolveWorkbookAppeal, purpose: storage, deletionWatermark: watermark,
        id: commandId(stableId(resolveWorkbookAppeal, id, String(fact.ref.rev))), input: { ...target, expectedRev: fact.ref.rev },
      });
      const grade = await read.fact(workbookAppealGradeId(target, item.attemptRef.rev), { mode: 'following' });
      const gradePurposes = workbookAppealGradePurposes(assessmentBasis);
      if (gradePurposes.length !== grade.purpose.length || gradePurposes.some(use => !grade.purpose.includes(use))) {
        await command(tx, (_tx, _request, base) => bindWorkbookReviewWitness(base, {
          ...target, attemptRef: item.attemptRef, now, resolution,
        }), {
          type: alignWorkbookAppealGradePurpose, purpose: storage, deletionWatermark: watermark,
          id: commandId(stableId(alignWorkbookAppealGradePurpose, id, String(fact.ref.rev))), input: target,
        });
      }
      await invalidateFactViewDependents(
        tx, await host.clock(tx), item.attemptRef,
        [workbookRubricAssessmentType, workbookFormalAssessmentType], appeal.priorAssessmentSnapshot.assessmentId,
      );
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
      const applies = appeal.status === 'pending' || Boolean(await readWorkbookAppealGrade(read, input.paperId, item.attemptRef, input.itemId));
      return appealView(fact, appeal, item.attemptRef.rev, undefined, applies);
    });
    if ('reason' in input && body.evaluateNow !== false) return reevaluate(input, watermark, input.reason);
    return saved;
  }

  return {
    get,
    write,
    reevaluate: (paperId: string, attemptId: string, itemId: string, watermark: string) =>
      reevaluate(parse(() => workbookReviewTarget({ paperId, attemptId, itemId })), watermark),
  };
}

export function workbookAppealRoutePack(
  db: Db,
  hooks?: CommandHooks,
  options: { readonly runCodeSandbox?: CodeSandboxRunner } = {},
): RoutePack {
  const reviews = openWorkbookAppealHost(db, hooks, options);
  return kit => {
    const path = '/api/papers/:ulid/attempts/:ulid';
    kit.get(path + '/review-actions', ([p, a]) => reviews.get(p!, a!));
    kit.offline(path + '/self-evaluations', (raw, wm, [p, a]) => reviews.write(p!, a!, raw, endpointRequestId(raw), wm, 'self'));
    kit.offline(path + '/appeals', (raw, wm, [p, a]) => reviews.write(p!, a!, raw, endpointRequestId(raw), wm, 'appeal'));
    kit.offline(path + '/appeals/:item/reevaluate', (_, wm, [p, a, item]) => reviews.reevaluate(p!, a!, item!, wm));
  };
}
