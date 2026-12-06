import { assetType } from '@mangekyo/module-content/facts/asset-contract';
import * as k from '../../kernel/src/index.ts';
import type { StudioDiagnosisAccess } from '../../modules/activity/diagnosis-contracts.ts';
import { frozenWorkbookRevision, licensedQuestionCopy } from '../../modules/activity/evidence-read.ts';
import { helpAppliesTo } from '../../modules/activity/help-exposure-values.ts';
import { readActivityHelpEvents, readActivitySubmissionBirth } from '../../modules/activity/learning-attempt-read.ts';
import { materialType } from '../../modules/activity/library-values.ts';
import { sourceReference, type SourceRefV1 } from '../../modules/activity/source-values.ts';
import { workbookAttemptView } from '../../modules/activity/workbook-assessment-values.ts';
import { readFrozenWorkbookBank } from '../../modules/activity/workbook-bank.ts';
import * as wb from '../../modules/activity/workbook-values.ts';
import { formalDiagnosisSummary, workbookDiagnosisView } from '../../modules/activity/workbook-views.ts';
import { workspaceEntryType } from '../../modules/activity/workspace-values.ts';
import { diagnosisCrystals, readMistakeCrystals } from '../../modules/companion/mistake-crystal-read.ts';
import { createWorkbookDiagnosisContext } from '../../modules/companion/workbook-diagnosis-context.ts';
import { readAuthorizedKnowledgeGraph } from '../../modules/content/knowledge-graph-overview.ts';
import { purpose, registerStudioService, storageRead, teachingRead } from '../host-core/index.ts';
import { createKnowledgeGraphAccess } from '../knowledge/knowledge-graph.ts';
import { resolveSource } from '../knowledge/source-read.ts';
import { readAuthorizedRetention } from '../research/learner-radar.ts';
import { readWorkspaceAttemptAssessments } from '../research/workspace-read.ts';
import { readSavedWorkbookAssessment } from './workbook-assessment.ts';

export type { StudioDiagnosisAccess as WorkbookDiagnosisAccess };

const diagnosisSourceUnavailable = (error: unknown) => k.isFactUnavailable(error) || error instanceof wb.WorkbookSourceMismatch;
const ifAvailable = <T>(run: () => Promise<T>) => run().catch(error => (diagnosisSourceUnavailable(error) ? undefined : Promise.reject(error)));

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

async function openFrozenPaper(tx: k.ReadTransaction, attempt: wb.WorkbookAttempt, cutoff: k.Tick, access: StudioDiagnosisAccess) {
  const id = k.factId(attempt.paperId);
  const ref = attempt.paper.assessmentRelease?.releaseRef;
  if (ref && ref.id !== id) return;
  const version = await frozenWorkbookRevision(tx, id, cutoff, ref?.rev ?? null);
  if (!version) return;
  const read = k.createAuthorizedFactReader(tx, access.purpose ?? purpose, access.maySend);
  const matches = (fact: k.FactSnapshot) => fact.type === wb.workbookPaperType && wb.sameWorkbookJson(wb.workbookPaper(fact.value), attempt.paper);
  try {
    const frozen = await read.fact(id, { mode: 'pinned', rev: version.rev });
    if (!matches(frozen)) return;
    access.track(frozen, 'pinned');
  } catch (error) {
    if (!k.isFactReadDenied(error) || error.reason !== 'purpose') throw error;
    const current = await read.fact(id, { mode: 'following' });
    if (!matches(current) || !(await k.revisionsOnlyChangeGrants(tx, id, version.rev, current.ref.rev))) return;
    if (!matches(await storageRead(tx).fact(id, { mode: 'pinned', rev: version.rev }))) return;
    access.track(current, 'following');
  }
  return { id, rev: version.rev };
}

export async function readReleasedAssessment(tx: k.ReadTransaction, attempt: wb.WorkbookAttempt, submission: k.FactSnapshot, access: StudioDiagnosisAccess, cutoff?: k.Tick) {
  const release = attempt.paper.assessmentRelease;
  if (!release) return;
  const read = k.createAuthorizedFactReader(tx, purpose, access.maySend);
  return ifAvailable(async () => {
    const [current, paper] = await Promise.all([read.fact(submission.ref.id, { mode: 'following' }), read.fact(release.releaseRef.id, { mode: 'following' })]);
    if (current.ref.rev !== submission.ref.rev) return;
    const result = await readSavedWorkbookAssessment(tx, release.releaseRef, current, paper, cutoff);
    if (!result) return;
    access.track(current, 'following');
    access.track(paper, 'following');
    return result;
  });
}

