import { createHash } from 'node:crypto';
import { resolveCodeSandboxRunner } from '@mangekyo/executor-code-sandbox';
import { completionUsage } from '@mangekyo/executor-llm-transport';
import { auditFromLedgerMeta } from '@mangekyo/executor-llm-transport/routing';
import { isLocalZeroCostProvider } from '@mangekyo/teaching/authoring-shared';
import { assessWithAgent, type Assessment } from '@mangekyo/teaching/skills/assessment-skill';
import { gatherSnapshot, sealCandidate, submitCandidate, type CandidatePolicy } from '@mangekyo/kernel/host-api';
import * as k from '@mangekyo/kernel/host-api';
import { failWork, readReadyWork, readWork, requestCatalogedWork, runEffect, type WorkRef } from '@mangekyo/kernel/host-api';
import type { ReadVerifiedAssessmentPublicationEvidence } from '@mangekyo/module-activity/views/assessment-publication';
import { evaluateCodeSandboxCriterion, type CodeSandboxRunner } from './workbook-code-sandbox.ts';
import {
  evaluateBankCriterion, frozenWorkbookSubmission, isCodeTestSuiteCriterion, isLocalQuestionCriterion, resolveCriterionEvidence,
  workbookCriterionReview,
} from '@mangekyo/module-activity/views/question-assessment';
import * as wb from '@mangekyo/module-activity/views/workbook-assessment-values';
import type { AssessmentCriterion, AssessmentItem } from '@mangekyo/module-content/views/assessment';
import type { WorkbookAttachmentEvidence } from '@mangekyo/module-activity/views/workbook-attachments';
import {
  mayAssessItem, workbookAttempt, workbookAttemptType, workbookFormalAssessmentType, workbookPaper, workbookPaperType,
  type WorkbookDraft,
} from '@mangekyo/module-activity/views/workbook-values';
import { dispatchLockedEffect, loadSettings, RequestError, runAuthorizedModelRoute, storageRead } from '../core/index.ts';
import { manifestValid } from './shared.ts';
import {
  assessmentExecutionFailed, assessmentInputsBlocked, authorizeBankBasis, formalAssessmentSlotKey, isAssessmentReadFailure,
  type AssessmentScope,
} from '../core/workbook-assessment-read.ts';

export async function registerFormalAssessment(
  tx: k.DbTransaction,
  tick: k.Tick,
  policy: CandidatePolicy,
  release: k.FactSnapshot,
  submission: k.FactSnapshot,
) {
  const scope: AssessmentScope = {
    releaseRef: { id: release.ref.id, rev: release.ref.rev },
    submissionRef: { id: submission.ref.id, rev: submission.ref.rev },
    releaseEpoch: release.accessEpoch,
    submissionEpoch: submission.accessEpoch,
  };
  const slotType = policy.slot.type;
  const slotKey = formalAssessmentSlotKey(slotType, scope.releaseRef, scope.submissionRef);
  await requestCatalogedWork(tx, tick, { slotType, slotKey, deriver: policy.deriver }, JSON.stringify(scope));
}

function verdictPoints(verdict: Assessment['verdict'], maximum: number | null) {
  if (maximum === null || verdict === 'correct') return maximum;
  return verdict === 'partial' ? Math.round((maximum / 2) * 100) / 100 : 0;
}

const scoreWithAgent: WorkbookAssessmentRoute['score'] = async (
  { providerEffectId, prompt, rubric, maximum, answer, moduleScope, requiredActor, criterionRef, paragraphs },
  dispatch,
): Promise<k.Json> => {
  const { result, servedModelAudit } = await runAuthorizedModelRoute('assessment', async (route, audit) => {
    const hop = audit(undefined).fallbackHop;
    const assessed = await assessWithAgent(
      {
        question: prompt,
        rubric: maximum !== null ? `总分 ${maximum} 分\n${rubric}` : rubric,
        answer,
        ...(moduleScope ? { moduleScope } : {}),
        ...(requiredActor ? { requiredActor } : {}),
        ...(criterionRef && paragraphs ? { criterionRef, paragraphs } : {}),
      },
      {
        provider: route.provider,
        requireDispatch: true,
        onProgress: async () => {},
        runEffect: async (step, invoke) =>
          invoke(`${providerEffectId}-${hop}-${step.index}`, send => dispatch(send, route.authorize)),
      },
    );
    return {
      result: { result: assessed, servedModelAudit: audit(assessed.reportedModel) },
      ...(assessed.reportedModel ? { servedModel: assessed.reportedModel } : {}),
    };
  });
  const modelReceipt = {
    reportedModel: result.reportedModel || servedModelAudit.requestedModel || 'default-assessment',
    servedModelAudit,
    ...(result.usage ? { usage: result.usage } : {}),
  };
  if (result.verdict === 'pending') return { state: 'insufficient-evidence', ...modelReceipt };
  const earned = result.score?.earned ?? verdictPoints(result.verdict, maximum);
  const quote = result.evidence[0]?.trim() || answer.trim().slice(0, 160);
  return {
    state: maximum === null ? 'qualitative' : 'scored',
    ...modelReceipt,
    feedback: result.feedback || '已完成批改。',
    ...(result.checks && { checks: result.checks }),
    ...(quote ? { quote } : {}),
    ...(result.materialEvidence
      ? { materialEvidence: result.materialEvidence.map(link => ({ ...link, charSpan: [...link.charSpan] })) }
      : {}),
    ...(earned !== null ? { earned } : {}),
    ...(result.errorStage ? { error_stage: result.errorStage } : {}),
  };
};

