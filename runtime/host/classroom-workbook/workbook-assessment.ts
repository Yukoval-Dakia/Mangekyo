import { createHash } from 'node:crypto';
import { resolveCodeSandboxRunner } from '@mangekyo/executor-code-sandbox';
import { completionUsage } from '@mangekyo/executor-llm-transport';
import { auditFromLedgerMeta } from '@mangekyo/executor-llm-transport/routing';
import { assessmentModelRoute, scoreWithAgent } from './workbook-assessment-agent.ts';
import { assessmentQualityIssues } from '@mangekyo/teaching/skills/assessment-skill';
import { gatherSnapshot, sealCandidate, submitCandidate, type CandidatePolicy } from '@mangekyo/kernel/host-api';
import * as k from '@mangekyo/kernel/host-api';
import { failWork, readReadyWork, readWork, requestCatalogedWork, runEffect, type WorkRef } from '@mangekyo/kernel/host-api';
import type { ReadVerifiedAssessmentPublicationEvidence } from '@mangekyo/module-activity/views/assessment-publication';
import { evaluateCodeSandboxCriterion, type CodeSandboxRunner } from './workbook-code-sandbox.ts';
import {
  evaluateBankCriterion, frozenWorkbookSubmission, isCodeTestSuiteCriterion, isLocalQuestionCriterion, resolveCriterionEvidence,
  workbookCriterionReview, workbookReviewAnswers,
} from '@mangekyo/module-activity/views/question-assessment';
import * as wb from '@mangekyo/module-activity/views/workbook-assessment-values';
import { parseAsset, questionAsset, questionSolutionFields } from '@mangekyo/module-content/views/asset-contract';
import type { AssessmentCriterion, AssessmentItem } from '@mangekyo/module-content/views/assessment';
import type { WorkbookAttachmentEvidence } from '@mangekyo/module-activity/views/workbook-attachments';
import {
  mayAssessItem, workbookAttempt, workbookAttemptType, workbookFormalAssessmentType, workbookPaper, workbookPaperType,
  type WorkbookAssessmentDestination, type WorkbookDraft,
} from '@mangekyo/module-activity/views/workbook-values';
import { dispatchLockedEffect, RequestError, storageRead } from '../core/index.ts';
import { manifestValid } from './shared.ts';
import {
  assessmentExecutionFailed, assessmentInputsBlocked, authorizeBankBasis, formalAssessmentSlotKey, isAssessmentReadFailure,
  readSavedWorkbookAssessment, type AssessmentScope,
} from '../core/workbook-assessment-read.ts';

export async function registerFormalAssessment(
  tx: k.DbTransaction,
  tick: k.Tick,
  policy: CandidatePolicy,
  release: k.FactSnapshot,
  submission: k.FactSnapshot,
  options?: { reuseSlot?: true | 'renewScope' },
) {
  const scope: AssessmentScope = {
    releaseRef: { id: release.ref.id, rev: release.ref.rev },
    submissionRef: { id: submission.ref.id, rev: submission.ref.rev },
    releaseEpoch: release.accessEpoch,
    submissionEpoch: submission.accessEpoch,
  };
  const slotType = policy.slot.type;
  const slotKey = formalAssessmentSlotKey(slotType, scope.releaseRef, scope.submissionRef);
  await requestCatalogedWork(tx, tick, { slotType, slotKey, deriver: policy.deriver }, JSON.stringify(scope), options);
}

