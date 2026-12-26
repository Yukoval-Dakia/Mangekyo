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
import {
  effectiveMisconceptionPatternPurposes, resolveMisconceptionPattern,
} from '@mangekyo/module-learner/views/misconception-pattern';
import { forecastType } from '@mangekyo/module-learner/views/retention';
import { posttestSubmissionType } from '@mangekyo/module-activity/views/retention-posttest';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { purpose, teachingRead } from '../core/index.ts';
import { createKnowledgeGraphAccess, openWorkbookQuestionSources, resolveSource, scopedKnowledgeEdges } from '../knowledge/source-read.ts';
import { studioWorkbookEvidence } from '../knowledge/posttest-reads.ts';
import { readAuthorizedRetention, readRetentionBasis, type RetentionBasis } from '../knowledge/learner-radar.ts';
import { readWorkspaceAttemptAssessments, workspaceAssessmentBasis } from '../knowledge/workspace-read.ts';
import { readSavedWorkbookAssessment } from '../core/workbook-assessment-read.ts';

export type { StudioDiagnosisAccess as WorkbookDiagnosisAccess };
type DiagnosisAccess = StudioDiagnosisAccess & { trackRetention?: (basis: RetentionBasis) => void };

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

async function readDiagnosisCrystals(
  tx: k.ReadTransaction, access: DiagnosisAccess, held: ReadonlySet<string>,
  history: ReturnType<typeof projectDiagnosisConceptHistory>, readers: ReturnType<typeof k.snapshotFactReaders>,
) {
  const ids = history.state === 'observed' ? history.concepts.map(c => c.conceptId) : history.conceptIds;
  if (!ids.length) return [];
  const { items } = await readMisconceptions(tx, access.maySend, ids, { held, scopeRootsToConcepts: true });
  const use = access.purpose ?? purpose;
  const accepted = [];
  for (const item of items) {
    const ref = item.value.patternRef;
    if (ref) {
      // A grouping decision depends on the live pattern, even when only the rule is rendered.
      const basis: Parameters<DiagnosisAccess['track']>[] = [];
      const facts = readers(use, access.maySend, { onRead: (fact, mode) => basis.push([fact, mode]) });
      const read = { fact: facts.fact as k.ReadContext['fact'] };
      const resolved = await resolveMisconceptionPattern(read, ref.id);
      if (!resolved || resolved.id !== ref.id || resolved.snapshot.ref.rev !== ref.rev ||
          resolved.pattern.conceptId !== item.value.conceptId) continue;
      const allowed = await effectiveMisconceptionPatternPurposes(read, item.value.conceptId, resolved.pattern.sourceRefs);
      if (!allowed.includes(use) || basis.some(([fact]) => held.has(fact.ref.id))) continue;
      for (const witness of basis) access.track(...witness);
    }
    accepted.push(item);
  }
  return diagnosisCrystals({ concept_history: history }, accepted, fact => access.track(fact, 'following'));
}

