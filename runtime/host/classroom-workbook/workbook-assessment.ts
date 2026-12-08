import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { completionUsage } from '@mangekyo/executor-llm-transport';
import { auditFromLedgerMeta } from '@mangekyo/executor-llm-transport/routing';
import { isLocalZeroCostProvider } from '../../../executors/teaching/authoring-shared.ts';
import { assessWithAgent } from '../../../executors/teaching/skills/assessment-skill.ts';
import { sealCandidate, submitCandidate, type CandidatePolicy } from '../../../kernel/src/derivations/candidate.ts';
import { gatherSnapshot } from '../../../kernel/src/derivations/gather.ts';
import * as k from '../../../kernel/src/host-api.ts';
import { failWork, readReadyWork, readWork, requestCatalogedWork, runEffect, type WorkRef } from '../../../kernel/src/work/index.ts';
import type { ReadVerifiedAssessmentPublicationEvidence } from '../../../modules/activity/views/assessment-publication.ts';
import {
  settledAssessmentState,
  type AssessmentRelease,
  type AssessmentRevisionRef,
  type FormalAssessmentValue,
} from '../../../modules/activity/views/assessment-values.ts';
import {
  evaluateCodeSandboxCriterion,
  isSandboxBankCriterion,
  type CodeSandboxRunner,
} from '../../../modules/activity/code-sandbox-assessment.ts';
import { storagePurpose } from '../../../modules/activity/library-values.ts';
import {
  evaluateBankCriterion,
  frozenWorkbookSubmission,
  isLocalQuestionCriterion,
} from '../../../modules/activity/question-assessment.ts';
import * as wb from '../../../modules/activity/workbook-assessment-values.ts';
import {
  verifyWorkbookAttachmentManifestInputs,
  type WorkbookAttachmentEvidence,
} from '../../../modules/activity/views/workbook-attachments.ts';
import { readFrozenWorkbookBank } from '../../../modules/activity/workbook-bank.ts';
import {
  mayAssessItem,
  workbookAttempt,
  workbookAttemptType,
  workbookPaper,
  workbookPaperType,
  WorkbookSourceMismatch,
  type WorkbookDraft,
} from '../../../modules/activity/views/workbook-values.ts';
import { manifestEpochsMatch, projectFormalAssessmentFallback } from '../../../modules/learner/diagnosis-slice.ts';
import { dispatchLockedEffect, loadSettings, RequestError, runAuthorizedModelRoute, stableId, storageRead } from '../core/index.ts';
import { factReader, grantsPurpose, manifestValid, manifestValidFor } from './shared.ts';

export const assessmentExecutionFailed = '自动评估执行失败。';
export const assessmentInputsBlocked = '冻结依据已变化或不可读取。';
export type AssessmentScope = {
  releaseRef: AssessmentRevisionRef;
  submissionRef: AssessmentRevisionRef;
  releaseEpoch: string;
  submissionEpoch: string;
};

export const formalAssessmentSlotKey = (type: string, release: AssessmentRevisionRef, submission: AssessmentRevisionRef) =>
  stableId(type, release.id, String(release.rev), submission.id, String(submission.rev));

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
  await requestCatalogedWork(
    tx,
    tick,
    {
      slotType: policy.slot.type,
      slotKey: formalAssessmentSlotKey(policy.slot.type, scope.releaseRef, scope.submissionRef),
      deriver: policy.deriver,
    },
    JSON.stringify(scope),
  );
}

export async function readFormalAssessment(
  tx: k.ReadTransaction,
  type: string,
  releaseRef: AssessmentRevisionRef,
  submissionRef: AssessmentRevisionRef,
  purpose: string,
  expectedEpochs?: { readonly releaseEpoch?: string; readonly submissionEpoch?: string },
) {
  const slotKey = formalAssessmentSlotKey(type, releaseRef, submissionRef);
  const [status, current] = await Promise.all([
    k.readSlotStatus(tx, type, slotKey),
    k.readEffectiveDerivation(tx, { slotType: type, slotKey, requireCurrent: true }),
  ]);
  const refs = { releaseRef, submissionRef };
  const envelope = current?.value as { kind?: string; value?: FormalAssessmentValue } | null | undefined;
  if (current && envelope?.kind === 'value' && envelope.value) {
    const manifest = k.parseManifest(current.manifest);
    if (
      !(await manifestValidFor(tx, manifest, purpose)) ||
      !manifestEpochsMatch(manifest, releaseRef.id, submissionRef.id, expectedEpochs)
    ) {
      return { ...refs, state: 'blocked' as const, reason: assessmentInputsBlocked, score: null };
    }
    return { ...refs, ...envelope.value, state: settledAssessmentState(envelope.value), derivationId: current.id };
  }
  return projectFormalAssessmentFallback(
    status ? { last_error: status.lastError as { readonly status: string; readonly reason: string } | null } : undefined,
    refs,
    assessmentExecutionFailed,
  );
}

