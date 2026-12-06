import * as k from '../../../kernel/src/host-api.ts';
import {
  mapConceptForecastInputs,
  readConceptAttemptEvidence,
  type ConceptEvidenceRow,
} from '../../../modules/activity/concept-evidence.ts';
import type { StudioDiagnosisAccess } from '../../../modules/activity/diagnosis-contracts.ts';
import { frozenWorkbookRevision, licensedQuestionCopy } from '../../../modules/activity/evidence-read.ts';
import { helpAppliesTo } from '../../../modules/activity/help-exposure-values.ts';
import { readActivityHelpEvents, readActivitySubmissionBirth } from '../../../modules/activity/learning-attempt-read.ts';
import { materialType } from '../../../modules/activity/library-values.ts';
import { sourceReference, sourceRefV1, type SourceRefV1 } from '../../../modules/activity/source-values.ts';
import * as wb from '../../../modules/activity/views/workbook-values.ts';
import { workbookAttemptView } from '../../../modules/activity/workbook-assessment-values.ts';
import { readFrozenWorkbookBank } from '../../../modules/activity/workbook-bank.ts';
import { formalDiagnosisSummary, workbookDiagnosisView, type WorkbookDiagnosisContext } from '../../../modules/activity/workbook-views.ts';
import { intakeTextOf } from '../../../modules/activity/workspace-source-projection.ts';
import { workspaceEntryType } from '../../../modules/activity/workspace-values.ts';
import { intakeFactType } from '../../../modules/capture/views/intake-document.ts';
import { diagnosisCrystals, readMistakeCrystals } from '../../../modules/companion/mistake-crystal-read.ts';
import { assetType } from '../../../modules/content/views/asset-contract.ts';
import { readAuthorizedKnowledgeGraph, type QuestionConceptLink } from '../../../modules/content/views/knowledge-graph-overview.ts';
import {
  extractProbabilisticForecastInputs,
  filterValidDiagnosisSignals,
  indexLinksByQuestionRev,
  projectDiagnosisConceptHistory,
  projectDiagnosisMastery,
  projectDiagnosisRetention,
} from '../../../modules/learner/diagnosis-slice.ts';
import { extractConceptForecastSignals, projectBatchConceptMastery } from '../../../modules/learner/knowledge-mastery.ts';
import { widenedRevOr } from '../../../modules/learner/views/widened-rev.ts';
import { purpose, storageRead, teachingRead } from '../core/index.ts';
import { createKnowledgeGraphAccess } from '../knowledge/source-read.ts';
import { resolveSource } from '../knowledge/source-read.ts';
import { readAuthorizedRetention } from '../research/learner-radar.ts';
import { readWorkspaceAttemptAssessments } from '../research/workspace-read.ts';
import { readSavedWorkbookAssessment } from './workbook-assessment.ts';

export type { StudioDiagnosisAccess as WorkbookDiagnosisAccess };

const diagnosisSourceUnavailable = (error: unknown) => k.isFactUnavailable(error) || error instanceof wb.WorkbookSourceMismatch;
const ifAvailable = <T>(run: () => Promise<T>) =>
  run().catch(error => (diagnosisSourceUnavailable(error) ? undefined : Promise.reject(error)));
const noImage = { state: 'unavailable', reason: 'no-source-image' } as const;
const noLinks = { state: 'unknown', reason: 'no-linked-concepts' } as const;

function trackingReader(tx: k.ReadTransaction, access: StudioDiagnosisAccess, use: string): k.ReadContext {
  const reader = k.createAuthorizedFactReader(tx, use, access.maySend);
  return {
    ...k.createCommandReadContext(tx, use),
    fact: async <Value>(...args: Parameters<k.ReadContext['fact']>) => {
      const [id, options] = args;
      const opened = await reader.fact(id, options);
      access.track(opened, options.mode ?? 'following');
      return opened as k.FactSnapshot<Value>;
    },
  };
}

async function verifyEvidence(reader: k.ReadContext, refs: ConceptEvidenceRow['basisRefs']) {
  try {
    for (const ref of refs) await reader.fact(k.factId(ref.id), { mode: 'pinned', rev: ref.rev as k.Revision });
    return true;
  } catch (error) {
    if (!k.isFactUnavailable(error)) throw error;
    return false;
  }
}

async function diagnosisImageCrop(
  tx: k.ReadTransaction,
  attempt: wb.WorkbookAttempt,
  access: StudioDiagnosisAccess,
): Promise<WorkbookDiagnosisContext['imageCrop']> {
  if (attempt.paper.materialId === null) return noImage;
  const source = await resolveSource(tx, attempt.paper.materialId, { ...access, recipient: 'workspace' });
  const document = sourceRefV1(source?.sourceRef)?.textFact;
  if (!source || !document || document.type !== intakeFactType) return noImage;
  const read = trackingReader(tx, access, access.purpose ?? purpose);
  const fact = await read.fact(k.factId(document.id), { mode: 'pinned', rev: document.rev as k.Revision });
  const mediaType = intakeTextOf(fact).original.mediaType;
  if (mediaType !== 'image/png' && mediaType !== 'image/jpeg') return noImage;
  return {
    state: 'available',
    sourceRef: source.sourceRef,
    mediaType,
    next: { tool: 'open_learning', args: { refs: [JSON.stringify(source.sourceRef)], part: 'image_crop' } },
  };
}

