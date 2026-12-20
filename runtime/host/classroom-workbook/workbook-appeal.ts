import {
  checkQuestionTeachingSources, formatQuestionPromptWithSharedMaterials, questionAsset, questionSolutionFields,
} from '@mangekyo/module-content/views/asset-contract';
import { publicSandboxCriterion } from '@mangekyo/module-activity/views/code-sandbox-assessment';
import {
  alignWorkbookAppealGradePurpose, readWorkbookAppealGrade, workbookAppealGradeId, workbookAppealGradePurposes,
} from '@mangekyo/module-learner/views/workbook-appeal-grade';
import appealFact from '@mangekyo/module-learner/facts/workbook-grade-appeal';
import evaluationFact from '@mangekyo/module-learner/facts/workbook-self-evaluation';
import * as rev from '@mangekyo/module-learner/views/workbook-review-values';
import * as revEval from '@mangekyo/module-learner/views/workbook-appeal-evaluation';
import { assessWithAgent } from '@mangekyo/teaching/skills/assessment-skill';
import * as k from '@mangekyo/kernel/host-api';
import type { LoadedModule } from '@mangekyo/kernel/host-api';
import type { HostCommandInput } from '../core/learner-host.ts';
import { runEffect } from '@mangekyo/kernel/host-api';
import type { AssessmentResult } from '@mangekyo/module-activity/views/assessment-values';
import { evaluateCodeSandboxCriterion, type CodeSandboxRunner } from './workbook-code-sandbox.ts';
import { allAssessments } from '@mangekyo/module-activity/views/learning-attempt-read';
import {
  evaluateBankCriterion, frozenWorkbookSubmission, isCodeTestSuiteCriterion, isLocalQuestionCriterion, resolveCriterionEvidence,
  workbookCriterionReview, workbookReviewAnswers,
} from '@mangekyo/module-activity/views/question-assessment';
import {
  matchingRubricAssessment, scoredFormalOutcome, workbookGradingConstraints
} from '@mangekyo/module-activity/views/workbook-assessment-values';
import { readFrozenWorkbookBank } from '@mangekyo/module-activity/views/workbook-bank';
import { bankTextRubric } from '@mangekyo/module-activity/views/workbook-grading-rules';
import { feedbackOf, questionOf, releaseItemOf } from '@mangekyo/module-activity/views/workbook-read-helpers';
import {
  gradeWorkbook, mayAssessItem, sharedMaterialWitnesses, workbookAssessmentPurpose, workbookFormalAssessmentType,
  workbookPaper, workbookPaperType, workbookRubricAssessmentType, type WorkbookAssessmentVerdict,
} from '@mangekyo/module-activity/views/workbook-values';
import * as hc from '../core/index.ts';
import {
  createWitnessTracker, equivalentGrantRevision, loadWorkbookAttempt, manifestValid, matchesFactVersion,
  openUnconfirmedHost, optionalFact, readPinnedWithGrants, verdictFromScore, type FactReader,
} from './shared.ts';
import { readWorkbookAssessment } from '../core/workbook-assessment-read.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';

export const resolveAppealEvaluation = revEval.resolveAppealEvaluation;
const teachingPending = '试卷、作答或复核依据的教学用途授权未能核实，申诉待复核。';
const revisionPending = '作答版本已变化，原申诉待复核。';
const unavailableMessage = '作答或原题当前不可读取。';
type TeachingBasis = { facts: k.FactSnapshot[]; manifest: k.Manifest; verify: (tx: k.ReadTransaction) => Promise<void> };
type Evaluation = { verdict: WorkbookAssessmentVerdict; score?: { earned: number; maximum: number }; feedback: string; model: string };
type Appeal = ReturnType<typeof appealFact.schema.parse>;

const evidenceText = (outcomes: AssessmentResult['outcomes']) =>
  outcomes
    .map(entry => ('feedback' in entry ? entry.feedback : 'reason' in entry ? entry.reason : undefined))
    .filter(Boolean)
    .join('\n');

function aggregateUnscoredVerdicts(verdicts: readonly WorkbookAssessmentVerdict[]): WorkbookAssessmentVerdict {
  if (verdicts.every(entry => entry === 'correct')) return 'correct';
  if (verdicts.every(entry => entry === 'incorrect')) return 'incorrect';
  return 'partial';
}

const appealView = (fact: k.FactSnapshot, appeal: Appeal, attemptRev: number, message = '已留档，等待独立复核。', applies = true) => ({
  ...appeal,
  id: fact.ref.id,
  revision: fact.ref.rev,
  stale: appeal.attemptRef.rev !== attemptRev || !applies,
  ...(appeal.status === 'pending' ? { message } : {}),
});