export function createDefaultWorkbookAssessmentHost(): WorkbookAssessmentHost {
  return {
    async resolveAssessmentRoute(routeId: string): Promise<WorkbookAssessmentRoute | null> {
      if (!/^[a-zA-Z0-9_./:@-]{1,128}$/.test(routeId)) return null;
      const settings = await loadSettings('assessment').catch(() => undefined);
      if (!settings?.baseUrl || !(settings.apiKey.trim() || isLocalZeroCostProvider(settings))) return null;
      return {
        id: routeId,
        reserve: async (_tx, charge) => charge.maxOutputTokens > 0 && charge.inputBytes <= 256 * 1024,
        async score(
          { providerEffectId, prompt, rubric, maximum, answer, moduleScope, requiredActor, criterionRef, paragraphs },
          dispatch,
        ): Promise<k.Json> {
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
          const earned =
            result.score?.earned ??
            (maximum !== null
              ? result.verdict === 'correct'
                ? maximum
                : result.verdict === 'partial'
                  ? Math.round((maximum / 2) * 100) / 100
                  : 0
              : null);
          const quote = result.evidence[0]?.trim() || answer.trim().slice(0, 160);
          return {
            state: maximum === null ? 'qualitative' : 'scored',
            ...modelReceipt,
            feedback: result.feedback || '已按评分标准完成评阅。',
            ...(quote ? { quote } : {}),
            ...(result.materialEvidence
              ? { materialEvidence: result.materialEvidence.map(link => ({ ...link, charSpan: [...link.charSpan] })) }
              : {}),
            ...(earned !== null ? { earned } : {}),
            ...(result.errorStage ? { error_stage: result.errorStage } : {}),
          };
        },
      };
    },
  };
}

export const workbookAssessmentSlot = 'activity.workbookFormalAssessment';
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
};
export type WorkbookAssessmentReadAccess = {
  readonly purpose?: string;
  readonly maySend?: (fact: k.FactSnapshot) => boolean;
  readonly releaseEpoch?: string;
  readonly submissionEpoch?: string;
};
const propagation = k.createPropagationHooks([]);
const maxOutputTokens = 512;
const isAssessmentReadFailure = (error: unknown) =>
  k.isFactUnavailable(error) || error instanceof WorkbookSourceMismatch || error instanceof wb.AssessmentInputUnavailable;

async function authorizeBankBasis(
  tx: k.ReadTransaction,
  release: AssessmentRevisionRef,
  purpose = storagePurpose,
  maySend?: (fact: k.FactSnapshot) => boolean,
) {
  const read = factReader(tx, purpose, maySend);
  const paper = await read.fact(release.id, { mode: 'pinned', rev: release.rev });
  if (paper.type !== workbookPaperType) throw new wb.AssessmentInputUnavailable();
  await readFrozenWorkbookBank(read, workbookPaper(paper.value));
}

export const prepareWorkbookRelease = (value: unknown, paperId: k.FactId, draft: WorkbookDraft) =>
  wb.prepareWorkbookRelease(value, paperId, draft, text => createHash('sha256').update(text).digest('hex'));