async function readDiagnosisContext(
  tx: k.ReadTransaction,
  attempt: wb.WorkbookAttempt,
  access: StudioDiagnosisAccess,
): Promise<WorkbookDiagnosisContext> {
  let image: WorkbookDiagnosisContext['imageCrop'] = noImage;
  try {
    image = await diagnosisImageCrop(tx, attempt, access);
  } catch (error) {
    if (!k.isFactUnavailable(error)) throw error;
  }
  const unknown = { imageCrop: image, conceptHistory: noLinks, mastery: noLinks, retention: noLinks };
  try {
    const use = access.purpose ?? purpose;
    const reader = trackingReader(tx, access, use);
    const graph = await readAuthorizedKnowledgeGraph(tx, createKnowledgeGraphAccess(tx, reader, use));
    const byQuestion = indexLinksByQuestionRev(graph.questionConceptLinks);
    const links: QuestionConceptLink[] = [];
    for (const { sourceQuestionRef } of attempt.paper.questions) {
      const revisions = sourceQuestionRef && byQuestion.get(sourceQuestionRef.id);
      if (!sourceQuestionRef || !revisions) continue;
      const matched = revisions.get(sourceQuestionRef.rev) ?? [];
      if (matched.length) links.push(...matched);
      else {
        for (const [rev, candidates] of revisions) {
          if (
            rev > sourceQuestionRef.rev &&
            (await widenedRevOr(reader, k.factId(sourceQuestionRef.id), sourceQuestionRef.rev, rev, k.isFactUnavailable))
          ) {
            links.push(...candidates);
          }
        }
      }
    }
    const concepts = new Map<k.FactId, string>();
    for (const link of links) {
      const node = graph.nodes.find(item => item.id === link.conceptId);
      if (node) concepts.set(link.conceptId, node.title);
    }
    const conceptIds = [...concepts.keys()].sort();
    if (!conceptIds.length) return unknown;
    const evidence = await readConceptAttemptEvidence(tx, reader, links, k.isFactUnavailable);
    const attempts: ConceptEvidenceRow[] = [];
    for (const row of evidence.attempts) {
      if (await verifyEvidence(reader, [row.submission, ...row.basisRefs])) attempts.push(row);
    }
    const conceptHistory = projectDiagnosisConceptHistory(conceptIds, concepts, attempts);
    const retentionRows = await readAuthorizedRetention(tx, { callerPurpose: use, maySend: access.maySend }, async fact => {
      if (!access.maySend(fact)) return false;
      access.track(fact, 'following');
      return true;
    });
    const mapped = mapConceptForecastInputs(
      extractProbabilisticForecastInputs(
        retentionRows.forecasts as Parameters<typeof extractProbabilisticForecastInputs>[0],
      ) as unknown as Parameters<typeof mapConceptForecastInputs>[0],
      graph.questionConceptLinks,
    );
    const signals = filterValidDiagnosisSignals(
      extractConceptForecastSignals(mapped.rows, new Set(conceptIds), mapped.conceptsByQuestion),
      concepts,
    );
    const retention = projectDiagnosisRetention(conceptIds, concepts, signals);
    const masteryValues = projectBatchConceptMastery({
      asOf: new Date().toISOString(),
      conceptIds,
      attempts,
      forecasts: signals,
      incompleteConceptIds: evidence.incompleteConceptIds,
    });
    const masteryConcepts = [];
    for (const id of conceptIds) {
      const value = masteryValues.get(id)!;
      const identity = { conceptId: id, title: concepts.get(id) };
      masteryConcepts.push(
        (await verifyEvidence(reader, value.basisRefs))
          ? { ...identity, status: value.status, retrievability: value.retrievability, independentCount: value.independentCount }
          : { ...identity, status: 'unknown' as const, retrievability: null, independentCount: 0 },
      );
    }
    return { imageCrop: image, conceptHistory, mastery: projectDiagnosisMastery(conceptIds, masteryConcepts), retention };
  } catch (error) {
    if (!k.isFactUnavailable(error)) throw error;
    return unknown;
  }
}