export function createDefaultWorkbookAssessmentHost(
  options: Parameters<typeof scoreWithAgent>[0] = {},
): WorkbookAssessmentHost {
  return {
    async resolveAssessmentRoute(routeId, destination) {
      if (!/^[a-zA-Z0-9_./:@-]{1,128}$/.test(routeId)) return null;
      const model = await assessmentModelRoute(destination);
      if (!model) return null;
      return {
        id: routeId, automatic: model.automatic,
        reserve: async (_tx, charge) => charge.maxOutputTokens > 0 && charge.inputBytes <= 256 * 1024,
        score: scoreWithAgent(options, model.authorization),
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
  readonly automatic?: boolean;
  reserve(tx: k.DbTransaction, charge: RouteCharge): Promise<boolean>;
  score(
    input: ReturnType<typeof wb.workbookGradingConstraints> & {
      readonly providerEffectId: string;
      readonly prompt: string;
      readonly rubric: string;
      readonly criterionId: string;
      readonly maximum: number | null;
      readonly answer: string;
      readonly context?: k.JsonObject;
      readonly attachments?: readonly WorkbookAttachmentEvidence[];
      readonly maxOutputTokens: number;
    },
    dispatch: WorkbookAssessmentDispatch,
  ): Promise<k.Json>;
};
export type WorkbookAssessmentHost = {
  readonly readVerifiedEvidence?: ReadVerifiedAssessmentPublicationEvidence;
  readonly resolveAssessmentRoute?: (
    routeId: string, destination?: WorkbookAssessmentDestination,
  ) => Promise<WorkbookAssessmentRoute | null>;
  readonly runCodeSandbox?: CodeSandboxRunner;
  readonly onCompleted?: (tx: k.DbTransaction, tick: k.Tick, submissionId: k.FactId) => Promise<void>;
};
const propagation = k.createPropagationHooks([]);
const maxOutputTokens = 4096;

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
  const unfinishedFormalWork = (tx: k.DbTransaction, slotType: string) =>
    k.listWorkRows(tx, { slotTypes: [slotType], states: ['ready', 'waiting', 'blocked'] });
  const afterFactsChanged: k.CommandHooks['onFactsChanged'] = async (tx, tick, changes) => {
    const read = storageRead(tx);
    for (const { ref, kind, factType } of changes) {
      const publish = factType === workbookPaperType && kind === 'create';
      const paperGrant = factType === workbookPaperType && kind === 'set_purpose';
      const assess = factType === workbookAttemptType && (kind === 'create' || kind === 'correct' || kind === 'set_purpose');
      if (!publish && !paperGrant && !assess) continue;
      const fact = await read.fact(ref.id, { mode: 'following' });
      if (publish) {
        verifyPublication(workbookPaper(fact.value), safeHost.readVerifiedEvidence);
        continue;
      }
      if (paperGrant) {
        const paper = workbookPaper(fact.value);
        const release = paper.assessmentRelease?.releaseRef;
        if (!release) continue;
        const policy = wb.workbookAssessmentPolicyFor(paper);
        const frozen = await read.fact(release.id, { mode: 'pinned', rev: release.rev });
        for (const row of await unfinishedFormalWork(tx, policy.slot.type)) {
          const scope = row.slotScopeKeys as Partial<AssessmentScope> | null;
          if (
            scope?.releaseRef?.id !== release.id || scope.releaseRef.rev !== release.rev ||
            scope.releaseEpoch === frozen.accessEpoch || !scope.submissionRef?.id ||
            !Number.isInteger(scope.submissionRef.rev)
          ) continue;
          let attempt: k.FactSnapshot;
          try { attempt = await read.fact(k.factId(scope.submissionRef.id), { mode: 'following' }); }
          catch (error) { if (k.isFactUnavailable(error)) continue; throw error; }
          if (attempt.type !== workbookAttemptType || attempt.ref.rev !== scope.submissionRef.rev) continue;
          if (await readSavedWorkbookAssessment(tx, release, attempt, fact)) continue;
          await k.cancelPendingWork(tx, tick, [row], 'fact-access-changed', { includeBlockedSlotTypes: [policy.slot.type] });
          await registerFormalAssessment(tx, tick, policy, frozen, attempt, { reuseSlot: 'renewScope' });
        }
        continue;
      }
      const { paper } = workbookAttempt(fact.value);
      const release = paper.assessmentRelease?.releaseRef;
      if (!release) continue;
      const policy = wb.workbookAssessmentPolicyFor(paper);
      const frozen = await read.fact(release.id, { mode: 'pinned', rev: release.rev });
      if (kind === 'set_purpose') {
        const currentPaper = await read.fact(release.id, { mode: 'following' });
        if (await readSavedWorkbookAssessment(tx, release, fact, currentPaper)) continue;
        const superseded = (await unfinishedFormalWork(tx, policy.slot.type)).filter(row => {
          const scope = row.slotScopeKeys as Partial<AssessmentScope> | null;
          return scope?.submissionRef?.id === fact.ref.id &&
            Number.isInteger(scope.submissionRef.rev) && scope.submissionRef.rev < fact.ref.rev;
        });
        if (superseded.length) {
          await k.cancelPendingWork(tx, tick, superseded, 'fact-access-changed', { includeBlockedSlotTypes: [policy.slot.type] });
        }
      }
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
      const { release, submission, questions, questionAttachments, consent, independent, assessmentDestination } =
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
        if (isBank && !review) {
          return { outcome: local ?? { itemId, criterionId: criterion.criterionId, state: 'ungradable', reason: '题库评估方法不可用。' } };
        }
        const resolved = resolveCriterionEvidence(item, criterion, submission);
        if (!resolved.ready) {
          const { outcome } = resolved;
          return { outcome: outcome.state === 'unsubmitted' ? { ...outcome, reason: '未交此作答位。' } : outcome };
        }
        const { key } = resolved;
        const attachments = questionAttachments?.[itemId];
        const question = questions[itemId]!;
        const { prompt } = question;
        const parameters = k.isRecord(criterion.parameters) ? criterion.parameters : {};
        const bankRubric = typeof parameters.rubric === 'string' ? parameters.rubric : undefined;
        const routeId = typeof parameters.routeId === 'string' ? parameters.routeId : 'assessment';
        const explicit = mayAssessItem(consent, itemId);
        const pending = (reason: string) => ({
          outcome: review?.kind === 'fast-pass' ? { ...local!, reason } :
            { ...key, state: 'blocked' as const, reason },
        });
        const missingConsent = '本次提交缺少外发评阅授权。';
        if (!explicit && Array.isArray(consent)) return pending(missingConsent);
        const route = await safeHost.resolveAssessmentRoute?.(routeId, explicit ? assessmentDestination : undefined);
        if (!route || routeId !== route.id) return pending('暂无可用且已获准的批改模型。');
        const automatic = route.automatic === true && consent === false;
        if (!explicit && !automatic) return pending(missingConsent);
        const itemAnswers = workbookReviewAnswers(item, criterion, submission);
        const attachmentOnly = resolved.answers.every(value => value.kind === 'attachment');
        const answer = attachmentOnly ? '' : resolved.answers.length === 1 && resolved.answers[0]?.kind === 'text'
          ? resolved.answers[0].value : JSON.stringify(itemAnswers);
        if (!answer.trim() && !attachments?.length) {
          return { outcome: { ...key, state: 'insufficient-evidence', reason: '这道题缺少可核对的作答。' } };
        }
        const constraints = wb.workbookGradingConstraints([criterion], prompt);
        const { diagnosticRules: _diagnostics, routeId: _route, ...targets } = parameters;
        const reference = question.source && await db.snapshot(learnerScope, async tx => {
          await authorize(tx);
          const read = storageRead(tx);
          const source = await read.fact(k.factId(question.source!.id), {
            mode: 'pinned', rev: question.source!.rev, requirePurpose: 'teaching',
          });
          const asset = questionAsset(source.value);
          const discipline = await Promise.all((asset.basis ?? []).filter(basis => basis.type === 'content.disciplineContext').map(
            async basis => {
              const snapshot = await read.fact(basis.id, { mode: 'pinned', rev: basis.rev, requirePurpose: 'teaching' });
              const value = parseAsset(snapshot.value);
              return value.kind === 'discipline' && value.discipline_context
                ? { subject: value.title, ...value.discipline_context } : null;
            },
          ));
          return { ...questionSolutionFields(asset), discipline: discipline.filter(value => value !== null) };
        });
        const context = {
          ...(reference?.answer || question.reference ? { referenceSolution: reference?.answer ?? question.reference } : {}),
          ...(reference?.rubric && { scoringGuidance: reference.rubric }),
          ...(reference?.discipline.length && { disciplineContext: reference.discipline }),
          itemAnswers, inputs: criterion.inputs, criteria: { evaluator: criterion.evaluator, targets },
          ...(review?.kind === 'fast-pass' && { escalation: review.escalation }),
        };
        if (!k.isJson(context)) throw new Error('批改上下文格式无效。');
        const input = {
          prompt, rubric: bankRubric ?? question.rubric ?? reference?.rubric ?? '按题意和已保存的要求核对实际作答。',
          ...key, ...constraints, answer, context: context as k.JsonObject,
          ...(attachments?.length ? { attachments } : {}),
          maximum: criterion.maximum, maxOutputTokens,
        };
        const authorizeSend = async (tx: k.ReadTransaction) => {
          await authorize(tx);
          await wb.assertWorkbookAssessmentConsent(k.createCommandReadContext(tx, activePolicy.purpose), scope, itemId, automatic);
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
            const metadata = scored as { usage?: unknown; servedModelAudit?: unknown; qualitySignals?: unknown } | null;
            const qualitySignals = assessmentQualityIssues(metadata?.qualitySignals);
            const usage = completionUsage(metadata?.usage);
            const servedModelAudit = auditFromLedgerMeta(metadata?.servedModelAudit);
            return {
              providerEffectId,
              result: k.isRecord(scored) && scored.state === 'route-unavailable' ? { state: scored.state } : wb.boundedWorkbookReply(scored),
              denied: false,
              ...(qualitySignals?.length && { questionQuality: {
                source: question.source ?? scope.releaseRef, itemId, criterionId: criterion.criterionId, signals: qualitySignals,
              } }),
              ...(usage ? { usage } : {}),
              ...(servedModelAudit ? { servedModelAudit } : {}),
            };
          },
          authorizeSend,
          independent ? { manifest: sealed.manifest, work: ref } : undefined,
        ).catch((error: unknown) => {
          if (error instanceof k.EffectIdentityMismatch) return { kind: 'unknown' as const, providerEffectId: null };
          throw error;
        });
        if (effect.kind === 'done' && k.isRecord(effect.result) && k.isRecord(effect.result.result) &&
            effect.result.result.state === 'route-unavailable') return pending('暂无可用且已获准的批改模型。');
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