export function createDefaultWorkbookAssessmentHost(): WorkbookAssessmentHost {
  return {
    async resolveAssessmentRoute(routeId: string): Promise<WorkbookAssessmentRoute | null> {
      if (!/^[a-zA-Z0-9_./:@-]{1,128}$/.test(routeId)) return null;
      const settings = await loadSettings('assessment').catch(() => undefined);
      if (!settings?.baseUrl || !(settings.apiKey.trim() || isLocalZeroCostProvider(settings))) return null;
      return {
        id: routeId,
        reserve: async (_tx, charge) => charge.maxOutputTokens > 0 && charge.inputBytes <= 256 * 1024,
        score: scoreWithAgent,
      };
    },
  };
}

export const workbookAssessmentSlot = workbookFormalAssessmentType;
export const workbookTextEvaluator = wb.workbookTextEvaluator;
export { frozenWorkbookSubmission as frozenSubmission };

type RouteCharge = {
  readonly learner: string;
  readonly providerEffectId: string;
  readonly maxOutputTokens: number;
  readonly inputBytes: number;
};
export type WorkbookAssessmentDispatch = <T>(send: () => Promise<T>, authorizeRoute?: () => Promise<void>) => Promise<T>;
export type WorkbookAssessmentRoute = {
  readonly id: string;
  reserve(tx: k.DbTransaction, charge: RouteCharge): Promise<boolean>;
  score(
    input: ReturnType<typeof wb.workbookGradingConstraints> & {
      readonly providerEffectId: string;
      readonly prompt: string;
      readonly rubric: string;
      readonly criterionId: string;
      readonly maximum: number | null;
      readonly answer: string;
      readonly attachments?: readonly WorkbookAttachmentEvidence[];
      readonly maxOutputTokens: number;
    },
    dispatch: WorkbookAssessmentDispatch,
  ): Promise<k.Json>;
};
export type WorkbookAssessmentHost = {
  readonly readVerifiedEvidence?: ReadVerifiedAssessmentPublicationEvidence;
  readonly resolveAssessmentRoute?: (routeId: string) => Promise<WorkbookAssessmentRoute | null>;
  readonly runCodeSandbox?: CodeSandboxRunner;
  readonly onCompleted?: (tx: k.DbTransaction, tick: k.Tick, submissionId: k.FactId) => Promise<void>;
};
const propagation = k.createPropagationHooks([]);
const maxOutputTokens = 512;

export const prepareWorkbookRelease = (value: unknown, paperId: k.FactId, draft: WorkbookDraft) =>
  wb.prepareWorkbookRelease(value, paperId, draft, text => createHash('sha256').update(text).digest('hex'));

function verifyPublication(paper: ReturnType<typeof workbookPaper>, evidence?: ReadVerifiedAssessmentPublicationEvidence) {
  const review = wb.checkWorkbookPublication(paper, evidence);
  if (review?.state === 'needs-review')
    throw new RequestError(409, '发卷前还需要核对题目。' + review.issues.map(issue => issue.reason).join(' '));
}