async function readDiagnosisContext(
  tx: k.ReadTransaction,
  attempt: wb.WorkbookAttempt,
  submitted: k.FactRef,
  access: DiagnosisAccess,
): Promise<WorkbookDiagnosisContext & { crystals: ReturnType<typeof diagnosisCrystals> }> {
  const use = access.purpose ?? purpose;
  // Discovery shares the snapshot and recipient checks, but cannot add unrelated candidates to a turn.
  const readers = k.snapshotFactReaders(tx);
  const facts = readers(use, access.maySend);
  const reader = { ...k.createCommandReadContext(tx, use), ...facts, fact: facts.fact as k.ReadContext['fact'] };
  const graphAccess = createKnowledgeGraphAccess(tx, reader, use);
  const held = await graphAccess.readHolds();
  const sourceAccess = { ...access, held, recipient: 'workspace', exactReadModes: true, trackAssetBasis: true } as const;
  const openEdge = scopedKnowledgeEdges(tx, sourceAccess, readers);
  const tracked = readers(use, access.maySend, { onRead: (fact, mode) => access.track(fact, mode) });
  const controlled = studioWorkbookEvidence(use, access.maySend, undefined, held);
  const verifyLink = async (id: string, rev: number) => {
    const edge = await openEdge(id);
    if (!edge || edge.value.rev !== rev) return false;
    for (const w of edge.opened) access.track(...w);
    return true;
  };
  const verifyEvidence = (refs: ConceptEvidenceRow['basisRefs']) => k.readAvailable(async () => {
    for (const ref of refs) {
      if (held.has(ref.id)) return false;
      if (ref.type === knowledgeEdgeType) {
        if (!await verifyLink(ref.id, ref.rev)) return false;
        continue;
      }
      const fact = await tracked.fact(ref.id, { mode: 'following' });
      if (fact.ref.rev !== ref.rev || fact.type !== ref.type) return false;
    }
    return true;
  });
  const imageRead = { ...reader, fact: tracked.fact as k.ReadContext['fact'] };
  const image = await k.readAvailable(() => diagnosisImageCrop(tx, imageRead, attempt, access)) ?? noImage;
  const unknown = { imageCrop: image, conceptHistory: noLinks, mastery: noLinks, retention: noLinks, crystals: [] };
  try {
    const graph = await readAuthorizedKnowledgeGraph(tx, graphAccess);
    const { concepts, conceptIds, links } = await resolveDiagnosisConcepts(tx, use, reader, graph, attempt.paper.questions);
    if (!conceptIds.length) return unknown;
    for (const id of conceptIds) {
      if (!await resolveSource(tx, id, sourceAccess)) return unknown;
    }
    const match = matchConceptLinks(reader, links, k.isFactUnavailable, use === 'storage' ? tx : undefined);
    for (const item of attempt.paper.questions) {
      for (const { edgeRef } of await match(item.sourceQuestionRef, 'all')) {
        if (!await verifyLink(edgeRef.id, edgeRef.rev)) return unknown;
      }
    }
    const evidence = await readConceptAttemptEvidence(tx, reader, links, k.isFactUnavailable, {
      purpose: use, held, concepts: new Set(conceptIds), omitNovelty: true,
    });
    if (evidence.windowTruncated) return unknown;
    const attempts: ConceptEvidenceRow[] = [];
    for (const row of evidence.attempts) {
      if (!concepts.has(row.conceptId)) continue;
      if (!await verifyEvidence([row.submission, ...row.basisRefs])) return unknown;
      for (const ref of row.helpRefs ?? []) await tracked.fact(ref.id, { mode: 'pinned', rev: ref.rev });
      if (row.assessment) {
        const basis = access.trackAssessment && await workspaceAssessmentBasis(
          tx, { ...row.assessment, kind: 'slot', mode: 'following' }, access.maySend, use, held,
        );
        if (!basis) return unknown;
        access.trackAssessment?.(basis);
      }
      if (row.submission.id !== submitted.id && row.evidenceKind !== 'correction') {
        const fact = await reader.fact(row.submission.id, { mode: 'following' });
        if (fact.type === posttestSubmissionType) {
          if (!await controlled.openControlledSubmission(tx, tracked, wb.workbookAttempt(fact.value), row.recordedTick))
            return unknown;
        } else if (!await openWorkbookQuestionSources(tx, fact, sourceAccess, row.itemId)) return unknown;
      }
      attempts.push(row);
    }
    const conceptHistory = projectDiagnosisConceptHistory(conceptIds, concepts, attempts);
    const independentItems = new Set<string>();
    for (const row of attempts) {
      if (row.submission.id === submitted.id && row.submission.rev === submitted.rev &&
          row.itemId && !evidence.incompleteConceptIds.has(row.conceptId) && independentObservation(row))
        independentItems.add(row.itemId);
    }
    const recipient = { callerPurpose: use, maySend: access.maySend };
    const signals = [];
    if (access.trackRetention) {
      const { forecasts } = await readAuthorizedRetention(tx, recipient);
      for (const entry of forecasts) {
        const matching = filterValidDiagnosisSignals(conceptForecastSignals([entry], links, conceptIds), concepts);
        if (!matching.length || entry.facts.some(({ fact }) => held.has(fact.ref.id))) continue;
        const basis = await readRetentionBasis(tx, {
          kind: 'slot', slotType: forecastType, slotKey: entry.view.key,
          derivationId: k.derivationId(entry.view.id), mode: 'following',
        }, recipient);
        if (!basis) continue;
        const target = entry.forecast.input.target;
        const paper = entry.facts.find(({ fact }) => fact.ref.id === target.paper.id)?.fact;
        const item = paper && wb.workbookPaper(paper.value).questions.find(q => q.id === target.itemId);
        for (const link of await match(item?.sourceQuestionRef)) {
          if (matching.some(s => s.conceptId === link.conceptId) &&
              !await verifyLink(link.edgeRef.id, link.edgeRef.rev)) return unknown;
        }
        access.trackRetention(basis);
        for (const { fact, input } of entry.facts) access.track(fact, input.mode);
        signals.push(...matching);
      }
    }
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
    const crystals = await readDiagnosisCrystals(tx, access, held, conceptHistory, readers);
    return {
      imageCrop: image, conceptHistory, independentItems, crystals, retention,
      mastery: projectDiagnosisMastery(conceptIds, masteryConcepts),
    };
  } catch (error) {
    if (!k.isFactUnavailable(error) && !isWorkbookUnavailable(error)) throw error;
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
  const use = access.purpose ?? purpose;
  const read = k.createAuthorizedFactReader(tx, use, access.maySend);
  return ifAvailable(async () => {
    const [current, paper] = await Promise.all([
      read.fact(submission.ref.id, { mode: 'following' }),
      read.fact(release.releaseRef.id, { mode: 'following' }),
    ]);
    if (current.ref.rev !== submission.ref.rev) return;
    const result = await readSavedWorkbookAssessment(tx, release.releaseRef, current, paper, cutoff, use, access.maySend);
    if (!result) return;
    if (access.trackAssessment) {
      const [row] = await k.readSlotDerivations(tx, { id: result.derivationId, currentOnly: true, limit: 1 });
      if (!row) return;
      const basis = await workspaceAssessmentBasis(tx, {
        slotType: wb.workbookFormalAssessmentType, slotKey: row.slotKey, derivationId: k.derivationId(row.id),
        kind: 'slot', mode: 'following',
      }, access.maySend, use);
      if (!basis) return;
      access.trackAssessment(basis);
    }
    access.track(current, 'following');
    access.track(paper, 'following');
    return result;
  });
}

import { openWorkbookDiagnosisSource } from '../knowledge/workbook-diagnosis-source.ts';

export async function readWorkbookDiagnosis(tx: k.ReadTransaction, reference: string | SourceRefV1, access: DiagnosisAccess) {
  const opened = await openWorkbookDiagnosisSource(tx, reference, access);
  if (!opened) return;
  const { source, submission, basis } = opened;
  if (!basis) return {
    id: source.id, rev: source.rev, title: source.title, sourceRef: source.sourceRef,
    ...openedSubmission(submission, false),
  };
  const { attempt, birth, paper } = basis;
  // The source resolver's collection buffer was already drained when it returned the paper.
  const sourceAccess = { ...basis.sourceAccess, ...access };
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
    const context = await readDiagnosisContext(tx, attempt, submission.ref, sourceAccess);
    const diagnosis = workbookDiagnosisView(
      source,
      attempt,
      paper,
      { ref: submission.ref, cutoff: birth.tick, targets, events },
      reviewed?.assessments ?? [],
      formalDiagnosisSummary(formal, attempt.paper, reviewed?.appeals),
      workbookAttemptView(submission.ref.id, attempt, [], formal?.result, reviewed?.appeals).feedback,
      context,
    );
    return diagnosis && { ...diagnosis, mistake_crystals: context.crystals };
  });
}