async function openFrozenPaper(tx: k.ReadTransaction, attempt: wb.WorkbookAttempt, cutoff: k.Tick, access: StudioDiagnosisAccess) {
  const id = k.factId(attempt.paperId);
  const ref = attempt.paper.assessmentRelease?.releaseRef;
  if (ref && ref.id !== id) return;
  const version = await frozenWorkbookRevision(tx, id, cutoff, ref?.rev ?? null);
  if (!version) return;
  const read = k.createAuthorizedFactReader(tx, access.purpose ?? purpose, access.maySend);
  const matches = (fact: k.FactSnapshot) =>
    fact.type === wb.workbookPaperType && wb.sameWorkbookJson(wb.workbookPaper(fact.value), attempt.paper);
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

export async function readReleasedAssessment(
  tx: k.ReadTransaction,
  attempt: wb.WorkbookAttempt,
  submission: k.FactSnapshot,
  access: StudioDiagnosisAccess,
  cutoff?: k.Tick,
) {
  const release = attempt.paper.assessmentRelease;
  if (!release) return;
  const read = k.createAuthorizedFactReader(tx, purpose, access.maySend);
  return ifAvailable(async () => {
    const [current, paper] = await Promise.all([
      read.fact(submission.ref.id, { mode: 'following' }),
      read.fact(release.releaseRef.id, { mode: 'following' }),
    ]);
    if (current.ref.rev !== submission.ref.rev) return;
    const result = await readSavedWorkbookAssessment(tx, release.releaseRef, current, paper, cutoff);
    if (!result) return;
    access.track(current, 'following');
    access.track(paper, 'following');
    return result;
  });
}

export async function openWorkbookQuestionSources(
  tx: k.ReadTransaction,
  submission: k.FactSnapshot,
  access: StudioDiagnosisAccess,
  itemId?: string,
) {
  if (submission.type !== wb.workbookAttemptType || submission.ref.learner !== tx.learner) return;
  const attempt = wb.workbookAttempt(submission.value);
  const birth = await readActivitySubmissionBirth(tx, submission.ref, wb.workbookAttemptType);
  if (!birth?.unchanged || birth.submittedAt !== attempt.submittedAt) return;
  return ifAvailable(async () => {
    const paper = await openFrozenPaper(tx, attempt, birth.tick, access);
    if (!paper) return;
    const sourceAccess = { ...access, recipient: 'workspace' as const, purpose: access.purpose ?? purpose };
    if (
      attempt.paper.materialId !== null &&
      (await resolveSource(tx, attempt.paper.materialId, sourceAccess))?.sourceRef.fact.type !== materialType
    )
      return;
    const questions = itemId === undefined ? attempt.paper.questions : attempt.paper.questions.filter(q => q.id === itemId);
    const read = k.createAuthorizedFactReader(tx, sourceAccess.purpose, access.maySend);
    await readFrozenWorkbookBank(read, { ...attempt.paper, questions }, access.track);
    for (const { kind, sourceQuestionRef, prompt } of questions) {
      if (kind === 'bank' || !sourceQuestionRef) continue;
      const readable = await licensedQuestionCopy(tx, sourceQuestionRef, sourceAccess.purpose);
      const { type } = await read.fact(k.factId(readable.id), { mode: 'pinned', rev: readable.rev as k.Revision });
      if (
        (type !== assetType && type !== workspaceEntryType) ||
        (await resolveSource(tx, { v: 1, fact: { ...readable, type }, anchor: { kind: 'question', itemId: 'question' } }, sourceAccess))
          ?.content !== prompt
      )
        return;
    }
    return { attempt, birth, paper, sourceAccess };
  });
}

export async function openWorkbookDiagnosisSource(tx: k.ReadTransaction, reference: string | SourceRefV1, access: StudioDiagnosisAccess) {
  if (typeof reference !== 'string' && (reference.fact.type !== wb.workbookAttemptType || reference.anchor.kind !== 'whole')) return;
  const id = typeof reference === 'string' ? reference : reference.fact.id;
  let submission: k.FactSnapshot | undefined;
  const source = await resolveSource(tx, reference, {
    recipient: 'workspace',
    rootType: wb.workbookAttemptType,
    maySend: access.maySend,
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
    const targets = attempt.paper.questions.map(({ id }) => ({
      activityId: paper.id,
      issuance: { id: paper.id, rev: 1 as k.Revision },
      item: { itemId: id },
    }));
    const read = teachingRead(tx);
    const { events } = await readActivityHelpEvents(
      tx,
      read,
      { activities: [paper.id], cutoff: birth.tick, mode: 'following' },
      async (fact, display) => {
        if (!access.maySend(fact) || !targets.some(target => helpAppliesTo(display, target))) return false;
        const content = await read.fact(display.content.id, { mode: 'pinned', rev: display.content.rev });
        if (!(await resolveSource(tx, sourceReference(content, { kind: 'whole' }), sourceAccess))) return false;
        access.track(fact, 'following');
        return true;
      },
    );
    const reviewed = access.trackAssessment
      ? await readWorkspaceAttemptAssessments(tx, submission, access.maySend, access.trackAssessment, access.track)
      : undefined;
    const formal = await readReleasedAssessment(tx, attempt, submission, access);
    const diagnosis = workbookDiagnosisView(
      source,
      attempt,
      paper,
      { ref: submission.ref, cutoff: birth.tick, targets, events },
      reviewed?.assessments ?? [],
      formalDiagnosisSummary(formal, attempt.paper, reviewed?.appeals),
      workbookAttemptView(submission.ref.id, attempt, [], formal?.result, reviewed?.appeals).feedback,
      await readDiagnosisContext(tx, attempt, sourceAccess),
    );
    return (
      diagnosis && {
        ...diagnosis,
        mistake_crystals: diagnosisCrystals(diagnosis, (await readMistakeCrystals(tx, access.maySend)).crystals),
      }
    );
  });
}
