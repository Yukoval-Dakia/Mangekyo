import { createHash } from 'node:crypto';
import { completionUsage } from '@mangekyo/executor-llm-transport';
import { auditFromLedgerMeta } from '@mangekyo/executor-llm-transport/routing';
import { revisionsOnlyChangeGrants } from '../../kernel/src/commands/fact-collection.ts';
import { bindAssessmentExecution } from '../../kernel/src/derivations/studio-assessment-execution.ts';
import {
  createAuthorizedFactReader, createCommandReadContext, createLearnerHost, createPropagationHooks, factId,
  FactNotFoundError, FactReadDeniedError, isFactNotFound, isFactReadDenied, parseManifest,
  revalidateManifest,
  type CommandHooks, type Db, type DbTransaction, type FactId, type FactSnapshot, type Json,
  type ReadTransaction, type Tick,
} from '../../kernel/src/host-api.ts';
import type { WorkRef } from '../../kernel/src/work/index.ts';
import type { ReadVerifiedAssessmentPublicationEvidence } from '../../modules/activity/assessment-publication.ts';
import {
  settledAssessmentState, type AssessmentRelease, type AssessmentRevisionRef, type FormalAssessmentValue,
} from '../../modules/activity/assessment-values.ts';
import {
  evaluateCodeSandboxCriterion, isSandboxBankCriterion, type CodeSandboxRunner,
} from '../../modules/activity/code-sandbox-assessment.ts';
import { storagePurpose } from '../../modules/activity/library-values.ts';
import {
  evaluateBankCriterion, frozenWorkbookSubmission, isLocalQuestionCriterion,
} from '../../modules/activity/question-assessment.ts';
import {
  AssessmentInputUnavailable, assertWorkbookAssessmentConsent, boundedWorkbookReply, checkWorkbookPublication, gatherWorkbookAssessment,
  prepareWorkbookRelease as prepareRelease, publicBankAssessment, sameAssessmentRef as sameRef,
  workbookAssessmentPolicy as policy, workbookAssessmentPolicyFor as assessmentPolicy,
  workbookAssessmentValue, workbookBankAssessmentPolicy as bankPolicy, workbookEvaluation,
  workbookGradingConstraints, workbookTextEvaluator, type FrozenWorkbookAssessmentInputs, type WorkbookEvaluation,
} from '../../modules/activity/workbook-assessment-values.ts';
import { verifyWorkbookAttachmentManifestInputs, type WorkbookAttachmentEvidence } from '../../modules/activity/workbook-attachments.ts';
import { readFrozenWorkbookBank } from '../../modules/activity/workbook-bank.ts';
import {
  mayAssessItem, workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType, WorkbookSourceMismatch,
  type WorkbookDraft,
} from '../../modules/activity/workbook-values.ts';
import { registerStudioService } from '../host-core/context.ts';
import { RequestError } from '../host-core/endpoint-kit.ts';
import {
  assessmentExecutionFailed, assessmentInputsBlocked, readFormalAssessment, registerFormalAssessment,
  type AssessmentScope,
} from './formal-assessment.ts';

export const workbookAssessmentSlot = 'activity.workbookFormalAssessment';
export { workbookTextEvaluator, frozenWorkbookSubmission as frozenSubmission };

type RouteCharge = {
  readonly learner: string;
  readonly providerEffectId: string;
  readonly maxOutputTokens: number;
  readonly inputBytes: number;
};

export type WorkbookAssessmentRoute = {
  readonly id: string;
  reserve(tx: DbTransaction, charge: RouteCharge): Promise<boolean>;
  /** Use dispatch at the transport boundary for every provider request, including retries. */
  score(input: ReturnType<typeof workbookGradingConstraints> & {
    readonly providerEffectId: string;
    readonly prompt: string;
    readonly rubric: string;
    readonly criterionId: string;
    readonly maximum: number | null;
    readonly answer: string;
    readonly attachments?: readonly WorkbookAttachmentEvidence[];
    readonly maxOutputTokens: number;
  }, dispatch: WorkbookAssessmentDispatch): Promise<Json>;
};

export type WorkbookAssessmentDispatch = <T>(send: () => Promise<T>, authorizeRoute?: () => Promise<void>) => Promise<T>;