export function openWorkbookAssessment(db: k.Db, host: WorkbookAssessmentHost = {}) {
  const image = process.env.MANGEKYO_CODE_SANDBOX_IMAGE?.trim();
  const safeHost: WorkbookAssessmentHost = !host.runCodeSandbox
    ? host
    : {
        ...host,
        runCodeSandbox: input =>
          process.env.NODE_ENV === 'production' && !image
            ? Promise.reject(new Error('生产环境代码沙箱必须配置隔离容器镜像。'))
            : host.runCodeSandbox!(image ? { ...input, mode: 'container', containerImage: image } : input),
      };
  const afterFactsChanged: k.CommandHooks['onFactsChanged'] = async (tx, tick, changes) => {
    const read = storageRead(tx);
    for (const { ref, kind, factType } of changes) {
      if (factType === workbookPaperType && kind === 'create') {
        const review = wb.checkWorkbookPublication(
          workbookPaper((await read.fact(ref.id, { mode: 'following' })).value),
          safeHost.readVerifiedEvidence,
        );
        if (review?.state === 'needs-review')
          throw new RequestError(409, '发放需要独立核验。' + review.issues.map(issue => issue.reason).join(' '));
      }
      if (factType !== workbookAttemptType || (kind !== 'create' && kind !== 'correct')) continue;
      const fact = await read.fact(ref.id, { mode: 'following' });
      const attempt = workbookAttempt(fact.value);
      const release = attempt.paper.assessmentRelease;
      if (release)
        await registerFormalAssessment(
          tx,
          tick,
          wb.workbookAssessmentPolicyFor(attempt.paper),
          await read.fact(release.releaseRef.id, { mode: 'pinned', rev: release.releaseRef.rev }),
          fact,
        );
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
    const checkedDb: k.Db = isBank
      ? {
          ...db,
          snapshot: (s, read, options) =>
            db.snapshot(
              s,
              async tx => {
                await authorizeBankBasis(tx, scope.releaseRef);
                return read(tx);
              },
              options,
            ),
          tx: (s, run) =>
            db.tx(s, async tx => {
              await k.lockLearner(tx, tx.learner);
              await authorizeBankBasis(tx, scope.releaseRef);
              return run(tx);
            }),
        }
      : db;
    const submit = (policy: CandidatePolicy, id: k.DerivationId, value: unknown) =>
      submitCandidate(checkedDb, ref, policy, id, value, propagation);
    try {
      const gathered = await gatherSnapshot(checkedDb, { learner, purpose: activePolicy.purpose }, ({ read }) =>
        wb.gatherWorkbookAssessment(read, scope, isAssessmentReadFailure),
      );
      const sealed = await sealCandidate(checkedDb, ref, activePolicy, gathered);
      if (sealed.kind !== 'sealed') return;
      if (terminalFailure) return void (await submit(activePolicy, sealed.id, { kind: 'failed', reason: assessmentExecutionFailed }));
      const {
        release,
        submission,
        questions,
        questionAttachments,
        consent: granted,
        independent,
      } = sealed.plan.data as wb.FrozenWorkbookAssessmentInputs;
      const authorize = async (tx: k.ReadTransaction) => {
        if (isBank) await authorizeBankBasis(tx, scope.releaseRef);
        if (!(await readReadyWork(tx, ref)) || !(await manifestValid(tx, sealed.manifest))) throw new wb.AssessmentInputUnavailable();
      };
      const evaluated: wb.WorkbookEvaluation[] = [];
      for (const item of release.items) {
        const { itemId } = item;
        for (const criterion of item.criteria) {
          if (isBank && isLocalQuestionCriterion(criterion)) {
            if (isSandboxBankCriterion(criterion)) await checkedDb.snapshot(learnerScope, authorize);
            evaluated.push({
              outcome: isSandboxBankCriterion(criterion)
                ? await evaluateCodeSandboxCriterion(item, criterion, submission, safeHost.runCodeSandbox)
                : evaluateBankCriterion(item, criterion, submission),
            });
            continue;
          }
          const answer = submission.answers.find(entry => entry.itemId === itemId)?.value;
          const attachments = questionAttachments?.[itemId];
          const key = { itemId, criterionId: criterion.criterionId };
          if (answer?.kind !== 'text' && !(answer?.kind === 'attachment' && attachments?.length)) {
            evaluated.push({ outcome: { ...key, state: 'unsubmitted', reason: '未交此作答位。' } });
            continue;
          }
          const { routeId } = criterion.parameters as { routeId: string };
          const consent = mayAssessItem(granted, itemId);
          const route = consent ? await safeHost.resolveAssessmentRoute?.(routeId) : null;
          if (!route || routeId !== route.id) {
            evaluated.push({
              outcome: { ...key, state: 'blocked', reason: !consent ? '本次提交缺少外发评阅授权。' : '自动评估路由或凭据不可用。' },
            });
            continue;
          }
          const { prompt, rubric } = questions[itemId]!;
          const constraints = wb.workbookGradingConstraints([criterion], prompt);
          const input = {
            prompt,
            rubric,
            ...key,
            ...constraints,
            answer: answer?.kind === 'text' ? answer.value : '',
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
              const allow = await db.tx(learnerScope, async tx => {
                await k.lockLearner(tx, learner);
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
          evaluated.push({
            ...wb.workbookEvaluation(
              key,
              criterion,
              input.answer,
              routeId,
              effect as Parameters<typeof wb.workbookEvaluation>[4],
              Boolean(attachments?.length),
              constraints,
            ),
            constraints,
          });
        }
      }
      await submit(activePolicy, sealed.id, { kind: 'value', value: wb.workbookAssessmentValue(release, submission, evaluated) });
    } catch (error) {
      if (!isAssessmentReadFailure(error)) throw error;
      await failWork(db, ref, tx =>
        k.markSlotFailed(tx, workbookAssessmentSlot, work.slotKey, { status: 'blocked', reason: assessmentInputsBlocked }),
      );
    }
  };
  return { afterFactsChanged, execute };
}

export async function readSavedWorkbookAssessment(
  tx: k.ReadTransaction,
  releaseRef: AssessmentRevisionRef,
  submission: k.FactSnapshot,
  paper: k.FactSnapshot,
  cutoff?: k.Tick,
  requiredPurpose = storagePurpose,
  maySend?: (fact: k.FactSnapshot) => boolean,
) {
  if (paper.ref.id !== releaseRef.id || submission.type !== workbookAttemptType || paper.type !== workbookPaperType) return;
  const selectedPolicy = wb.workbookAssessmentPolicyFor(workbookPaper(paper.value));
  if (
    ![paper, submission].every(
      f => grantsPurpose(f.purpose, selectedPolicy.purpose) && grantsPurpose(f.purpose, requiredPurpose) && (!maySend || maySend(f)),
    )
  )
    return;
  if (selectedPolicy === wb.workbookBankAssessmentPolicy) await authorizeBankBasis(tx, releaseRef, requiredPurpose, maySend);
  const expectedRelease = JSON.parse(JSON.stringify(releaseRef)) as unknown;
  const bestSlot = (await k.listSlotStates(tx, { slotTypes: [workbookAssessmentSlot] }))
    .map(slot => ({ slot, scope: slot.scopeKeys as Partial<AssessmentScope> | null }))
    .filter((e): e is { slot: Awaited<ReturnType<typeof k.listSlotStates>>[number]; scope: AssessmentScope } => {
      const subRev = Number(e.scope?.submissionRef?.rev);
      return Boolean(
        e.scope?.releaseRef && isDeepStrictEqual(e.scope.releaseRef, expectedRelease) &&
        e.scope.submissionRef?.id === submission.ref.id && Number.isInteger(subRev) && subRev <= submission.ref.rev,
      );
    })
    .sort((a, b) => Number(b.scope.submissionRef.rev) - Number(a.scope.submissionRef.rev))[0];
  const derivId = bestSlot?.slot.currentId ?? bestSlot?.slot.lastId;
  if (!bestSlot || !derivId) return;
  const [deriv] = await k.readSlotDerivations(tx, {
    slotTypes: [workbookAssessmentSlot], slotKey: bestSlot.slot.slotKey, id: derivId, derivers: [selectedPolicy.deriver],
    isShadow: false, limit: 1,
  });
  if (!deriv) return;
  const stateOk =
    (deriv.id === bestSlot.slot.currentId && deriv.lifecycle === 'effective' && deriv.invalidatedTick === null) ||
    (bestSlot.slot.currentId === null && deriv.lifecycle === 'stale' &&
      (deriv.error as { reason?: unknown } | null)?.reason === 'fact-access-changed');
  const usable =
    stateOk && isDeepStrictEqual(deriv.scopeKeys, bestSlot.slot.scopeKeys) && deriv.effectiveTick !== null &&
    BigInt(deriv.effectiveTick) >= BigInt(deriv.gatherTick) && deriv.selectionEndedTick === null &&
    (cutoff === undefined || BigInt(deriv.effectiveTick) <= BigInt(cutoff));
  const envelope = usable ? (deriv.value as { kind?: unknown; value?: FormalAssessmentValue } | null) : null;
  if (envelope?.kind !== 'value' || !envelope.value) return;
  const { value } = envelope;
  const { submissionRef, releaseEpoch, submissionEpoch } = bestSlot.scope;
  if (!wb.sameAssessmentRef(value.result.releaseRef, releaseRef) || !wb.sameAssessmentRef(value.result.submissionRef, submissionRef))
    return;
  const manifest = k.parseManifest(deriv.manifest);
  if (manifest.learner !== tx.learner || manifest.purpose !== selectedPolicy.purpose || manifest.inputs.length < 2) return;
  for (const [original, current, epoch, mode] of [
    [releaseRef, paper.ref, releaseEpoch, 'pinned'],
    [submissionRef, submission.ref, submissionEpoch, 'following'],
  ] as const) {
    if (
      !manifest.inputs.some(
        input =>
          input.kind === 'fact' &&
          input.id === original.id &&
          input.rev === original.rev &&
          input.accessEpoch === epoch &&
          input.mode === mode,
      ) ||
      !(await k.revisionsOnlyChangeGrants(tx, original.id, original.rev, current.rev))
    )
      return;
  }
  const extra = manifest.inputs.filter(
    input =>
      !(
        input.kind === 'fact' &&
        ((input.id === releaseRef.id && input.mode === 'pinned') || (input.id === submissionRef.id && input.mode === 'following'))
      ),
  );
  if (
    extra.length !== manifest.inputs.length - 2 ||
    (extra.length &&
      !(await verifyWorkbookAttachmentManifestInputs(
        k.createCommandReadContext(tx, selectedPolicy.purpose),
        extra,
        isAssessmentReadFailure,
      )))
  )
    return;
  return {
    ...(selectedPolicy === wb.workbookBankAssessmentPolicy ? wb.publicBankAssessment(value) : value),
    releaseRef,
    submissionRef,
    state: settledAssessmentState(value),
    derivationId: deriv.id,
  };
}

export async function readWorkbookAssessment(
  tx: k.ReadTransaction,
  release: AssessmentRelease,
  submissionRef: AssessmentRevisionRef,
  access?: WorkbookAssessmentReadAccess,
) {
  const use = access?.purpose ?? storagePurpose;
  const maySend = access?.maySend;
  const bank = release.items.some(item =>
    item.criteria.some(criterion => isLocalQuestionCriterion(criterion) || criterion.source.ref.id !== release.releaseRef.id),
  );
  const blocked = {
    releaseRef: release.releaseRef,
    submissionRef,
    state: 'blocked' as const,
    reason: assessmentInputsBlocked,
    score: null,
  };
  const openPair = async () => {
    const read = factReader(tx, use, maySend);
    const [submission, paper] = await Promise.all([
      read.fact(k.factId(submissionRef.id), { mode: 'following' }),
      read.fact(k.factId(release.releaseRef.id), { mode: 'following' }),
    ]);
    return { submission, paper };
  };
  let opened: { submission: k.FactSnapshot; paper: k.FactSnapshot } | undefined;
  try {
    if (bank) await authorizeBankBasis(tx, release.releaseRef, use, maySend);
    if (access) {
      opened = await openPair();
      if (
        !wb.sameAssessmentRef(opened.submission.ref, submissionRef) ||
        (access.releaseEpoch !== undefined && opened.paper.accessEpoch !== access.releaseEpoch) ||
        (access.submissionEpoch !== undefined && opened.submission.accessEpoch !== access.submissionEpoch)
      )
        return blocked;
    }
  } catch (error) {
    if (!isAssessmentReadFailure(error)) throw error;
    return blocked;
  }
  const result = await readFormalAssessment(
    tx,
    workbookAssessmentSlot,
    release.releaseRef,
    submissionRef,
    use,
    opened ? { releaseEpoch: opened.paper.accessEpoch, submissionEpoch: opened.submission.accessEpoch } : undefined,
  );
  if (bank && 'criteria' in result && result.criteria) return { ...result, ...wb.publicBankAssessment(result) };
  if (result.state !== 'blocked' || 'derivationId' in result) return result;
  try {
    const { submission, paper } = opened ?? (await openPair());
    if (wb.sameAssessmentRef(submission.ref, submissionRef))
      return (await readSavedWorkbookAssessment(tx, release.releaseRef, submission, paper, undefined, use, maySend)) ?? result;
  } catch (error) {
    if (!isAssessmentReadFailure(error)) throw error;
  }
  return result;
}