export function openWorkbookAssessment(db: k.Db, host: WorkbookAssessmentHost = {}) {
  const { runCodeSandbox, ...withoutRunner } = host;
  const resolved = runCodeSandbox === undefined ? undefined : resolveCodeSandboxRunner(process.env, runCodeSandbox);
  const safeHost: WorkbookAssessmentHost = resolved === undefined
    ? (runCodeSandbox === undefined ? host : withoutRunner)
    : { ...host, runCodeSandbox: resolved.run };
  const afterFactsChanged: k.CommandHooks['onFactsChanged'] = async (tx, tick, changes) => {
    const read = storageRead(tx);
    for (const { ref, kind, factType } of changes) {
      const publish = factType === workbookPaperType && kind === 'create';
      const assess = factType === workbookAttemptType && (kind === 'create' || kind === 'correct');
      if (!publish && !assess) continue;
      const fact = await read.fact(ref.id, { mode: 'following' });
      if (publish) {
        verifyPublication(workbookPaper(fact.value), safeHost.readVerifiedEvidence);
        continue;
      }
      const { paper } = workbookAttempt(fact.value);
      const release = paper.assessmentRelease?.releaseRef;
      if (!release) continue;
      const policy = wb.workbookAssessmentPolicyFor(paper);
      const frozen = await read.fact(release.id, { mode: 'pinned', rev: release.rev });
      await registerFormalAssessment(tx, tick, policy, frozen, fact);
    }
  };
  const execute = async (ref: WorkRef, terminalFailure = false) => {
    const learner = k.learnerId(ref.learner);
    const learnerScope = { learner };
    const work = await readWork(db, ref);
    if (work?.slotType !== workbookAssessmentSlot) return;
    const activePolicy =
      work.deriver === wb.workbookBankAssessmentPolicy.deriver ? wb.workbookBankAssessmentPolicy : wb.workbookAssessmentPolicy;
    if (work.deriver !== activePolicy.deriver) return;
    const scope = await db.snapshot(
      learnerScope,
      async tx => (await k.readSlotStatus<AssessmentScope>(tx, workbookAssessmentSlot, work.slotKey))?.scopeKeys,
    );
    if (!scope) throw new Error('Assessment work is missing its frozen scope');
    const isBank = activePolicy === wb.workbookBankAssessmentPolicy;
    const checkBank = <T extends k.ReadTransaction, R>(run: (tx: T) => Promise<R>) => async (tx: T) => {
      await authorizeBankBasis(tx, scope.releaseRef);
      return run(tx);
    };
    const checkedDb: k.Db = isBank ? {
      ...db,
      snapshot: (s, read, options) => db.snapshot(s, checkBank(read), options),
      tx: (s, run) => k.withLearnerLock(db, s, checkBank(run)),
    } : db;
    try {
      const gathered = await gatherSnapshot(checkedDb, { learner, purpose: activePolicy.purpose }, async ({ read }) => ({
        kind: 'input' as const, data: await wb.readWorkbookAssessmentInputs(read, scope, isAssessmentReadFailure), effects: [],
      }));
      const sealed = await sealCandidate(checkedDb, ref, activePolicy, gathered);
      if (sealed.kind !== 'sealed') return;
      const submit = (value: { readonly kind: 'value' | 'failed'; readonly [key: string]: unknown }) =>
        submitCandidate(
          checkedDb, ref, activePolicy, sealed.id, value,
          value.kind === 'value' && safeHost.onCompleted
            ? {
                async onSlotChanged(tx, tick, change) {
                  await propagation.onSlotChanged(tx, tick, change);
                  if (change.kind === 'effective') await safeHost.onCompleted!(tx, tick, k.factId(scope.submissionRef.id));
                },
              }
            : propagation,
        );
      if (terminalFailure) return void (await submit({ kind: 'failed', reason: assessmentExecutionFailed }));
      const { release, submission, questions, questionAttachments, consent, independent } =
        sealed.plan.data as wb.FrozenWorkbookAssessmentInputs;
      const authorize = async (tx: k.ReadTransaction) => {
        if (isBank) await authorizeBankBasis(tx, scope.releaseRef);
        if (!(await readReadyWork(tx, ref)) || !(await manifestValid(tx, sealed.manifest))) throw new wb.AssessmentInputUnavailable();
      };
      const evaluate = async (item: AssessmentItem, criterion: AssessmentCriterion): Promise<wb.WorkbookEvaluation> => {
        if (isBank && isCodeTestSuiteCriterion(criterion)) {
          await db.snapshot(learnerScope, authorize);
          return { outcome: await evaluateCodeSandboxCriterion(item, criterion, submission, safeHost.runCodeSandbox) };
        }
        const { itemId } = item;
        const local = isBank && isLocalQuestionCriterion(criterion) ? evaluateBankCriterion(item, criterion, submission) : undefined;
        const review = workbookCriterionReview(criterion, local);
        if (isBank && review?.kind !== 'rubric') {
          // MAN-276 consumes Fast-Pass escalation here once the semantic review route is available.
          return { outcome: local ?? { itemId, criterionId: criterion.criterionId, state: 'ungradable', reason: '题库评估方法不可用。' } };
        }
        const resolved = resolveCriterionEvidence(item, criterion, submission);
        if (!resolved.ready) {
          const { outcome } = resolved;
          return { outcome: outcome.state === 'unsubmitted' ? { ...outcome, reason: '未交此作答位。' } : outcome };
        }
        const { key, answers: [answer] } = resolved;
        const attachments = questionAttachments?.[itemId];
        if (answer?.kind !== 'text' && !(answer?.kind === 'attachment' && attachments?.length))
          return { outcome: { ...key, state: 'insufficient-evidence', reason: '未提供此标准可评阅的文字或附件。' } };
        const { routeId, rubric: bankRubric } = criterion.parameters as { routeId: string; rubric?: string };
        if (!mayAssessItem(consent, itemId)) return { outcome: { ...key, state: 'blocked', reason: '本次提交缺少外发评阅授权。' } };
        const route = await safeHost.resolveAssessmentRoute?.(routeId);
        if (!route || routeId !== route.id) return { outcome: { ...key, state: 'blocked', reason: '自动评估路由或凭据不可用。' } };
        const { prompt, rubric } = questions[itemId]!;
        const constraints = wb.workbookGradingConstraints([criterion], prompt);
        const input = {
          prompt,
          rubric: bankRubric ?? rubric,
          ...key,
          ...constraints,
          answer: answer.kind === 'text' ? answer.value : '',
          ...(attachments?.length ? { attachments } : {}),
          maximum: criterion.maximum,
          maxOutputTokens,
        };
        const authorizeSend = async (tx: k.ReadTransaction) => {
          await authorize(tx);
          await wb.assertWorkbookAssessmentConsent(k.createCommandReadContext(tx, activePolicy.purpose), scope, itemId);
        };
        const effect = await runEffect(
          db,
          {
            learner,
            ownerKind: 'derivation',
            ownerId: sealed.id,
            stepKey: JSON.stringify([itemId, criterion.criterionId]),
            label: 'workbook-assessment',
            input: { ...input, evaluator: criterion.evaluator, routeId },
          },
          async (providerEffectId, checkDispatch) => {
            const allow = await k.withLearnerLock(db, learnerScope, async tx => {
              await authorizeSend(tx);
              return route.reserve(tx, {
                learner,
                providerEffectId,
                maxOutputTokens,
                inputBytes: new TextEncoder().encode(JSON.stringify(input)).byteLength,
              });
            });
            if (!allow) return { providerEffectId, result: null, denied: true };
            const dispatch: WorkbookAssessmentDispatch = (send, authorizeRoute) =>
              dispatchLockedEffect(
                db,
                learner,
                checkDispatch,
                async tx => {
                  await authorizeSend(tx);
                  await authorizeRoute?.();
                },
                send,
                started => started,
              );
            const { itemId: _, ...scoringInput } = input;
            const scored = await dispatch(() => route.score({ providerEffectId, ...scoringInput }, dispatch));
            const metadata = scored as { usage?: unknown; servedModelAudit?: unknown } | null;
            const usage = completionUsage(metadata?.usage);
            const servedModelAudit = auditFromLedgerMeta(metadata?.servedModelAudit);
            return {
              providerEffectId,
              result: wb.boundedWorkbookReply(scored),
              denied: false,
              ...(usage ? { usage } : {}),
              ...(servedModelAudit ? { servedModelAudit } : {}),
            };
          },
          authorizeSend,
          independent ? { manifest: sealed.manifest, work: ref } : undefined,
        );
        const evaluation = wb.workbookEvaluation(
          key, criterion, input.answer, routeId, effect as Parameters<typeof wb.workbookEvaluation>[4],
          Boolean(attachments?.length), constraints,
        );
        return { ...evaluation, constraints };
      };
      const entries = release.items.flatMap(item => item.criteria.map(criterion => ({ item, criterion })));
      const evaluated: wb.WorkbookEvaluation[] = [];
      for (const local of [true, false]) {
        for (const [index, { item, criterion }] of entries.entries()) {
          if ((isBank && isLocalQuestionCriterion(criterion)) === local) evaluated[index] = await evaluate(item, criterion);
        }
      }
      await submit({ kind: 'value', value: wb.workbookAssessmentValue(release, submission, evaluated) });
    } catch (error) {
      if (!isAssessmentReadFailure(error)) throw error;
      await failWork(db, ref, tx =>
        k.markSlotFailed(tx, workbookAssessmentSlot, work.slotKey, { status: 'blocked', reason: assessmentInputsBlocked }),
      );
    }
  };
  return { afterFactsChanged, execute };
}