export type WorkbookAssessmentHost = {
  readonly readVerifiedEvidence?: ReadVerifiedAssessmentPublicationEvidence;
  readonly resolveAssessmentRoute?: (routeId: string) => Promise<WorkbookAssessmentRoute | null>;
  readonly runCodeSandbox?: CodeSandboxRunner;
};

export type WorkbookAssessmentReadAccess = {
  readonly purpose?: string;
  readonly maySend?: (fact: FactSnapshot) => boolean;
  readonly releaseEpoch?: string;
  readonly submissionEpoch?: string;
};

type SavedAssessmentRow = {
  id: string;
  scope_keys: AssessmentScope;
  manifest: unknown;
  value: { kind: 'value'; value: FormalAssessmentValue } | null;
};

const propagation = createPropagationHooks([]);
const maxOutputTokens = 512;
const effectLabel = 'workbook-assessment';

const SAVED_ASSESSMENT_SQL = `SELECT d.id, s.scope_keys, d.manifest, d.value FROM slot_state s
 LEFT JOIN derivations d ON (d.learner_id,d.slot_type,d.slot_key,d.id)=(s.learner_id,s.slot_type,s.slot_key,COALESCE(s.current_id,s.last_id))
   AND NOT d.is_shadow AND d.deriver=$6 AND d.scope_keys=s.scope_keys AND d.effective_tick>=d.gather_tick AND d.selection_ended_tick IS NULL
   AND ($7::bigint IS NULL OR d.effective_tick<=$7::bigint)
   AND ((d.id=s.current_id AND d.lifecycle='effective' AND d.invalidated_tick IS NULL) OR (s.current_id IS NULL AND d.lifecycle='stale' AND d.error->>'reason'='fact-access-changed'))
 WHERE s.learner_id=$1 AND s.slot_type=$2 AND s.scope_keys->'releaseRef'=$3::jsonb AND s.scope_keys->'submissionRef'->>'id'=$4 AND (s.scope_keys->'submissionRef'->>'rev')::int<=$5
 ORDER BY (s.scope_keys->'submissionRef'->>'rev')::int DESC LIMIT 1`;

const querySavedAssessment = async (
  tx: ReadTransaction,
  releaseRef: AssessmentRevisionRef,
  submission: FactSnapshot,
  deriver: string,
  cutoff?: Tick,
) => (await tx.query<SavedAssessmentRow>(
  SAVED_ASSESSMENT_SQL,
  [tx.learner, workbookAssessmentSlot, JSON.stringify(releaseRef), submission.ref.id, submission.ref.rev, deriver, cutoff ?? null],
)).rows[0];

const isAssessmentReadFailure = (error: unknown) =>
  isFactNotFound(error) || isFactReadDenied(error) ||
  error instanceof FactNotFoundError || error instanceof FactReadDeniedError ||
  error instanceof WorkbookSourceMismatch || error instanceof AssessmentInputUnavailable;

async function authorizeBankBasis(
  tx: ReadTransaction,
  release: AssessmentRevisionRef,
  purpose = storagePurpose,
  maySend?: (fact: FactSnapshot) => boolean,
) {
  const read = maySend ? createAuthorizedFactReader(tx, purpose, maySend) : createCommandReadContext(tx, purpose);
  const paper = await read.fact(release.id, { mode: 'pinned', rev: release.rev });
  if (paper.type !== workbookPaperType) throw new AssessmentInputUnavailable();
  await readFrozenWorkbookBank(read, workbookPaper(paper.value));
}

export function prepareWorkbookRelease(value: unknown, paperId: FactId, draft: WorkbookDraft) {
  return prepareRelease(value, paperId, draft, text => createHash('sha256').update(text).digest('hex'));
}

