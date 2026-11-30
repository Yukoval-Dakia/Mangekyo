import { studyKit } from '../../executors/teaching/study-kit.ts';
import { createCommandReadContext, type CommandHooks, type Db, type FactRef, type ReadTransaction } from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { helpExposure, helpExposureRequest, helpExposureType, sameHelpRef } from '../../modules/activity/help-exposure-values.ts';
import { readActivityHelpEvents, readActivitySubmissionBirth } from '../../modules/activity/learning-attempt-read.ts';
import { storagePurpose } from '../../modules/activity/library-values.ts';
import { RecallRequestError } from '../../modules/activity/recall-http-support.ts';
import {
  issueRecallCommand, parseRecallMount, recallDisplayEvent, recallIssuance, recallIssuanceType,
  recallItemView, recallMountedItem, recallResponseId, recallResultView, recallRevealInput,
  recallRevealView, recallSubmission, recallSubmissionType, recallSubmitInput, recallTarget,
  submitRecallCommand, type RecallMount,
} from '../../modules/activity/recall-values.ts';
import { studyTurn } from '../../modules/activity/values.ts';
import { createRecallStudioHost, recallItemId } from '../../modules/plan/recall-studio-host.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { workspaceGrantChecker } from './harness.ts';
import { purpose, slotType, studioHost, studioLearner } from './identity.ts';
import { notionReadScope, teachingResultAuthority, type CheckNotionRead, type NotionReadScope } from './notion.ts';
import { attachmentSources, teachingOrigin } from './reading.ts';

export { RecallRequestError, recallItemId };

type Issuance = ReturnType<typeof recallIssuance>;
type Item = Issuance['items'][number];
type Submission = ReturnType<typeof recallSubmission>;

async function resultFor(tx: ReadTransaction, submission: Submission, ref: FactRef, item: Item) {
  const admission = await readActivitySubmissionBirth(tx, ref, recallSubmissionType);
  if (!admission) throw new RecallRequestError(409, '回忆题交答尚未确认。');
  const review = await readActivityHelpEvents(tx, createCommandReadContext(tx, storagePurpose), {
    activities: [submission.issuance.id], cutoff: admission.tick, mode: 'pinned', issuance: submission.issuance,
  });
  return recallResultView(submission, ref, item, admission.tick, review);
}

export function openRecall(db: Db, activity: LoadedModule, options: {
  hooks?: CommandHooks;
  verifyDisplay?: (receipt: unknown) => Promise<{ mount: RecallMount; revealId: string } | null>;
} = {}) {
  const host = studioHost(db), hooks = options.hooks ?? createStudioCommandHooks();
  const core = createRecallStudioHost<RecallMount, Issuance, Item, Submission, Submission['observation'], CheckNotionRead, NotionReadScope, ReturnType<typeof host.boundHandler>>({
    purpose, storagePurpose, slotType, recallIssuanceType, recallSubmissionType,
    issueRecallCommand, submitRecallCommand, helpExposureType, recallResponseId,
    makeError: (s, m) => new RecallRequestError(s, m),
    createRead: createCommandReadContext,
    parseRecallMount, recallIssuance, recallMountedItem,
    recallItemView: (m, ref, item) => recallItemView(m, ref, item),
    recallRevealInput, recallRevealView: (id, item) => recallRevealView(id, item),
    recallSubmitInput, recallSubmission,
    recallTarget: (ref, itemId) => recallTarget(ref, itemId),
    helpExposure, helpExposureRequest: (id, data) => helpExposureRequest(id, data as never),
    recallDisplayEvent: (exp, ref, item) => recallDisplayEvent(exp as never, ref, item),
    sameHelpRef,
    parseStudyKit: raw => studyKit(raw),
    async readTurnSource(tx, turn, manifest, mount, check) {
      const submission = studyTurn(turn.value), origin = await teachingOrigin(tx, submission);
      const authority = await teachingResultAuthority(tx, mount.turnId, submission, manifest, workspaceGrantChecker(tx), check, origin);
      const materials = origin.attachment ? await attachmentSources(tx, origin.attachment) : undefined;
      return { authorized: authority.state === 'authorized', attachment: origin.attachment, materials: materials ? materials.witnesses : null };
    },
    readSubmissionResult: resultFor,
    notionScope: () => notionReadScope(db, studioLearner),
    boundHandler: tx => host.boundHandler([activity], hooks, tx),
    ...(options.verifyDisplay ? { verifyDisplay: options.verifyDisplay } : {}),
  });
  return {
    mount: (locator: unknown, notion?: NotionReadScope) => core.mount(locator, notion) as Promise<ReturnType<typeof recallItemView>>,
    get: (locator: unknown, notion?: NotionReadScope) => core.get(locator, notion) as Promise<ReturnType<typeof recallItemView>>,
    readState: (locator: unknown) => core.readState(locator) as Promise<{ answer: string; receipt: ReturnType<typeof recallResultView> } | null>,
    requestReveal: (body: unknown) => core.requestReveal(body) as Promise<ReturnType<typeof recallRevealView>>,
    confirmDisplay: core.confirmDisplay,
    submit: (body: unknown, observation: Submission['observation'] = 'unknown') =>
      core.submit(body, observation) as Promise<ReturnType<typeof recallResultView>>,
  };
}
