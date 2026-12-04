import { revisionsOnlyChangeGrants } from '../../kernel/src/commands/fact-collection.ts';
import {
  createAuthorizedFactReader, createCommandReadContext, factId, FactReadDeniedError,
  isFactNotFound, isFactReadDenied,
  type FactSnapshot, type ReadTransaction, type Revision, type Tick,
} from '../../kernel/src/index.ts';
import type { StudioDiagnosisAccess } from '../../modules/activity/diagnosis-contracts.ts';
import { frozenWorkbookRevision, licensedQuestionCopy } from '../../modules/activity/evidence-read.ts';
import { helpAppliesTo } from '../../modules/activity/help-exposure-values.ts';
import { readActivityHelpEvents, readActivitySubmissionBirth } from '../../modules/activity/learning-attempt-read.ts';
import { materialType, storagePurpose } from '../../modules/activity/library-values.ts';
import { sourceReference, type SourceRefV1 } from '../../modules/activity/source-values.ts';
import { workbookAttemptView } from '../../modules/activity/workbook-assessment-values.ts';
import { readFrozenWorkbookBank } from '../../modules/activity/workbook-bank.ts';
import {
  sameWorkbookJson, workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType,
  WorkbookSourceMismatch, type WorkbookAttempt,
} from '../../modules/activity/workbook-values.ts';
import { formalDiagnosisSummary, workbookDiagnosisView } from '../../modules/activity/workbook-views.ts';
import { workspaceEntryType } from '../../modules/activity/workspace-values.ts';
import { diagnosisCrystals, readMistakeCrystals } from '../../modules/companion/mistake-crystal-read.ts';
import { createWorkbookDiagnosisContext } from '../../modules/companion/workbook-diagnosis-context.ts';
import { assetType } from '@mangekyo/module-content/facts/asset-contract';
import { readAuthorizedKnowledgeGraph } from '../../modules/content/knowledge-graph-overview.ts';
import { registerStudioService } from '../host-core/context.ts';
import { purpose } from '../host-core/identity.ts';
import { createKnowledgeGraphAccess } from '../knowledge/knowledge-graph.ts';
import { resolveSource } from '../knowledge/source-read.ts';
import { readAuthorizedRetention } from '../research/learner-radar.ts';
import { readWorkspaceAttemptAssessments } from '../research/workspace-read.ts';
import { readSavedWorkbookAssessment } from './workbook-assessment.ts';

export type { StudioDiagnosisAccess as WorkbookDiagnosisAccess };

const diagnosisSourceUnavailable = (error: unknown) =>
  isFactReadDenied(error) || isFactNotFound(error) || error instanceof WorkbookSourceMismatch;

const diagnosisContext = createWorkbookDiagnosisContext({
  purpose,
  resolveSource: (tx, input, access) => resolveSource(tx, input, access as Parameters<typeof resolveSource>[2]),
  readGraph: (tx, read, use) => readAuthorizedKnowledgeGraph(tx, createKnowledgeGraphAccess(tx, read, use)),
  async readForecasts(tx, use, { maySend, track }) {
    const rows = await readAuthorizedRetention(tx, { callerPurpose: use, maySend }, async fact => {
      if (!maySend(fact)) return false;
      track(fact, 'following');
      return true;
    });
    return rows.forecasts as unknown as Awaited<ReturnType<Parameters<typeof createWorkbookDiagnosisContext>[0]['readForecasts']>>;
  },
  now: () => new Date().toISOString(),
});

async function openFrozenPaper(tx: ReadTransaction, attempt: WorkbookAttempt, cutoff: Tick, access: StudioDiagnosisAccess) {
  const id = factId(attempt.paperId);
  const ref = attempt.paper.assessmentRelease?.releaseRef;
  if (ref && ref.id !== id) return;
  const version = await frozenWorkbookRevision(tx, id, cutoff, ref?.rev ?? null);
  if (!version) return;
  const read = createAuthorizedFactReader(tx, access.purpose ?? purpose, access.maySend);
  const matches = (fact: FactSnapshot) => fact.type === workbookPaperType && sameWorkbookJson(workbookPaper(fact.value), attempt.paper);
  try {
    const frozen = await read.fact(id, { mode: 'pinned', rev: version.rev });
    if (!matches(frozen)) return;
    access.track(frozen, 'pinned');
  } catch (error) {
    if (!(isFactReadDenied(error) || error instanceof FactReadDeniedError) ||
        (error as { reason?: string }).reason !== 'purpose') throw error;
    const current = await read.fact(id, { mode: 'following' });
    if (!matches(current) || !await revisionsOnlyChangeGrants(tx, id, version.rev, current.ref.rev)) return;
    const original = await createCommandReadContext(tx, storagePurpose).fact(id, { mode: 'pinned', rev: version.rev });
    if (!matches(original)) return;
    access.track(current, 'following');
  }
  return { id, rev: version.rev };
}

export async function readReleasedAssessment(
  tx: ReadTransaction,
  attempt: WorkbookAttempt,
  submission: FactSnapshot,
  access: StudioDiagnosisAccess,
  cutoff?: Tick,
) {
  const release = attempt.paper.assessmentRelease;
  if (!release) return;
  const read = createAuthorizedFactReader(tx, purpose, access.maySend);
  try {
    const current = await read.fact(submission.ref.id, { mode: 'following' });
    const paper = await read.fact(release.releaseRef.id, { mode: 'following' });
    if (current.ref.rev !== submission.ref.rev) return;
    const result = await readSavedWorkbookAssessment(tx, release.releaseRef, current, paper, cutoff);
    if (!result) return;
    access.track(current, 'following');
    access.track(paper, 'following');
    return result;
  } catch (error) {
    if (diagnosisSourceUnavailable(error)) return;
    throw error;
  }
}