export function openWorkbookAssessment(db: Db, host: WorkbookAssessmentHost = {}) {
  const image = process.env.MANGEKYO_CODE_SANDBOX_IMAGE?.trim();
  const safeHost: WorkbookAssessmentHost = !host.runCodeSandbox ? host : {
    ...host,
    runCodeSandbox: input => process.env.NODE_ENV === 'production' && !image
      ? Promise.reject(new Error('生产环境代码沙箱必须配置隔离容器镜像。'))
      : host.runCodeSandbox!(image ? { ...input, mode: 'container', containerImage: image } : input),
  };

  const afterFactsChanged: CommandHooks['onFactsChanged'] = async (tx, tick, changes) => {
    const read = createCommandReadContext(tx, storagePurpose);
    for (const { ref, kind, factType } of changes) {
      if (factType === workbookPaperType && kind === 'create') {
        const paper = workbookPaper((await read.fact(ref.id, { mode: 'following' })).value);
        const review = checkWorkbookPublication(paper, safeHost.readVerifiedEvidence);
        if (review?.state === 'needs-review') {
          throw new RequestError(409, '发放需要独立核验。' + review.issues.map(issue => issue.reason).join(' '));
        }
      }
      if (factType !== workbookAttemptType || (kind !== 'create' && kind !== 'correct')) continue;
      const fact = await read.fact(ref.id, { mode: 'following' });
      const attempt = workbookAttempt(fact.value);
      const release = attempt.paper.assessmentRelease;
      if (!release) continue;
      const paper = await read.fact(release.releaseRef.id, { mode: 'pinned', rev: release.releaseRef.rev });
      await registerFormalAssessment(tx, tick, assessmentPolicy(attempt.paper), paper, fact);
    }
  };

  const execute = async (ref: WorkRef, terminalFailure = false) => {
    const execution = bindAssessmentExecution<AssessmentScope>(db, ref, propagation, workbookAssessmentSlot);
    const { learner } = execution;
    const work = await execution.readWork();
    if (work?.slotType !== workbookAssessmentSlot) return;
    const activePolicy = work.deriver === bankPolicy.deriver ? bankPolicy : policy;
    if (work.deriver !== activePolicy.deriver) return;
    const scope = await execution.readScope(work.slotKey);
    if (!scope) throw new Error('Assessment work is missing its frozen scope');
    const candidate = execution.candidate(activePolicy === bankPolicy ? tx => authorizeBankBasis(tx, scope.releaseRef) : undefined);
    try {
      const sealed = await candidate.gatherAndSeal(activePolicy, ({ read }) =>
        gatherWorkbookAssessment(read, scope, isAssessmentReadFailure));
      if (sealed.kind !== 'sealed') return;
      if (terminalFailure) {
        await candidate.submit(activePolicy, sealed.id, { kind: 'failed', reason: assessmentExecutionFailed });
        return;
      }
      const { release, submission, questions, questionAttachments, consent: granted, independent } =
        sealed.plan.data as FrozenWorkbookAssessmentInputs;
      const dispatchHost = createLearnerHost(db, learner);
      const authorize = async (tx: ReadTransaction) => {
        if (activePolicy === bankPolicy) await authorizeBankBasis(tx, scope.releaseRef);
        if (!(await execution.ready(tx)) || (await revalidateManifest(tx, sealed.manifest)).kind !== 'valid') {
          throw new AssessmentInputUnavailable();
        }
      };
      const evaluated: WorkbookEvaluation[] = [];
      for (const item of release.items) {
        const { itemId } = item;
        for (const criterion of item.criteria) {
          if (activePolicy === bankPolicy && isLocalQuestionCriterion(criterion)) {
            let outcome;
            if (isSandboxBankCriterion(criterion)) {
              await candidate.snapshot(authorize);
              outcome = await evaluateCodeSandboxCriterion(item, criterion, submission, safeHost.runCodeSandbox);
            } else {
              outcome = evaluateBankCriterion(item, criterion, submission);
            }
            evaluated.push({ outcome });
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
            evaluated.push({ outcome: { ...key, state: 'blocked', reason: !consent ? '本次提交缺少外发评阅授权。' : '自动评估路由或凭据不可用。' } });
            continue;
          }
          const { prompt, rubric } = questions[itemId]!;
          const stepKey = JSON.stringify([itemId, criterion.criterionId]);
          const constraints = workbookGradingConstraints([criterion], prompt);
          const input = {
            prompt, rubric, ...key, ...constraints,
            answer: answer?.kind === 'text' ? answer.value : '',
            ...(attachments?.length ? { attachments } : {}), maximum: criterion.maximum, maxOutputTokens,
          };
          const authorizeSend = async (tx: ReadTransaction) => {
            await authorize(tx);
            await assertWorkbookAssessmentConsent(createCommandReadContext(tx, activePolicy.purpose), scope, itemId);
          };
          const effect = await execution.runEffect({
            ownerKind: 'derivation', ownerId: sealed.id, stepKey, label: effectLabel,
            input: { ...input, evaluator: criterion.evaluator, routeId },
          }, async (providerEffectId, checkDispatch) => {
            const allow = await execution.lockedTx(async tx => {
              await authorizeSend(tx);
              return route.reserve(tx, {
                learner, providerEffectId, maxOutputTokens, inputBytes: new TextEncoder().encode(JSON.stringify(input)).byteLength,
              });
            });
            if (!allow) return { providerEffectId, result: null, denied: true };
            const dispatch: WorkbookAssessmentDispatch = (send, authorizeRoute) => dispatchHost.startLockedEffect(async tx => {
              await authorizeSend(tx);
              await checkDispatch(tx);
              await authorizeRoute?.();
              const started = send();
              void started.catch(() => undefined);
              return { started };
            }, ({ started }) => started);
            const { itemId: _, ...scoringInput } = input;
            const scored = await dispatch(() => route.score({ providerEffectId, ...scoringInput }, dispatch));
            const result = boundedWorkbookReply(scored);
            const metadata = scored as { usage?: unknown; servedModelAudit?: unknown } | null;
            const usage = completionUsage(metadata?.usage);
            const servedModelAudit = auditFromLedgerMeta(metadata?.servedModelAudit);
            return { providerEffectId, result, denied: false,
              ...(usage ? { usage } : {}), ...(servedModelAudit ? { servedModelAudit } : {}) };
          }, authorizeSend, independent ? sealed.manifest : undefined);
          const evaluation = workbookEvaluation(key, criterion, input.answer, routeId, effect as Parameters<typeof workbookEvaluation>[4], Boolean(attachments?.length), constraints);
          evaluated.push({ ...evaluation, constraints });
        }
      }
      const value = workbookAssessmentValue(release, submission, evaluated);
      await candidate.submit(activePolicy, sealed.id, { kind: 'value', value });
    } catch (error) {
      if (!isAssessmentReadFailure(error)) throw error;
      await execution.fail(work.slotKey, assessmentInputsBlocked);
    }
  };

  return { afterFactsChanged, execute };
}

