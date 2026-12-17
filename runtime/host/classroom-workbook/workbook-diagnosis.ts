import * as k from '@mangekyo/kernel/host-api';
import {
  conceptForecastSignals,
  matchConceptLinks,
  readConceptAttemptEvidence,
  type ConceptEvidenceRow,
} from '@mangekyo/module-activity/views/concept-evidence';
import type { StudioDiagnosisAccess } from '@mangekyo/module-activity/views/diagnosis-contracts';
import { helpAppliesTo } from '@mangekyo/module-activity/views/help-exposure-values';
import { readActivityHelpEvents } from '@mangekyo/module-activity/views/learning-attempt-read';
import { sourceReference, sourceRefV1, type SourceRefV1 } from '@mangekyo/module-activity/views/source-values';
import * as wb from '@mangekyo/module-activity/views/workbook-values';
import { workbookAttemptView } from '@mangekyo/module-activity/views/workbook-assessment-values';
import { isWorkbookUnavailable } from '@mangekyo/module-activity/views/workbook-read-helpers';
import {
  formalDiagnosisSummary,
  workbookDiagnosisView,
  type WorkbookDiagnosisContext,
} from '@mangekyo/module-activity/views/workbook-views';
import { intakeTextOf, openedSubmission } from '@mangekyo/module-activity/views/workspace';
import { intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { diagnosisCrystals, readMisconceptions } from '../knowledge/misconceptions.ts';
import {
  readAuthorizedKnowledgeGraph,
  type AuthorizedKnowledgeGraph,
  type QuestionConceptLink,
} from '@mangekyo/module-content/views/knowledge-graph-overview';
import {
  filterValidDiagnosisSignals,
  independentObservation, projectDiagnosisConceptHistory,
  projectDiagnosisMastery,
  projectDiagnosisRetention,
} from '@mangekyo/module-learner/views/diagnosis-slice';
import { projectBatchConceptMastery } from '@mangekyo/module-learner/views/knowledge-mastery';
import { purpose, teachingRead } from '../core/index.ts';
import { createKnowledgeGraphAccess, resolveSource } from '../knowledge/source-read.ts';
import { readAuthorizedRetention } from '../knowledge/learner-radar.ts';
import { readWorkspaceAttemptAssessments } from '../knowledge/workspace-read.ts';
import { readSavedWorkbookAssessment } from '../core/workbook-assessment-read.ts';

export type { StudioDiagnosisAccess as WorkbookDiagnosisAccess };

const ifAvailable = <T>(run: () => Promise<T>) =>
  run().catch(error => (isWorkbookUnavailable(error) ? undefined : Promise.reject(error)));
const noImage = { state: 'unavailable', reason: 'no-source-image' } as const;
const noLinks = { state: 'unknown', reason: 'no-linked-concepts' } as const;

async function diagnosisImageCrop(
  tx: k.ReadTransaction,
  read: k.ReadContext,
  attempt: wb.WorkbookAttempt,
  access: StudioDiagnosisAccess,
): Promise<WorkbookDiagnosisContext['imageCrop']> {
  if (attempt.paper.materialId === null) return noImage;
  const source = await resolveSource(tx, attempt.paper.materialId, { ...access, recipient: 'workspace' });
  const document = sourceRefV1(source?.sourceRef)?.textFact;
  if (!source || !document || document.type !== intakeFactType) return noImage;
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

export async function resolveDiagnosisConcepts(
  tx: k.ReadTransaction, use: string, reader: Pick<k.ReadContext, 'fact'>,
  graph: Pick<AuthorizedKnowledgeGraph, 'nodes' | 'questionConceptLinks'>,
  questions: readonly Pick<wb.WorkbookQuestion, 'sourceQuestionRef' | 'conceptIds'>[],
) {
  const match = matchConceptLinks(reader, graph.questionConceptLinks, k.isFactUnavailable, use === 'storage' ? tx : undefined);
  const linked = new Set<k.FactId>();
  for (const { sourceQuestionRef, conceptIds } of questions) {
    for (const id of conceptIds ?? []) linked.add(id);
    for (const link of await match(sourceQuestionRef, 'all')) linked.add(link.conceptId);
  }
  const concepts = new Map(graph.nodes.filter(node => linked.has(node.id)).map(node => [node.id, node.title]));
  // 同一题版对同一概念只归因一次。历史卷和复测卷各自按冻结题版重新匹配授权边。
  const byTarget = new Map<string, QuestionConceptLink>();
  for (const link of graph.questionConceptLinks) {
    if (concepts.has(link.conceptId)) byTarget.set(`${link.questionId}:${link.questionRev}:${link.conceptId}`, link);
  }
  return { concepts, conceptIds: [...concepts.keys()].sort(), links: [...byTarget.values()] };
}

async function readDiagnosisContext(
  tx: k.ReadTransaction,
  attempt: wb.WorkbookAttempt,
  submitted: k.FactRef,
  access: StudioDiagnosisAccess,
): Promise<WorkbookDiagnosisContext> {
  const use = access.purpose ?? purpose;
  const facts = k.snapshotFactReaders(tx)(use, access.maySend, { onRead: (fact, mode) => access.track(fact, mode) });
  const reader = { ...k.createCommandReadContext(tx, use), fact: facts.fact as k.ReadContext['fact'] };
  const verifyEvidence = (refs: ConceptEvidenceRow['basisRefs']) => k.readAvailable(async () => {
    for (const ref of refs) await reader.fact(k.factId(ref.id), { mode: 'pinned', rev: ref.rev as k.Revision });
    return true;
  });
  const image = await k.readAvailable(() => diagnosisImageCrop(tx, reader, attempt, access)) ?? noImage;
  const unknown = { imageCrop: image, conceptHistory: noLinks, mastery: noLinks, retention: noLinks };
  try {
    const graph = await readAuthorizedKnowledgeGraph(tx, createKnowledgeGraphAccess(tx, reader, use, undefined, facts.preloadFollowing));
    const { concepts, conceptIds, links } = await resolveDiagnosisConcepts(tx, use, reader, graph, attempt.paper.questions);
    if (!conceptIds.length) return unknown;
    const evidence = await readConceptAttemptEvidence(tx, reader, links, k.isFactUnavailable, { purpose: use });
    if (evidence.windowTruncated) return unknown;
    const attempts: ConceptEvidenceRow[] = [];
    for (const row of evidence.attempts) {
      if (concepts.has(row.conceptId) && await verifyEvidence([row.submission, ...row.basisRefs])) attempts.push(row);
    }
    const conceptHistory = projectDiagnosisConceptHistory(conceptIds, concepts, attempts);
    const independentItems = new Set<string>();
    for (const row of attempts) {
      if (row.submission.id === submitted.id && row.submission.rev === submitted.rev &&
          row.itemId && !evidence.incompleteConceptIds.has(row.conceptId) && independentObservation(row))
        independentItems.add(row.itemId);
    }
    const retentionRows = await readAuthorizedRetention(tx, { callerPurpose: use, maySend: access.maySend }, async fact => {
      if (!access.maySend(fact)) return false;
      access.track(fact, 'following');
      return true;
    });
    const signals = filterValidDiagnosisSignals(
      conceptForecastSignals(retentionRows.forecasts, links, conceptIds),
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
        (await verifyEvidence(value.basisRefs))
          ? { ...identity, status: value.status, retrievability: value.retrievability, independentCount: value.independentCount }
          : { ...identity, status: 'unknown' as const, retrievability: null, independentCount: 0 },
      );
    }
    return { imageCrop: image, conceptHistory, independentItems, mastery: projectDiagnosisMastery(conceptIds, masteryConcepts), retention };
  } catch (error) {
    if (!k.isFactUnavailable(error)) throw error;
    return unknown;
  }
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

import { openWorkbookDiagnosisSource } from '../knowledge/workbook-diagnosis-source.ts';

export async function readWorkbookDiagnosis(tx: k.ReadTransaction, reference: string | SourceRefV1, access: StudioDiagnosisAccess) {
  const opened = await openWorkbookDiagnosisSource(tx, reference, access);
  if (!opened) return;
  const { source, submission, basis } = opened;
  if (!basis) return {
    id: source.id, rev: source.rev, title: source.title, sourceRef: source.sourceRef,
    ...openedSubmission(submission, false),
  };
  const { attempt, birth, paper, sourceAccess } = basis;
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
      await readDiagnosisContext(tx, attempt, submission.ref, sourceAccess),
    );
    return (
      diagnosis && {
        ...diagnosis,
        mistake_crystals: diagnosisCrystals(diagnosis, (await readMisconceptions(tx, access.maySend)).items),
      }
    );
  });
}