export async function openWorkbookQuestionSources(
  tx: ReadTransaction,
  submission: FactSnapshot,
  access: StudioDiagnosisAccess,
  itemId?: string,
) {
  if (submission.type !== workbookAttemptType || submission.ref.learner !== tx.learner) return;
  const attempt = workbookAttempt(submission.value);
  const birth = await readActivitySubmissionBirth(tx, submission.ref, workbookAttemptType);
  if (!birth?.unchanged || birth.submittedAt !== attempt.submittedAt) return;
  try {
    const paper = await openFrozenPaper(tx, attempt, birth.tick, access);
    if (!paper) return;
    const sourceAccess = { ...access, recipient: 'workspace' as const, purpose: access.purpose ?? purpose };
    if (attempt.paper.materialId !== null) {
      const material = await resolveSource(tx, attempt.paper.materialId, sourceAccess);
      if (material?.sourceRef.fact.type !== materialType) return;
    }
    const questions = itemId === undefined ? attempt.paper.questions : attempt.paper.questions.filter(q => q.id === itemId);
    const read = createAuthorizedFactReader(tx, sourceAccess.purpose, access.maySend);
    await readFrozenWorkbookBank(read, { ...attempt.paper, questions }, access.track);
    for (const { kind, sourceQuestionRef, prompt } of questions) {
      if (kind === 'bank' || !sourceQuestionRef) continue;
      const readable = await licensedQuestionCopy(tx, sourceQuestionRef, sourceAccess.purpose);
      const { type } = await read.fact(factId(readable.id), { mode: 'pinned', rev: readable.rev as Revision });
      if (type !== assetType && type !== workspaceEntryType) return;
      const question = await resolveSource(tx, {
        v: 1,
        fact: { ...readable, type },
        anchor: { kind: 'question', itemId: 'question' },
      }, sourceAccess);
      if (question?.content !== prompt) return;
    }
    return { attempt, birth, paper, sourceAccess };
  } catch (error) {
    if (diagnosisSourceUnavailable(error)) return;
    throw error;
  }
}

export async function openWorkbookDiagnosisSource(
  tx: ReadTransaction,
  reference: string | SourceRefV1,
  access: StudioDiagnosisAccess,
) {
  if (typeof reference !== 'string' && (reference.fact.type !== workbookAttemptType || reference.anchor.kind !== 'whole')) return;
  const id = typeof reference === 'string' ? reference : reference.fact.id;
  let submission: FactSnapshot | undefined;
  const source = await resolveSource(tx, reference, {
    recipient: 'workspace',
    rootType: workbookAttemptType,
    maySend: access.maySend,
    track(fact: FactSnapshot, mode?: 'pinned' | 'following') {
      if (fact.ref.id === id && fact.type === workbookAttemptType) submission = fact;
      access.track(fact, mode);
    },
  });
  if (!source || !submission) return;
  const opened = await openWorkbookQuestionSources(tx, submission, access);
  return opened && { source, submission, ...opened };
}

export async function readWorkbookDiagnosis(
  tx: ReadTransaction,
  reference: string | SourceRefV1,
  access: StudioDiagnosisAccess,
) {
  const opened = await openWorkbookDiagnosisSource(tx, reference, access);
  if (!opened) return;
  const { source, submission, attempt, birth, paper, sourceAccess } = opened;
  const { ref } = submission;
  try {
    const targets = attempt.paper.questions.map(({ id }) => ({
      activityId: paper.id,
      issuance: { id: paper.id, rev: 1 as Revision },
      item: { itemId: id },
    }));
    const read = createCommandReadContext(tx, purpose);
    const { events } = await readActivityHelpEvents(tx, read, {
      activities: [paper.id],
      cutoff: birth.tick,
      mode: 'following',
    }, async (fact, display) => {
      if (!access.maySend(fact) || !targets.some(target => helpAppliesTo(display, target))) return false;
      const content = await read.fact(display.content.id, { mode: 'pinned', rev: display.content.rev });
      if (!await resolveSource(tx, sourceReference(content, { kind: 'whole' }), sourceAccess)) return false;
      access.track(fact, 'following');
      return true;
    });
    const reviewed = access.trackAssessment
      ? await readWorkspaceAttemptAssessments(tx, submission, access.maySend, access.trackAssessment, access.track)
      : undefined;
    const formal = await readReleasedAssessment(tx, attempt, submission, access);
    const feedback = workbookAttemptView(ref.id, attempt, [], formal?.result, reviewed?.appeals).feedback;
    const context = await diagnosisContext(tx, { attempt, access: sourceAccess });
    const diagnosis = workbookDiagnosisView(
      source, attempt, paper, { ref, cutoff: birth.tick, targets, events },
      reviewed?.assessments ?? [], formalDiagnosisSummary(formal, attempt.paper, reviewed?.appeals), feedback, context,
    );
    return diagnosis && { ...diagnosis, mistake_crystals: diagnosisCrystals(diagnosis, (await readMistakeCrystals(tx, access.maySend)).crystals) };
  } catch (error) {
    if (diagnosisSourceUnavailable(error)) return;
    throw error;
  }
}

registerStudioService('openWorkbookQuestionSources', (tx, source, access, itemId) =>
  openWorkbookQuestionSources(tx, source, access as StudioDiagnosisAccess, itemId));
registerStudioService('readReleasedAssessment', (tx, ...args) =>
  readReleasedAssessment(tx, ...(args as [WorkbookAttempt, FactSnapshot, StudioDiagnosisAccess, Tick?])));