export async function readSavedWorkbookAssessment(
  tx: ReadTransaction,
  releaseRef: AssessmentRevisionRef,
  submission: FactSnapshot,
  paper: FactSnapshot,
  cutoff?: Tick,
  requiredPurpose = storagePurpose,
  maySend?: (fact: FactSnapshot) => boolean,
) {
  if (paper.ref.id !== releaseRef.id || submission.type !== workbookAttemptType || paper.type !== workbookPaperType) return;
  const selectedPolicy = assessmentPolicy(workbookPaper(paper.value));
  const grants = (fact: FactSnapshot, use: string) => fact.purpose.includes(use) || fact.purpose.includes('all');
  if (!grants(paper, selectedPolicy.purpose) || !grants(submission, selectedPolicy.purpose) ||
      !grants(paper, requiredPurpose) || !grants(submission, requiredPurpose) ||
      (maySend && (!maySend(paper) || !maySend(submission)))) return;
  if (selectedPolicy === bankPolicy) await authorizeBankBasis(tx, releaseRef, requiredPurpose, maySend);
  const row = await querySavedAssessment(tx, releaseRef, submission, selectedPolicy.deriver, cutoff);
  if (row?.value?.kind !== 'value') return;
  const { value } = row.value;
  const { submissionRef, releaseEpoch, submissionEpoch } = row.scope_keys;
  if (!sameRef(value.result.releaseRef, releaseRef) || !sameRef(value.result.submissionRef, submissionRef)) return;
  const manifest = parseManifest(row.manifest);
  if (manifest.learner !== tx.learner || manifest.purpose !== selectedPolicy.purpose || manifest.inputs.length < 2) return;
  for (const [original, current, epoch, mode] of [
    [releaseRef, paper.ref, releaseEpoch, 'pinned'],
    [submissionRef, submission.ref, submissionEpoch, 'following'],
  ] as const) {
    if (!manifest.inputs.some(input => input.kind === 'fact' && input.id === original.id &&
      input.rev === original.rev && input.accessEpoch === epoch && input.mode === mode)) return;
    if (!await revisionsOnlyChangeGrants(tx, original.id, original.rev, current.rev)) return;
  }
  const extra = manifest.inputs.filter(input => !(input.kind === 'fact' &&
    ((input.id === releaseRef.id && input.mode === 'pinned') || (input.id === submissionRef.id && input.mode === 'following'))));
  if (extra.length !== manifest.inputs.length - 2 ||
      (extra.length && !await verifyWorkbookAttachmentManifestInputs(
        createCommandReadContext(tx, selectedPolicy.purpose), extra, isAssessmentReadFailure))) return;
  return {
    ...(selectedPolicy === bankPolicy ? publicBankAssessment(value) : value),
    releaseRef,
    submissionRef,
    state: settledAssessmentState(value),
    derivationId: row.id,
  };
}