export function openWorkbookAppealHost(
  db: k.Db,
  hooks: k.CommandHooks = hc.createStudioCommandHooks(),
  options: { readonly runCodeSandbox?: CodeSandboxRunner; readonly learnerModule?: LoadedModule } = {},
) {
  const host = openUnconfirmedHost(db);
  const fail = (status: number, message: string): never => {
    throw hc.requestError(status, message);
  };

  const runReviewCommand = async (
    tx: k.DbTransaction,
    witness: Parameters<typeof rev.bindWorkbookReviewWitness>[1],
    input: HostCommandInput,
  ) =>
    host.boundHandler([options.learnerModule ?? (await hc.studioModule('learner'))], hooks, tx, {
      bindCommandRead: (_tx, _req, base) => rev.bindWorkbookReviewWitness(base, witness),
    })(input);

  const appealApplies = async (
    read: FactReader,
    appeal: Appeal,
    target: rev.WorkbookReviewTarget,
    attemptRef: { id: k.FactId; rev: k.Revision },
  ) => appeal.status === 'pending' || Boolean(await readWorkbookAppealGrade(read, target.paperId, attemptRef, target.itemId));

  async function requireAppeal(read: FactReader, id: k.FactId) {
    const fact = await optionalFact(read, id);
    if (!fact || fact.type !== rev.workbookGradeAppealType) return fail(404, '找不到该题的申诉。');
    return { fact, appeal: appealFact.schema.parse(fact.value) };
  }

  async function loadItem(read: FactReader, target: rev.WorkbookReviewTarget) {
    const { attempt, attemptRef } = await loadWorkbookAttempt(read, target.paperId, target.attemptId, unavailableMessage, true);
    const question = questionOf(attempt.paper, target.itemId);
    const feedback = feedbackOf(attempt, target.itemId);
    if (!question || !feedback) return fail(404, '找不到这次作答的该题。');
    return { attempt, attemptRef, question, feedback, rule: releaseItemOf(attempt.paper, target.itemId) };
  }

  async function readTeachingBasis(
    tx: k.ReadTransaction,
    maySend: (fact: k.FactSnapshot) => boolean,
    target: rev.WorkbookReviewTarget,
    prior: revEval.PriorWorkbookAssessment,
    consentedBankReview: boolean,
  ): Promise<TeachingBasis> {
    const paperPurpose = consentedBankReview ? workbookAssessmentPurpose : 'teaching';
    const held = await listMemoryHolds(tx);
    const allowed = (fact: k.FactSnapshot) => !held.has(fact.ref.id) && maySend(fact);
    const tracker = createWitnessTracker(tx, host, consentedBankReview ? 'storage' : 'teaching', allowed);
    const { facts, inputs } = tracker;
    const tracked = tracker.read;
    const read: FactReader = {
      fact: (id, options) => options.mode === 'pinned'
        ? readPinnedWithGrants(tx, tracked, id, options)
        : tracked.fact(id, options),
    };
    const { attempt, question, rule } = await loadItem(read, target);
    const grantOnly = async (id: k.FactId, before: k.Revision, after: k.Revision) => {
      const current = await read.fact(id, { mode: 'following', requirePurpose: 'teaching' });
      return current.ref.rev === after && equivalentGrantRevision(tx, id, before, current);
    };

    const isSubmissionOrPaper = (id: k.FactId) => id === target.paperId || id === target.attemptId;
    const checkUpstream = async (source: k.FactSnapshot) => {
      if (!isSubmissionOrPaper(source.ref.id))
        await checkQuestionTeachingSources(read, { basis: [hc.toWitness(source)] }, grantOnly);
    };
    if (question.kind === 'bank') await readFrozenWorkbookBank(read, { ...attempt.paper, questions: [question] });
    else await checkQuestionTeachingSources(
      read, { basis: sharedMaterialWitnesses(question.sharedMaterials) }, grantOnly);
    if (attempt.paper.materialId !== null) {
      await checkUpstream(await read.fact(k.factId(attempt.paper.materialId), { mode: 'following' }));
    }
    for (const ref of [
      question.sourceQuestionRef,
      rule?.promptRef,
      rule?.workRef,
      ...(rule?.criteria.map(entry => entry.source.ref) ?? []),
    ]) {
      if (ref) await checkUpstream(await read.fact(k.factId(ref.id), { mode: 'pinned', rev: ref.rev }));
    }
    for (const basis of attempt.basis ?? []) {
      const source = await read.fact(basis.id, { mode: 'following' });
      if (source.ref.rev !== basis.rev || source.accessEpoch !== basis.epoch) {
        if (
          source.ref.rev <= basis.rev ||
          BigInt(source.accessEpoch) <= BigInt(basis.epoch) ||
          BigInt(source.accessEpoch) - BigInt(basis.epoch) !== BigInt(source.ref.rev - basis.rev) ||
          !await equivalentGrantRevision(tx, basis.id, basis.rev, source)
        )
          throw new Error(teachingPending);
        await read.fact(basis.id, { mode: 'pinned', rev: basis.rev });
      }
      await checkUpstream(source);
    }
    let priorCheck: {
      original: k.Manifest; resolved: k.Manifest; slotKey: string; derivationId: string; slotType: string;
    } | undefined;
    async function verifyPriorAssessment(): Promise<Extract<k.ManifestInput, { kind: 'slot' }> | undefined> {
      if (prior.source === 'feedback') return;
      const id = prior.assessmentId;
      if (!id) throw new Error(teachingPending);
      const slot = await k.readDerivationSlot(tx, id);
      const expectedType = prior.source === 'formal' ? workbookFormalAssessmentType : workbookRubricAssessmentType;
      if (slot?.slotType !== expectedType) throw new Error(teachingPending);
      const row = await k.readEffectiveDerivation(tx, { ...slot, id });
      if (!row) throw new Error(teachingPending);
      const original = k.parseManifest(row.manifest);
      let resolved = original;
      if (!(await manifestValid(tx, original, paperPurpose))) {
        if (original.inputs.some(input => input.kind !== 'fact')) throw new Error(teachingPending);
        const inputs: Extract<k.ManifestInput, { kind: 'fact' }>[] = [];
        let advanced = false;
        for (const input of original.inputs) {
          if (input.kind !== 'fact') throw new Error(teachingPending);
          const snapshot = await read.fact(input.id, input.mode === 'following'
            ? { mode: 'following' } : { mode: 'pinned', rev: input.rev as k.Revision });
          if (snapshot.ref.rev === input.rev && snapshot.accessEpoch === input.accessEpoch) {
            inputs.push(input);
            continue;
          }
          // 钉住读返回旧修订和当前授权代次，须另取当前修订核对扩权历史。
          const fact = input.mode === 'pinned' && snapshot.ref.rev === input.rev
            ? await read.fact(input.id, { mode: 'following' }) : snapshot;
          const epochDelta = BigInt(fact.accessEpoch) - BigInt(input.accessEpoch);
          if (
            epochDelta < 0n ||
            (input.mode === 'following' && epochDelta !== BigInt(fact.ref.rev - input.rev)) ||
            !await equivalentGrantRevision(tx, input.id, input.rev as k.Revision, fact)
          ) throw new Error(teachingPending);
          advanced = true;
          inputs.push({
            ...input, rev: fact.ref.rev, accessEpoch: fact.accessEpoch, mode: 'following',
          });
        }
        if (!advanced) throw new Error(teachingPending);
        const gatherTick = await host.clock(tx);
        if (BigInt(original.gatherTick) > BigInt(gatherTick)) throw new Error(teachingPending);
        resolved = k.parseManifest({ ...original, gatherTick, inputs });
        if (!(await manifestValid(tx, resolved, paperPurpose))) throw new Error(teachingPending);
        priorCheck = { original, resolved, slotKey: slot.slotKey, derivationId: id, slotType: expectedType };
      }
      const witnesses = await k.manifestFactInputs(tx, resolved.inputs);
      if (![target.paperId, target.attemptId].every(wid => witnesses.some(w => w.id === wid)))
        throw new Error(teachingPending);
      for (const w of witnesses) {
        const source = await matchesFactVersion(
          read,
          w.id,
          w.rev as k.Revision,
          w.accessEpoch,
          w.mode === 'following' ? 'following' : 'pinned',
        );
        if (!source) throw new Error(teachingPending);
        await checkUpstream(source);
      }
      return { kind: 'slot', ...slot, derivationId: id, mode: 'pinned' };
    }
    const priorWitness = await verifyPriorAssessment();
    const manifest = await tracker.buildManifest();

    const verify = async (inner: k.ReadTransaction) => {
      const innerHeld = await listMemoryHolds(inner);
      const innerAllowed = (fact: k.FactSnapshot) => !innerHeld.has(fact.ref.id) && maySend(fact);
      const readers = k.snapshotFactReaders(inner);
      const reader = readers('teaching', innerAllowed);
      const paperReader = consentedBankReview ? readers(paperPurpose, innerAllowed) : reader;
      for (const witness of inputs.values())
        await (isSubmissionOrPaper(witness.id) ? paperReader : reader).reopen(witness);
      if (priorCheck) {
        const currentSlot = await k.readDerivationSlot(inner, priorCheck.derivationId);
        const currentRow = currentSlot?.slotType === priorCheck.slotType && currentSlot.slotKey === priorCheck.slotKey
          ? await k.readEffectiveDerivation(inner, { ...currentSlot, id: priorCheck.derivationId }) : undefined;
        if (
          !currentRow ||
          k.canonicalJsonString(k.parseManifest(currentRow.manifest)) !== k.canonicalJsonString(priorCheck.original) ||
          !(await manifestValid(inner, priorCheck.resolved, paperPurpose))
        )
          throw new Error(teachingPending);
      } else if (
        priorWitness && !(await manifestValid(inner, { ...manifest, purpose: paperPurpose, inputs: [priorWitness] }))
      ) throw new Error(teachingPending);
    };
    await verify(tx);
    return { facts: [...facts.values()], manifest, verify };
  }

  async function originalAssessment(
    tx: k.ReadTransaction,
    input: rev.WorkbookReviewTarget,
    { attempt, question, attemptRef, feedback }: Awaited<ReturnType<typeof loadItem>>,
  ): Promise<revEval.PriorWorkbookAssessment> {
    const release = attempt.paper.assessmentRelease;
    if (release) {
      const formal = await readWorkbookAssessment(tx, release, attemptRef);
      const outcomes = ('result' in formal ? formal.result : undefined)?.outcomes.filter(entry => entry.itemId === input.itemId) ?? [];
      if (outcomes.length && 'derivationId' in formal && formal.derivationId) {
        const score = scoredFormalOutcome(attempt.paper, input.itemId, outcomes);
        return {
          attemptRef,
          source: 'formal',
          verdict: score ? verdictFromScore(score) : 'pending',
          ...(score ? { score } : {}),
          feedback: evidenceText(outcomes),
          assessmentId: k.derivationId(formal.derivationId),
          releaseRef: release.releaseRef,
        };
      }
    }
    if (question.kind === 'rubric') {
      const grade = (await allAssessments(tx, input.paperId))
        .get(input.attemptId)
        ?.find(entry => matchingRubricAssessment(attempt, question, entry, input.attemptId));
      if (grade)
        return {
          attemptRef,
          source: 'rubric',
          verdict: grade.verdict,
          feedback: grade.feedback,
          assessmentId: k.derivationId(grade.id),
          ...(grade.score ? { score: grade.score } : {}),
        };
    }
    return { attemptRef, source: 'feedback', verdict: feedback.result, feedback: feedback.explanation ?? '' };
  }

  async function localEvaluation({
    attempt,
    attemptRef,
    question,
    feedback,
    rule,
  }: Awaited<ReturnType<typeof loadItem>>): Promise<Evaluation | undefined> {
    const release = attempt.paper.assessmentRelease;
    if (question.kind === 'bank' && release && rule && rule.criteria.every(isLocalQuestionCriterion)) {
      const submission = frozenWorkbookSubmission(release, attemptRef, attempt.answers, attempt.questionAttachments);
      const isSandbox = rule.criteria.some(isCodeTestSuiteCriterion);
      if (isSandbox && !options.runCodeSandbox)
        return { verdict: 'pending', feedback: '暂时无法运行代码，稍后再申请复核吧。', model: 'code-sandbox' };
      const outcomes = [];
      for (const criterion of rule.criteria)
        outcomes.push(
          isSandbox && isCodeTestSuiteCriterion(criterion)
            ? await evaluateCodeSandboxCriterion(rule, criterion, submission, options.runCodeSandbox)
            : evaluateBankCriterion(rule, criterion, submission),
        );
      const score = scoredFormalOutcome(attempt.paper, question.id, outcomes);
      const model = isSandbox ? 'code-sandbox' : 'frozen-bank-rules';
      if (outcomes.some((outcome, i) => workbookCriterionReview(rule.criteria[i]!, outcome)?.kind === 'fast-pass')) {
        return;
      }
      if (!score)
        return {
          verdict: 'pending',
          model,
          feedback: isSandbox ? '重新运行后仍缺少部分测试结果，暂时无法评分。' : '目前的作答信息还不够完整，暂时没法重新判定。',
        };
      return {
        verdict: verdictFromScore(score),
        score,
        model,
        feedback: `${isSandbox ? '已重新运行原卷的代码测试' : '已按原卷要求逐项复核'}，得分 ${score.earned} / ${score.maximum}。`,
      };
    }
    if (
      feedback.answer === null ||
      question.kind === 'rubric' ||
      question.kind === 'bank' ||
      (question.kind === 'exact' && question.selfCheck)
    )
      return;
    const checked = gradeWorkbook({ ...attempt.paper, questions: [question] }, { [question.id]: String(feedback.answer) }).feedback[0];
    if (checked?.result !== 'correct' && checked?.result !== 'incorrect') return;
    return { verdict: checked.result, feedback: '已按交卷时冻结的参考答案和容差重新核对实际作答。', model: 'frozen-workbook-rules' };
  }

  async function evaluateAppeal(
    id: k.FactId,
    revision: number,
    input: Parameters<typeof assessWithAgent>[0],
    openTeaching: (tx: k.ReadTransaction, maySend: (fact: k.FactSnapshot) => boolean) => Promise<TeachingBasis | { pending: string }>,
    local?: Evaluation,
    criterionId?: string,
  ): Promise<(Evaluation & { verify?: TeachingBasis['verify']; basis?: k.Manifest }) | { pending: string }> {
    if (local) return local;
    const route = await hc.resolveAuthorizedProvider({ task: 'assessment', background: true });
    if (!route) return { pending: '尚无可用且获准的评阅模型，申诉待复核。' };
    const basis = await host.snapshot(tx => openTeaching(tx, route.maySend));
    if ('pending' in basis) return basis;

    const authorize = async (tx: k.ReadTransaction) => {
      await basis.verify(tx);
      const live = await hc.resolveAuthorizedProvider({ task: 'assessment', background: true });
      if (
        !live ||
        live.workspaceRevision !== route.workspaceRevision ||
        !hc.sameActiveProvider(live.provider, route.provider) ||
        live.provider.apiKey !== route.provider.apiKey
      )
        throw new hc.RequestError(409, '评阅模型或授权已变化，申诉待复核。');
    };
    const sourceId = k.isRecord(input.context) ? input.context.sourceQuestionId : undefined;
    const source = typeof sourceId === 'string' ? basis.facts.find(fact => fact.ref.id === sourceId) : undefined;
    const context = source && k.isRecord(input.context)
      ? { ...input.context, referenceSolution: questionSolutionFields(questionAsset(source.value)).answer } : input.context;
    const result = await assessWithAgent({ ...input, context }, {
      provider: route.provider,
      requireDispatch: true,
      async runEffect(step, invoke) {
        const effect = await runEffect(
          db,
          {
            learner: hc.studioLearner,
            ownerKind: 'session',
            ownerId: id,
            stepKey: criterionId === undefined ? `${revision}:${route.workspaceRevision}:${step.index}`
              : JSON.stringify([revision, route.workspaceRevision, criterionId, step.index]),
            label: 'workbook-grade-appeal',
            input: { ...step },
          },
          (effectId, check) =>
            invoke(effectId, async send => {
              const value = await hc.confirmedEndpointCall(
                db,
                check,
                basis.facts,
                route.maySend,
                send,
                {},
                hc.studioLearner,
                'teaching',
                authorize,
              );
              if (value === undefined) throw new hc.RequestError(502, '评阅模型未返回结果。');
              return value;
            }),
          authorize,
          { manifest: basis.manifest },
        );
        if (effect.kind !== 'done' || typeof effect.result !== 'string') throw new hc.RequestError(503, '还不能确认复核结果，请稍后查看。');
        return effect.result;
      },
    }).catch(error => ({ pending: error instanceof hc.RequestError ? error.message : '本次未取得可核对的模型评阅，申诉待复核。' }));
    return 'pending' in result
      ? result
      : { ...result, model: result.reportedModel ?? route.provider.model, verify: basis.verify, basis: basis.manifest };
  }

  function appealInput({ question, feedback, rule }: Awaited<ReturnType<typeof loadItem>>, appeal: Appeal) {
    const rawMaximum =
      rule?.criteria.reduce((sum, criterion) => sum + (criterion.maximum ?? 0), 0) ??
      appeal.priorAssessmentSnapshot.score?.maximum;
    const maximum = rawMaximum !== undefined && rawMaximum > 0 ? rawMaximum : undefined;
    const rubric = question.kind === 'rubric' ? question.rubric : JSON.stringify(feedback.expected);
    const prompt = formatQuestionPromptWithSharedMaterials(question);
    const input = {
      question: prompt,
      answer: String(feedback.answer ?? ''),
      ...(question.kind === 'rubric' && rule ? workbookGradingConstraints(rule.criteria, prompt) : {}),
      ...(maximum !== undefined ? { maximum } : {}),
      rubric: maximum ? '总分 ' + maximum + ' 分\n' + rubric : rubric,
      appeal: { reason: appeal.reason, prior: appeal.priorAssessmentSnapshot },
    };
    return { input, maximum };
  }

  async function reevaluateBankRubrics(
    item: Awaited<ReturnType<typeof loadItem>>, appeal: Appeal, fact: k.FactSnapshot,
    openTeaching: Parameters<typeof evaluateAppeal>[3],
  ): ReturnType<typeof evaluateAppeal> {
    const { attempt, attemptRef, question, rule } = item;
    const release = attempt.paper.assessmentRelease;
    if (!release || !rule || question.kind !== 'bank') return { pending: '暂时无法读取原卷的批改要求。' };
    const submission = frozenWorkbookSubmission(release, attemptRef, attempt.answers, attempt.questionAttachments);
    const prompt = formatQuestionPromptWithSharedMaterials(question);
    const reviews: (Evaluation & { verify?: TeachingBasis['verify']; basis?: k.Manifest })[] = [];
    const unscoredVerdicts: WorkbookAssessmentVerdict[] = [];
    const feedback: string[] = [];
    let earned = 0;
    let maximum = 0;
    const single = rule.criteria.length === 1;
    const { score: _score, feedback: _feedback, ...prior } = appeal.priorAssessmentSnapshot;
    for (const criterion of rule.criteria) {
      const outcome = isLocalQuestionCriterion(criterion) ? (isCodeTestSuiteCriterion(criterion)
        ? await evaluateCodeSandboxCriterion(rule, criterion, submission, options.runCodeSandbox)
        : evaluateBankCriterion(rule, criterion, submission)) : undefined;
      const review = workbookCriterionReview(criterion, outcome);
      if (!review) {
        if (outcome?.state !== 'scored') return { pending: '部分作答还无法核对，申诉待复核。' };
        earned += outcome.earned;
        maximum += criterion.maximum!;
        continue;
      }
      const resolved = resolveCriterionEvidence(rule, criterion, submission);
      if (!resolved.ready) return { pending: '缺少需要复核的作答，申诉待复核。' };
      const itemAnswers = workbookReviewAnswers(rule, criterion, submission);
      const answer = resolved.answers.length === 1 && resolved.answers[0]?.kind === 'text'
        ? resolved.answers[0].value : JSON.stringify(itemAnswers);
      const rubric = review.kind === 'rubric' ? bankTextRubric(rule, criterion) : '按原题要求核对实际作答。';
      const params = k.isRecord(criterion.parameters) ? criterion.parameters : {};
      const { diagnosticRules: _diagnostics, routeId: _route, ...targets } = params;
      const reviewed = await evaluateAppeal(fact.ref.id, fact.ref.rev, {
        question: prompt, answer, maximum: criterion.maximum,
        rubric: criterion.maximum === null ? rubric : `总分 ${criterion.maximum} 分\n${rubric}`,
        ...workbookGradingConstraints([criterion], prompt),
        context: {
          sourceQuestionId: question.sourceQuestionRef.id, itemAnswers, inputs: criterion.inputs,
          ...(review.kind === 'fast-pass' && { escalation: review.escalation, targets }),
        },
        appeal: { reason: appeal.reason, prior: single ? appeal.priorAssessmentSnapshot : { ...prior, verdict: 'pending', feedback: '' } },
      }, openTeaching, undefined, single ? undefined : criterion.criterionId);
      if ('pending' in reviewed) return reviewed;
      if (reviewed.verdict === 'pending') return { pending: reviewed.feedback };
      if (criterion.maximum !== null) {
        if (reviewed.score?.maximum !== criterion.maximum) return { pending: '复核得分与原卷规定的满分不一致。' };
        earned += reviewed.score.earned;
        maximum += criterion.maximum;
      } else {
        unscoredVerdicts.push(reviewed.verdict);
      }
      feedback.push(reviewed.feedback);
      reviews.push(reviewed);
    }
    const first = reviews[0];
    if (!first) return { pending: '本题还缺可核对的复核结果。' };
    if (maximum > 0 && unscoredVerdicts.length > 0) {
      return { pending: '原卷同时包含计分标准与不计分评分项，暂时无法汇总为单一整题结论，申诉待复核。' };
    }
    const score = maximum > 0 ? { earned, maximum } : undefined;
    const verdict = score ? verdictFromScore(score) : aggregateUnscoredVerdicts(unscoredVerdicts);
    return {
      verdict, ...(score && { score }),
      model: first.model, feedback: feedback.join('\n'), ...(first.basis && { basis: first.basis }),
      async verify(tx) {
        for (const review of reviews) await review.verify?.(tx);
      },
    };
  }

  async function reevaluate(target: rev.WorkbookReviewTarget, watermark: string, expectedReason?: string) {
    const id = rev.workbookReviewId(rev.workbookGradeAppealType, target);
    const gathered = await host.lockedTx(async tx => {
      await host.assertDeletionWatermark(tx, watermark);
      const storageRead = host.read(tx, 'storage');
      const { fact: existing, appeal: previous } = await requireAppeal(storageRead, id);
      let tracker = createWitnessTracker(tx, host, 'storage');
      let item = await loadItem(tracker.read, target);
      if (previous.status === 'resolved') {
        const sameRevision = previous.attemptRef.rev === item.attemptRef.rev;
        const applies = sameRevision && await appealApplies(storageRead, previous, target, item.attemptRef);
        if (applies || !sameRevision || expectedReason !== undefined)
          return { view: appealView(existing, previous, item.attemptRef.rev, undefined, applies) };
        await runReviewCommand(
          tx,
          {
            ...target,
            attemptRef: item.attemptRef,
            now: new Date().toISOString(),
            prior: await originalAssessment(tx, target, item),
          },
          hc.endpointCommand(
            'storage', rev.submitWorkbookAppeal, k.stableId(rev.submitWorkbookAppeal, id, String(existing.ref.rev)),
            { ...target, reason: previous.reason }, watermark,
          ),
        );
        tracker = createWitnessTracker(tx, host, 'storage');
        item = await loadItem(tracker.read, target);
      }
      const { fact, appeal } = await requireAppeal(tracker.read, id);
      return { item, fact, appeal, manifest: await tracker.buildManifest() };
    });
    if ('view' in gathered) return gathered.view;
    const { item, fact, appeal, manifest } = gathered;
    const current = (message?: string) => appealView(fact, appeal, item.attemptRef.rev, message);
    if (expectedReason !== undefined && appeal.reason !== expectedReason) return current();
    const verifyArchive = async (tx: k.ReadTransaction) => {
      await host.assertDeletionWatermark(tx, watermark);
      if (!(await manifestValid(tx, manifest))) fail(409, '复核依据已变化，请重新打开作答。');
    };

    const openTeaching = async (
      tx: k.ReadTransaction,
      maySend: (f: k.FactSnapshot) => boolean,
    ): Promise<TeachingBasis | { pending: string }> => {
      try {
        const consentedBank =
          item.question.kind === 'bank' &&
          (item.attempt.assessmentConsent === undefined || mayAssessItem(item.attempt.assessmentConsent, item.question.id)) &&
          appeal.priorAssessmentSnapshot.source === 'formal';
        const basis = await readTeachingBasis(tx, maySend, target, appeal.priorAssessmentSnapshot, consentedBank);
        if (appeal.attemptRef.rev !== item.attemptRef.rev) return { pending: revisionPending };
        return {
          ...basis,
          verify: async inner => {
            await verifyArchive(inner);
            try {
              await basis.verify(inner);
            } catch {
              fail(409, teachingPending);
            }
          },
        };
      } catch {
        return { pending: teachingPending };
      }
    };
    const { question, feedback, attempt } = item;
    if (question.kind === 'exact' && question.selfCheck) return current('原卷只提供自查参考，当前缺少正式评分规则，申诉待复核。');
    const local = await localEvaluation(item);
    if (!local && question.kind === 'bank' && attempt.assessmentConsent !== undefined &&
        !mayAssessItem(attempt.assessmentConsent, question.id))
      return current('本题缺少外发评阅授权，申诉待复核。');
    if (local && appeal.attemptRef.rev !== item.attemptRef.rev) return current(revisionPending);
    if (!local && (feedback.answer === null || attempt.questionAttachments?.[target.itemId]?.length))
      return current('现有作答需按原卷核对附件或缺失证据，申诉待复核。');
    if (question.kind === 'bank' && appeal.attemptRef.rev !== item.attemptRef.rev) return current(revisionPending);
    const { input, maximum } = appealInput(item, appeal);
    const bankRubrics = question.kind === 'bank' && !local;
    if (!local && !bankRubrics && Math.max(input.question.length, input.answer.length, input.rubric.length) > 16_000)
      return current('原卷复核材料超出当前评阅容量，申诉待复核。');
    const result = bankRubrics ? await reevaluateBankRubrics(item, appeal, fact, openTeaching)
      : await evaluateAppeal(id, fact.ref.rev, input, openTeaching, local);
    if ('pending' in result) return current(result.pending);
    const { verdict } = result;
    if (verdict === 'pending' || (maximum && result.score?.maximum !== maximum))
      return current(verdict === 'pending' ? result.feedback : '复核得分与原卷评分规则无法核对，申诉待复核。');
    return host.lockedTx(async tx => {
      const read = host.read(tx, 'storage');
      const { fact: latest, appeal: latestAppeal } = await requireAppeal(read, id);
      if (latest.ref.rev !== fact.ref.rev) return appealView(latest, latestAppeal, (await loadItem(read, target)).attemptRef.rev);
      if (result.verify) {
        try {
          await result.verify(tx);
        } catch {
          return current(teachingPending);
        }
      } else await verifyArchive(tx);
      const localBasis = local ? await openTeaching(tx, () => true) : undefined;
      const assessmentBasis =
        result.basis ??
        (localBasis && !('pending' in localBasis)
          ? localBasis.manifest
          : { ...manifest, inputs: manifest.inputs.filter(inp => inp.kind !== 'fact' || inp.id !== id) });
      const now = new Date().toISOString();
      const resolution = revEval.resolveAppealEvaluation(appeal.priorAssessmentSnapshot, { ...result, verdict }, now);

      const commitCmd = (type: string, cmdInput: HostCommandInput['input'], includeBasis: boolean) =>
        runReviewCommand(
          tx,
          { ...target, attemptRef: item.attemptRef, now, resolution, ...(includeBasis ? { assessmentBasis } : {}) },
          hc.endpointCommand('storage', type, k.stableId(type, id, String(fact.ref.rev)), cmdInput, watermark),
        );
      await commitCmd(rev.resolveWorkbookAppeal, { ...target, expectedRev: fact.ref.rev }, true);
      const grade = await read.fact(workbookAppealGradeId(target, item.attemptRef.rev), { mode: 'following' });
      const gradePurposes = workbookAppealGradePurposes(assessmentBasis);
      if (gradePurposes.length !== grade.purpose.length || gradePurposes.some(use => !grade.purpose.includes(use)))
        await commitCmd(alignWorkbookAppealGradePurpose, target, false);
      await k.invalidateFactViewDependents(
        tx,
        await host.clock(tx),
        item.attemptRef,
        [workbookRubricAssessmentType, workbookFormalAssessmentType],
        appeal.priorAssessmentSnapshot.assessmentId,
      );
      const resolved = await read.fact(id, { mode: 'following' });
      return appealView(resolved, appealFact.schema.parse(resolved.value), item.attemptRef.rev);
    });
  }
  return {
    get: (paperId: string, attemptId: string) =>
      host.snapshot(async tx => {
        const read = k.snapshotFactReaders(tx)('storage', () => true);
        const ids = { paperId: k.factId(paperId), attemptId: k.factId(attemptId) };
        const { attempt, attemptRef } = await loadWorkbookAttempt(read, ids.paperId, ids.attemptId, unavailableMessage, true);
        const selfEvaluations = [];
        const appeals = [];
        const targets = attempt.paper.questions.map(({ id: itemId }) => {
          const target = { ...ids, itemId };
          const selfId = rev.workbookReviewId(rev.workbookSelfEvaluationType, target);
          const appealId = rev.workbookReviewId(rev.workbookGradeAppealType, target);
          return { target, selfId, appealId };
        });
        await read.preloadFollowing(targets.flatMap(({ selfId, appealId }) => [selfId, appealId]));
        for (const { target, selfId, appealId } of targets) {
          const self = await optionalFact(read, selfId);
          if (self?.type === rev.workbookSelfEvaluationType) selfEvaluations.push([target.itemId, evaluationFact.schema.parse(self.value)]);
          const fact = await optionalFact(read, appealId);
          if (fact?.type === rev.workbookGradeAppealType) {
            const appeal = appealFact.schema.parse(fact.value);
            appeals.push([
              target.itemId,
              appealView(fact, appeal, attemptRef.rev, undefined, await appealApplies(read, appeal, target, attemptRef)),
            ]);
          }
        }
        return { selfEvaluations: Object.fromEntries(selfEvaluations), appeals: Object.fromEntries(appeals) };
      }),
    write: async (
      paperId: string,
      attemptId: string,
      body: Record<string, unknown>,
      requestId: string,
      watermark: string,
      action: 'self' | 'appeal',
    ) => {
      const raw = { ...body, paperId, attemptId };
      const type = action === 'self' ? rev.saveWorkbookSelfEvaluation : rev.submitWorkbookAppeal;
      const module = options.learnerModule ?? await hc.studioModule('learner');
      const { schema } = hc.loadedCommandSchema(module, type);
      const input = hc.parseRequest(() => schema.parse(raw), '复查请求无效。') as rev.WorkbookReviewTarget & { reason?: string };
      const id = rev.workbookReviewId(action === 'self' ? rev.workbookSelfEvaluationType : rev.workbookGradeAppealType, input);
      if (action === 'appeal' && body.evaluateNow !== undefined && typeof body.evaluateNow !== 'boolean') fail(400, '复核选项无效。');
      const saved = await host.lockedTx(async tx => {
        const read = host.read(tx, 'storage');
        const item = await loadItem(read, input);
        const prior = action === 'appeal' ? await originalAssessment(tx, input, item) : undefined;
        try {
          await runReviewCommand(
            tx,
            { ...input, attemptRef: item.attemptRef, now: new Date().toISOString(), ...(prior ? { prior } : {}) },
            { type, purpose: 'storage', input, requestId, deletionWatermark: watermark },
          );
        } catch (error) {
          if (k.isKernelErrorKind(error, 'duplicate_command')) fail(409, '上次提交的是另一份复查记录，请刷新后重试。');
          throw error;
        }
        const fact = await read.fact(id, { mode: 'following' });
        if (action === 'self') return evaluationFact.schema.parse(fact.value);
        const appeal = appealFact.schema.parse(fact.value);
        if ('reason' in input && appeal.reason !== input.reason) return fail(409, '这题的申诉理由已留档。');
        return appealView(fact, appeal, item.attemptRef.rev, undefined, await appealApplies(read, appeal, input, item.attemptRef));
      });
      return input.reason !== undefined && body.evaluateNow !== false ? reevaluate(input, watermark, input.reason) : saved;
    },
    reevaluate: (paperId: string, attemptId: string, itemId: string, watermark: string) =>
      reevaluate(
        hc.parseRequest(() => rev.workbookReviewTarget({ paperId, attemptId, itemId }), '复查请求无效。'),
        watermark,
      ),
    async runPublicSample(paperId: string, itemId: string, body: Record<string, unknown>) {
      const answer = typeof body.answer === 'string' ? body.answer : '';
      if (!answer.trim()) fail(400, '请先写好代码或填完空缺处，再试跑。');
      const pid = hc.endpointFactId(paperId, '试卷标识', 'paperId');
      const opened = await host.snapshot(async tx => {
        const fact = await optionalFact(host.read(tx, 'storage'), pid);
        if (!fact || fact.type !== workbookPaperType) return fail(404, '找不到这份试卷。');
        const paper = workbookPaper(fact.value);
        const rule = releaseItemOf(paper, itemId);
        const criterion = rule?.criteria.find(isCodeTestSuiteCriterion);
        if (!paper.assessmentRelease || !rule || !criterion) return fail(404, '这道题还没有代码测试。');
        return { rev: fact.ref.rev, release: paper.assessmentRelease, rule, criterion };
      });
      const publicCriterion = publicSandboxCriterion(opened.criterion);
      const publicCaseCount = publicCriterion.parameters.cases.length;
      if (!publicCaseCount) return { available: true, publicCaseCount, message: '这道题没有公开样例，交卷后会自动测试。' };
      if (!options.runCodeSandbox) {
        return {
          available: false,
          publicCaseCount,
          message: '暂时无法运行代码，交卷前不能试跑公开样例。',
        };
      }
      const submission = hc.parseRequest(
        () => frozenWorkbookSubmission(opened.release, { id: pid, rev: opened.rev }, { [itemId]: answer }),
        '代码作答格式无效。',
      );
      const outcome = await evaluateCodeSandboxCriterion(
        { ...opened.rule, criteria: [publicCriterion] },
        publicCriterion,
        submission,
        options.runCodeSandbox,
      );
      const message = 'feedback' in outcome && outcome.feedback ? outcome.feedback : 'reason' in outcome ? outcome.reason : undefined;
      return {
        available: true,
        publicCaseCount,
        ...('sandboxResult' in outcome && outcome.sandboxResult ? { sandboxResult: outcome.sandboxResult } : {}),
        ...(message ? { message } : {}),
      };
    },
  };
}

export function workbookAppealRoutePack(
  db: k.Db,
  hooks?: k.CommandHooks,
  options: { readonly runCodeSandbox?: CodeSandboxRunner } = {},
): hc.RoutePack {
  const reviews = openWorkbookAppealHost(db, hooks, options);
  return kit => {
    const path = '/api/papers/:ulid/attempts/:ulid';
    kit.get(path + '/review-actions', ([p, a]) => reviews.get(p!, a!));
    kit.offline(path + '/self-evaluations', (raw, wm, [p, a]) => reviews.write(p!, a!, raw, hc.endpointRequestId(raw), wm, 'self'));
    kit.offline(path + '/appeals', (raw, wm, [p, a]) => reviews.write(p!, a!, raw, hc.endpointRequestId(raw), wm, 'appeal'));
    kit.offline(path + '/appeals/:item/reevaluate', (_, wm, [p, a, item]) => reviews.reevaluate(p!, a!, item!, wm));
    kit.post('/api/papers/:ulid/items/:item/code-sample-run', (raw, [p, item]) => reviews.runPublicSample(p!, item!, raw));
  };
}