export async function openWorkbookQuestionSources(tx: k.ReadTransaction, submission: k.FactSnapshot, access: StudioDiagnosisAccess, itemId?: string) {
  if (submission.type !== wb.workbookAttemptType || submission.ref.learner !== tx.learner) return;
  const attempt = wb.workbookAttempt(submission.value);
  const birth = await readActivitySubmissionBirth(tx, submission.ref, wb.workbookAttemptType);
  if (!birth?.unchanged || birth.submittedAt !== attempt.submittedAt) return;
  return ifAvailable(async () => {
    const paper = await openFrozenPaper(tx, attempt, birth.tick, access);
    if (!paper) return;
    const sourceAccess = { ...access, recipient: 'workspace' as const, purpose: access.purpose ?? purpose };
    if (attempt.paper.materialId !== null && (await resolveSource(tx, attempt.paper.materialId, sourceAccess))?.sourceRef.fact.type !== materialType) return;
    const questions = itemId === undefined ? attempt.paper.questions : attempt.paper.questions.filter(q => q.id === itemId);
    const read = k.createAuthorizedFactReader(tx, sourceAccess.purpose, access.maySend);
    await readFrozenWorkbookBank(read, { ...attempt.paper, questions }, access.track);
    for (const { kind, sourceQuestionRef, prompt } of questions) {
      if (kind === 'bank' || !sourceQuestionRef) continue;
      const readable = await licensedQuestionCopy(tx, sourceQuestionRef, sourceAccess.purpose);
      const { type } = await read.fact(k.factId(readable.id), { mode: 'pinned', rev: readable.rev as k.Revision });
      if ((type !== assetType && type !== workspaceEntryType) || (await resolveSource(tx, { v: 1, fact: { ...readable, type }, anchor: { kind: 'question', itemId: 'question' } }, sourceAccess))?.content !== prompt) return;
    }
    return { attempt, birth, paper, sourceAccess };
  });
}

export async function openWorkbookDiagnosisSource(tx: k.ReadTransaction, reference: string | SourceRefV1, access: StudioDiagnosisAccess) {
  if (typeof reference !== 'string' && (reference.fact.type !== wb.workbookAttemptType || reference.anchor.kind !== 'whole')) return;
  const id = typeof reference === 'string' ? reference : reference.fact.id;
  let submission: k.FactSnapshot | undefined;
  const source = await resolveSource(tx, reference, {
    recipient: 'workspace', rootType: wb.workbookAttemptType, maySend: access.maySend,
    track(fact: k.FactSnapshot, mode?: 'pinned' | 'following') {
      if (fact.ref.id === id && fact.type === wb.workbookAttemptType) submission = fact;
      access.track(fact, mode);
    },
  });
  if (!source || !submission) return;
  const opened = await openWorkbookQuestionSources(tx, submission, access);
  return opened && { source, submission, ...opened };
}

export async function readWorkbookDiagnosis(tx: k.ReadTransaction, reference: string | SourceRefV1, access: StudioDiagnosisAccess) {
  const opened = await openWorkbookDiagnosisSource(tx, reference, access);
  if (!opened) return;
  const { source, submission, attempt, birth, paper, sourceAccess } = opened;
  return ifAvailable(async () => {
    const targets = attempt.paper.questions.map(({ id }) => ({ activityId: paper.id, issuance: { id: paper.id, rev: 1 as k.Revision }, item: { itemId: id } }));
    const read = teachingRead(tx);
    const { events } = await readActivityHelpEvents(tx, read, { activities: [paper.id], cutoff: birth.tick, mode: 'following' }, async (fact, display) => {
      if (!access.maySend(fact) || !targets.some(target => helpAppliesTo(display, target))) return false;
      const content = await read.fact(display.content.id, { mode: 'pinned', rev: display.content.rev });
      if (!(await resolveSource(tx, sourceReference(content, { kind: 'whole' }), sourceAccess))) return false;
      access.track(fact, 'following');
      return true;
    });
    const reviewed = access.trackAssessment ? await readWorkspaceAttemptAssessments(tx, submission, access.maySend, access.trackAssessment, access.track) : undefined;
    const formal = await readReleasedAssessment(tx, attempt, submission, access);
    const diagnosis = workbookDiagnosisView(
      source, attempt, paper, { ref: submission.ref, cutoff: birth.tick, targets, events },
      reviewed?.assessments ?? [], formalDiagnosisSummary(formal, attempt.paper, reviewed?.appeals),
      workbookAttemptView(submission.ref.id, attempt, [], formal?.result, reviewed?.appeals).feedback,
      await diagnosisContext(tx, { attempt, access: sourceAccess }),
    );
    return diagnosis && { ...diagnosis, mistake_crystals: diagnosisCrystals(diagnosis, (await readMistakeCrystals(tx, access.maySend)).crystals) };
  });
}

registerStudioService('openWorkbookQuestionSources', (tx, source, access, itemId) => openWorkbookQuestionSources(tx, source, access as StudioDiagnosisAccess, itemId));
registerStudioService('readReleasedAssessment', (tx, ...args) => readReleasedAssessment(tx, ...(args as [wb.WorkbookAttempt, k.FactSnapshot, StudioDiagnosisAccess, k.Tick?])));