export async function readWorkbookAssessment(
  tx: ReadTransaction,
  release: AssessmentRelease,
  submissionRef: AssessmentRevisionRef,
  access?: WorkbookAssessmentReadAccess,
) {
  const use = access?.purpose ?? storagePurpose;
  const maySend = access?.maySend;
  const bank = release.items.some(item => item.criteria.some(criterion =>
    isLocalQuestionCriterion(criterion) || criterion.source.ref.id !== release.releaseRef.id));
  const blocked = () => ({ releaseRef: release.releaseRef, submissionRef, state: 'blocked' as const, reason: assessmentInputsBlocked, score: null });
  if (bank) {
    try { await authorizeBankBasis(tx, release.releaseRef, use, maySend); }
    catch (error) {
      if (!isAssessmentReadFailure(error)) throw error;
      return blocked();
    }
  }
  let opened: { submission: FactSnapshot; paper: FactSnapshot } | undefined;
  if (access) {
    try {
      const read = createAuthorizedFactReader(tx, use, maySend ?? (() => true));
      const submission = await read.fact(factId(submissionRef.id), { mode: 'following' });
      const paper = await read.fact(factId(release.releaseRef.id), { mode: 'following' });
      if (!sameRef(submission.ref, submissionRef) ||
          (access.releaseEpoch !== undefined && paper.accessEpoch !== access.releaseEpoch) ||
          (access.submissionEpoch !== undefined && submission.accessEpoch !== access.submissionEpoch)) {
        return blocked();
      }
      opened = { submission, paper };
    } catch (error) {
      if (!isAssessmentReadFailure(error)) throw error;
      return blocked();
    }
  }
  const result = await readFormalAssessment(
    tx, workbookAssessmentSlot, release.releaseRef, submissionRef, use,
    opened ? { releaseEpoch: opened.paper.accessEpoch, submissionEpoch: opened.submission.accessEpoch } : undefined,
  );
  if (bank && 'criteria' in result && result.criteria) {
    return { ...result, ...publicBankAssessment(result) };
  }
  if (result.state !== 'blocked' || 'derivationId' in result) return result;
  try {
    const read = maySend ? createAuthorizedFactReader(tx, use, maySend) : createCommandReadContext(tx, use);
    const submission = opened?.submission ?? await read.fact(factId(submissionRef.id), { mode: 'following' });
    const paper = opened?.paper ?? await read.fact(factId(release.releaseRef.id), { mode: 'following' });
    if (sameRef(submission.ref, submissionRef)) {
      return await readSavedWorkbookAssessment(tx, release.releaseRef, submission, paper, undefined, use, maySend) ?? result;
    }
  } catch (error) {
    if (!isAssessmentReadFailure(error)) throw error;
  }
  return result;
}

registerStudioService('readWorkbookAssessment', (tx, ...args) =>
  readWorkbookAssessment(tx, ...(args as [AssessmentRelease, AssessmentRevisionRef, WorkbookAssessmentReadAccess?])));
registerStudioService('readSavedWorkbookAssessment', (tx, ...args) =>
  readSavedWorkbookAssessment(tx, ...(args as [AssessmentRevisionRef, FactSnapshot, FactSnapshot, Tick?, string?, ((fact: FactSnapshot) => boolean)?])));
