import type { PythonDeriverHost } from '@mangekyo/python-deriver';
import {
  createBusScope, factId, isFactUnavailable, listFactIds, listLiveFactRows, readable, readLearnerClock,
  readObjectCatalog, snapshotFactReaders, stableId,
  readCognitionCheckpoint, type publishCognitionCheckpoint,
  type FactSnapshot, type BusWitness, type ExternalSourceCheck, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import {
  conceptForecastSignals, visibleConceptEvidence, readPaperConceptQuestions, readConceptAttemptEvidence, type ConceptEvidenceRow,
} from '@mangekyo/module-activity/views/concept-evidence';
import { projectGraphMastery, withCapturedPaperReview } from '@mangekyo/module-activity/views/graph-mastery-evidence';
import { interactiveCheck, interactiveCheckType, interactiveEvents } from '@mangekyo/module-activity/views/interactive-check';
import { shadowCognitionEvent } from '@mangekyo/module-activity/views/shadow-observation-evidence';
import { busWitnessOf } from '@mangekyo/module-activity/views/validation';
import { extractDiscipline, readAuthorizedKnowledgeGraph } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { projectBatchConceptMastery } from '@mangekyo/module-learner/views/knowledge-mastery';
import { graphMasteryConceptGraph } from '@mangekyo/module-learner/views/graph-mastery';
import { busWitnessKey } from '@mangekyo/module-learner/views/memory-evidence';
import { checkStudioExternalFact, createExternalSourceReader, verifyExternalSourceFact } from '../core/external-source-host.ts';
import { loadGraphRefusalState } from '../core/decisions.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { groundedMotifPairs } from '@mangekyo/module-plan/views/motif-breakdown-prompt';
import { purpose, ulidExact } from '../core/identity.ts';
import { readCurrentQuestionVerification } from './iqdb.ts';
import { readAuthorizedRetention } from './learner-radar.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { defaultRetentionMethod } from '@mangekyo/module-learner/views/retention';
import { masteryEvaluator } from './mastery-evaluator.ts';
import { readActiveMisconceptionConceptIds } from './misconception-read.ts';
import type { LearnerMisconceptions } from './misconceptions.ts';
import { readShadowEvidence } from './shadow-observations.ts';
import { createKnowledgeGraphAccess, readMotifNote } from './source-read.ts';
import {
  assetType, checkQuestionTeachingSources, publicQuestionBlocks, questionAsset, questionPrompt,
} from '@mangekyo/module-content/views/asset-contract';
import {
  knowledgeEdgeEvidenceType, knowledgeEdgeType, openKnowledgeEdgeRevision, parseEdgeEvidence, type KnowledgeEdge,
} from '@mangekyo/module-content/views/knowledge-edge';
import { openQuestionMetaDraft, readQuestionState, validateQuestionMetaReferences } from '@mangekyo/module-content/views/question-state';
import {
  buildInterleavedDiscriminationPack, interleavedQuiet, permitsInterleaving,
  type InterleavedConcept, type InterleavedContext, type InterleavedQuestion,
} from '@mangekyo/module-plan/views/interleaved-discrimination';
import { loadFlowDirectorySnapshot } from '../core/record-flow.ts';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { recordFlowAttempts } from '@mangekyo/module-learner/views/record-flow';
import { disciplineLookup } from '@mangekyo/module-plan/views/exam-taper';
import type { PlanCandidate } from '@mangekyo/module-plan/views/today';
import {
  matchesC5Refusal, normalizeRefusalScope, type TodayRefusalScope,
} from '@mangekyo/module-plan/views/today-c5-signals';
import { asRecord, trimmedStr } from '@mangekyo/module-plan/views/validation';

export const graphEvidenceReader = (
  tx: ReadTransaction, readers: ReturnType<typeof snapshotFactReaders>, use: string, check: ExternalSourceCheck,
  permits: (fact: FactSnapshot) => boolean = () => true,
) => createExternalSourceReader(tx, { purpose: use, check, remoteOnly: true, base: readers(use, permits) });

export async function readMotifPairs(tx: ReadTransaction, check: ExternalSourceCheck, pageId?: string) {
  const read = graphEvidenceReader(tx, snapshotFactReaders(tx), purpose, check);
  if (pageId !== undefined && !ulidExact.test(pageId)) throw new RequestError(409, '教材位置已变化，请重新打开。');
  const access = createKnowledgeGraphAccess(tx, read, purpose, check);
  const graph = await readAuthorizedKnowledgeGraph(tx, { ...access, motifEvidence: true });
  const concepts = new Set(graph.nodes.filter(n => n.chapters?.some(c => c.id === pageId)).map(n => n.id));
  const edges = graph.edges.filter(edge => edge.kind === 'shares_motif' &&
    (!pageId || concepts.has(edge.fromId) || concepts.has(edge.toId)));
  if (!edges.length) return { read, pairs: [], concepts };
  const held = await access.readHolds();
  const { attempts } = await readConceptAttemptEvidence(tx, read, graph.questionConceptLinks, isFactUnavailable, {
    purpose, held, concepts: new Set(edges.flatMap(edge => [edge.fromId, edge.toId])),
  });
  const independent = new Set(visibleConceptEvidence(attempts, held).filter(a =>
    a.exposure === 'independent' && a.outcome !== 'unknown' && a.evidenceKind !== 'correction',
  ).map(a => a.conceptId));
  const pairs = groundedMotifPairs(graph.nodes.map(node => ({
    ...node, notesCount: node.counts.notes, independentCount: Number(independent.has(node.id)),
  })), edges);
  return { read, pairs, concepts };
}

type PairContext = Awaited<ReturnType<typeof readMotifPairs>>;

export async function readMotifNotes(tx: ReadTransaction, { read, pairs }: PairContext) {
  const notes: { id: string; edgeId: string; text: string }[] = [];
  if (!pairs.length) return notes;
  const eligible = new Set(pairs.flatMap(pair => pair.edgeIds));
  const rows = await readObjectCatalog(tx, { types: [knowledgeEdgeEvidenceType], purpose, order: 'created_desc' });
  for (const row of rows) {
    const { edge, motifNote } = parseEdgeEvidence(row.data);
    if (!motifNote || !eligible.has(motifNote.edgeRef.id)) continue;
    const note = await readable(() => readMotifNote(read, edge, motifNote));
    if (note) notes.push({ id: row.id, edgeId: motifNote.edgeRef.id, text: note.text });
  }
  return notes;
}

export async function readMasterySnapshot(
  tx: ReadTransaction, use: string, check: ExternalSourceCheck, asOf: string,
  retentionUse = purpose, python?: Pick<PythonDeriverHost, 'derive'>,
  {
    permits, selectAttempts, suppressedConcepts, causes, held: currentHolds,
    readers = snapshotFactReaders(tx), prepareCheckpoint = false,
  }: {
    prepareCheckpoint?: boolean;
    readers?: ReturnType<typeof snapshotFactReaders>;
    held?: ReadonlySet<string>;
    suppressedConcepts?: ReadonlySet<string> | undefined;
    permits?: (fact: FactSnapshot) => boolean;
    selectAttempts?: (rows: readonly ConceptEvidenceRow[]) => readonly ConceptEvidenceRow[];
    causes?: LearnerMisconceptions;
  } = {},
) {
  const [held, refused] = await Promise.all([
    currentHolds ?? listMemoryHolds(tx),
    loadGraphRefusalState(tx),
  ]);
  // Shared papers need item-level suppression before dropping held targets (see readGrowthHolds).
  const read = graphEvidenceReader(tx, readers, use, check, permits);
  const access = createKnowledgeGraphAccess(tx, read, use, check, read.preloadFollowing, held, refused);
  const graphRaw = await readAuthorizedKnowledgeGraph(tx, access);
  const { byConcept: paperQuestionsByConcept, selected: paperCandidates } = await readPaperConceptQuestions(
    tx, read, isFactUnavailable, use, graphRaw, held,
  );
  const graph = {
    ...graphRaw,
    nodes: graphRaw.nodes.map(node => {
      const extra = paperQuestionsByConcept.get(node.id);
      if (!extra) return node;
      const byId = new Map(node.questions.map(item => [item.id, item]));
      for (const item of extra) if (!byId.has(item.id)) byId.set(item.id, item);
      return { ...node, questions: [...byId.values()], counts: { ...node.counts, questions: byId.size } };
    }),
  };
  const misconceptions = await readActiveMisconceptionConceptIds(tx, read, check, causes);
  const conceptIds = graph.nodes.map(n => n.id);
  const local = python && use === 'storage' && !permits && !held.size && !suppressedConcepts?.size;
  const checkpoint = local ? await readCognitionCheckpoint(tx, defaultRetentionMethod) : undefined;
  const prefix = checkpoint?.prefix;
  const evidenceConcepts = new Set(conceptIds);
  for (const id of suppressedConcepts ?? []) evidenceConcepts.add(factId(id));
  const prefixRows = prefix ? prefix.attempts as ConceptEvidenceRow[] : [];
  // 保留同题暂缓标记直到 selectAttempts 和 visibleConceptEvidence 完成题位裁剪。
  const evidence = await readConceptAttemptEvidence(tx, read, graph.questionConceptLinks, isFactUnavailable, {
    purpose: use, concepts: evidenceConcepts,
    ...(prepareCheckpoint && { checkStandalone: true }),
    ...(prefix && {
      appendedSubmissionIds: prefix.appended,
      prefixSubmissionIds: [...new Set(prefixRows.map(row => row.submission.id))],
    }),
  });
  const { incompleteConceptIds, windowTruncated, unassistedRetries } = evidence;
  const rows = prefix ? [...evidence.attempts, ...prefixRows] : evidence.attempts;
  const conceptSet = new Set<string>(conceptIds);
  const visible = visibleConceptEvidence(rows, held, suppressedConcepts, selectAttempts?.(rows));
  const attempts = visible.filter(row => conceptSet.has(row.conceptId)).map(row => {
    if (!row.criteria) return row;
    const criteria = row.criteria.flatMap(c => {
      if (!c.kc_links.length) return [c];
      const links = c.kc_links.filter(link => conceptSet.has(link.kc_id));
      return links.length ? [{ ...c, kc_links: links }] : [];
    });
    return { ...row, criteria };
  });
  const retentionMaySend = (fact: FactSnapshot) => !held.has(fact.ref.id) && (permits?.(fact) ?? true);
  const retention = await readAuthorizedRetention(tx, {
    callerPurpose: retentionUse, maySend: retentionMaySend,
  }, async fact => Boolean(retentionMaySend(fact) &&
    await readable(() => verifyExternalSourceFact(tx, fact, retentionUse, check, true))));
  const shadowEvidence = await readShadowEvidence(tx, asOf, { check, forCognition: Boolean(python) });
  const auxiliaryEvidence = shadowEvidence.flatMap(({ evidence, fact, mount, concept }) =>
    concept && conceptSet.has(concept.ref.id) && ![fact, mount.source, mount.turn].some(item => held.has(item.ref.id)) ? [{
      event: shadowCognitionEvent(evidence, concept.ref.id),
      witnesses: [busWitnessOf(fact, 'following'), busWitnessOf(mount.source, 'following'),
        busWitnessOf(mount.turn, 'following'), busWitnessOf(concept, 'pinned')],
    }] : [],
  );
  const checkUse = use === 'storage' ? purpose : use;
  const auxiliaryRead = graphEvidenceReader(tx, readers, checkUse, check, permits);
  if (python) {
    const ids = await listFactIds(tx, { types: [interactiveCheckType], purpose: checkUse, order: 'changed_desc' });
    for (let i = 0; i < ids.length; i += 256) await auxiliaryRead.preloadFollowing(ids.slice(i, i + 256));
    for (const id of ids) {
      if (held.has(id)) continue;
      const fact = await readable(() => auxiliaryRead.fact(id, { mode: 'following' }));
      if (!fact) continue;
      const { turnId, sessionId } = interactiveCheck(fact.value);
      if (!turnId || held.has(turnId) || (sessionId && (held.has(sessionId) || held.has(stableId('classroom', sessionId))))) continue;
      const turn = await readable(() => auxiliaryRead.fact(factId(turnId), { mode: 'following' }));
      if (!turn || turn.type !== 'activity.studyTurn') continue;
      for (const event of interactiveEvents(fact)) {
        const id = event.concept_ids[0]!;
        if (held.has(id) || suppressedConcepts?.has(id) || !conceptSet.has(id)) continue;
        const concept = await readable(() => auxiliaryRead.fact(factId(id), { mode: 'following' }));
        if (!concept) continue;
        auxiliaryEvidence.push({ event, witnesses: [fact, turn, concept].map(f => busWitnessOf(f, 'following')) });
      }
    }
  }
  const auxiliaryKeys = new Set(auxiliaryEvidence.flatMap(({ witnesses }) => witnesses.map(busWitnessKey)));
  const evidenceConceptIds = new Set<string>([
    ...attempts.map(row => row.conceptId),
    ...incompleteConceptIds,
    ...misconceptions,
  ]);
  for (const { event } of auxiliaryEvidence) for (const id of event.concept_ids) evidenceConceptIds.add(id);
  const conceptGraph = python && graphMasteryConceptGraph(conceptIds, graph.edges, evidenceConceptIds);
  const allForecasts = conceptForecastSignals(retention.forecasts, graph.questionConceptLinks, conceptIds)
    .filter(signal => !held.has(signal.conceptId) && !suppressedConcepts?.has(signal.conceptId) &&
      signal.basisRefs.every(ref => !held.has(ref.id) && !suppressedConcepts?.has(ref.id)));
  let candidate: Parameters<typeof publishCognitionCheckpoint>[1] | undefined;
  const publish = local && prepareCheckpoint && !selectAttempts && !incompleteConceptIds.size &&
    !windowTruncated && attempts.length === rows.length;
  const watermark = python ? await readLearnerClock(tx) : undefined;
  const cognition = python && watermark
    ? await projectGraphMastery({
        tx, links: graph.questionConceptLinks, read, isUnavailable: isFactUnavailable,
        conceptGraph,
        evidence: { attempts, incompleteConceptIds, ...(windowTruncated ? { windowTruncated } : {}) },
        auxiliaryEvidence, forecasts: allForecasts,
        scope: { learner: tx.learner, purpose: use, recipientId: tx.learner, asOf, clockWatermark: watermark },
        concepts: conceptIds, activeMisconceptionConceptIds: misconceptions,
      }, masteryEvaluator('graph', python, async refs => {
        const opened: BusWitness[] = [];
        for (const ref of refs) {
          if (held.has(ref.id)) continue;
          const f = await (auxiliaryKeys.has(busWitnessKey(ref)) ? auxiliaryRead : read).reopen(ref).catch(() => undefined);
          if (f && f.ref.id === ref.id && f.ref.rev === ref.rev &&
              f.accessEpoch === ref.accessEpoch && (!ref.type || f.type === ref.type)) {
            opened.push(ref);
          }
        }
        return opened;
      }, checkpoint || publish ? {
        base: checkpoint?.state ?? '',
        ...(publish && {
          prepare(state, slice, refs) {
            if (state === checkpoint?.state || !slice.concept_graph) return;
            const { nodes, edges } = slice.concept_graph;
            const selected = new Set(refs.map(ref => ref.id));
            const complete = evidence.standalone && attempts.every(row => selected.has(row.submission.id) &&
              row.basisRefs.every(ref => selected.has(ref.id)));
            candidate = {
              learner: tx.learner, watermark, method: defaultRetentionMethod, state, refs,
              graph: [...nodes.map(n => ({ id: n.kc_id })), ...edges.map(e => e.ref)],
              assessments: attempts.flatMap(row => row.assessment ?? []),
              ...(complete && { attempts }),
            };
          },
        }),
      } : undefined))
    : undefined;
  const latestTickByConcept = new Map<string, bigint>();
  for (const row of attempts) {
    if (row.exposure !== 'independent') continue;
    const tick = BigInt(row.recordedTick);
    if (tick > (latestTickByConcept.get(row.conceptId) ?? -1n)) latestTickByConcept.set(row.conceptId, tick);
  }
  const currentForecasts = allForecasts.filter(s => BigInt(s.observedThrough) >= (latestTickByConcept.get(s.conceptId) ?? 0n));
  const mastery = cognition?.mastery ?? projectBatchConceptMastery({
    asOf, conceptIds, attempts, forecasts: allForecasts, incompleteConceptIds, activeMisconceptionConceptIds: misconceptions,
  });
  const reviewed = await withCapturedPaperReview(
    tx, { ...read, slot: readCurrentQuestionVerification(tx) }, use, graph.questionConceptLinks, mastery,
  );
  await checkpoint?.assertCurrent();
  return {
    ...(candidate && { checkpoint: candidate }),
    openEvidence: () => openMasteryEvidence(tx, use, attempts, permits),
    readers, read, graph, paperCandidates, attempts, incompleteConceptIds, unassistedRetries,
    masteryEdges: conceptGraph?.edges ?? [],
    attemptsWindowTruncated: windowTruncated, retention, shadowEvidence, forecasts: currentForecasts,
    ...(cognition ? { cognition: cognition.view } : {}),
    mastery: reviewed,
  };
}

const eligibleFact = (fact: FactSnapshot) => {
  const data = asRecord(fact.value);
  const presets = [data.privacyPreset, data.purposePreset, data.d06Tier, data.privacy, data.purpose].flat().map(trimmedStr);
  return !isCuriosityIsolated(fact) && data.turnOnly !== true &&
    permitsInterleaving(fact.purpose) && permitsInterleaving([purpose, ...presets]);
};

function strategyReader(tx: ReadTransaction) {
  const reader = snapshotFactReaders(tx)(purpose, eligibleFact);
  return {
    async fact(...args: Parameters<typeof reader.fact>) {
      const fact = await reader.fact(...args);
      await checkStudioExternalFact(tx, fact, purpose, 'learner');
      return fact;
    },
  };
}

async function readQuestion(
  read: ReturnType<typeof strategyReader>, question: FactSnapshot, conceptId: string, chapterTitle: string,
): Promise<InterleavedQuestion | null> {
  const asset = questionAsset(question.value);
  if (asset.blocks.some(block => block.body.kind === 'sharedMaterial') ||
    publicQuestionBlocks(asset).some(block => block.id !== asset.promptBlockId)) return null;
  await checkQuestionTeachingSources(read, asset);
  const { state } = await readQuestionState(read, question.ref.id);
  if (state.arithmeticPractice || state.restrictions.length) return null;
  const { draft } = await openQuestionMetaDraft(read, question.ref);
  validateQuestionMetaReferences(draft);
  const meta = draft.append_metadata;
  const tag = meta?.tags.find(t => t.kind === 'discriminator' && t.contrast);
  if (!tag?.contrast || !meta) return null;
  const solution = meta.solutions.find(s => !s.method.includes('作答耗时校准'));
  const strategy = solution?.method && solution.method !== '参考解法' ? solution.method :
    meta.tags.find(t => t.kind === 'optional_method')?.term ?? meta.hint_ladder?.l1 ?? solution?.hints?.[0];
  if (!strategy || strategy.length > 160) return null;
  return {
    questionId: question.ref.id, conceptId, chapterTitle, strategy, prompt: questionPrompt(asset),
    discriminator: { term: tag.term, ...tag.contrast }, purpose: question.purpose,
  };
}

export async function projectInterleavedDiscriminationCandidate(
  tx: ReadTransaction, context: InterleavedContext,
  refused: TodayRefusalScope | readonly string[], held: ReadonlySet<string>,
) {
  const refusalScope = normalizeRefusalScope(refused);
  if (interleavedQuiet(context) || refusalScope.unscoped) return null;
  const possible = await listLiveFactRows(tx, { types: [knowledgeEdgeType], purpose, jsonField: ['kind', 'confusable'], limit: 1 });
  if (!possible.length) return null;
  const { snapshots, snap } = await loadFlowDirectorySnapshot(tx, {
    purpose,
    directory: 'confusable',
    excludedIds: held,
    include: async (_, fact) => eligibleFact(fact),
    includeDerivations: [
      'predict.forecast', 'learner.cognition',
      'activity.workbookRubricAssessment', 'activity.workbookFormalAssessment',
    ],
  });
  const read = strategyReader(tx);
  const relations: KnowledgeEdge[] = [];
  for (const fact of snapshots.values()) {
    if (fact.type !== knowledgeEdgeType ||
      !['confusable', 'targets_concept', 'maps_to_chapter'].includes(trimmedStr(asRecord(fact.value).kind))) continue;
    const opened = await openKnowledgeEdgeRevision({ learner: tx.learner, read }, fact.ref.id, { mode: 'following' })
      .catch(() => null);
    if (!opened) continue;
    const { edge } = opened;
    if ([edge.from, edge.to].every(e => snapshots.get(e.sourceUse.id)?.ref.rev === e.sourceUse.rev)) relations.push(edge);
  }
  const edges = relations.filter(e => e.kind === 'confusable' && e.from.kind === 'concept' && e.to.kind === 'concept')
    .map(e => ({ kind: e.kind, from: e.from.sourceUse.id, to: e.to.sourceUse.id, scope: e.scope, purpose: [purpose] }));
  const concepts: InterleavedConcept[] = [];
  const questions: InterleavedQuestion[] = [];
  const chapters = new Map<string, string>();
  for (const edge of relations) {
    if (edge.kind !== 'maps_to_chapter') continue;
    const chapter = asRecord(snapshots.get(edge.to.sourceUse.id)?.value);
    if (!chapter.archived && trimmedStr(chapter.title)) chapters.set(edge.from.sourceUse.id, trimmedStr(chapter.title));
  }
  const disciplines = refusalScope.targetIds.length ? disciplineLookup(snap) : undefined;
  for (const id of new Set(edges.flatMap(e => [e.from, e.to]))) {
    const concept = snapshots.get(id);
    const mastery = snap.masteryByConcept?.get(id);
    const subject = extractDiscipline(concept?.value);
    if (!concept || !subject || mastery?.beliefState !== 'observed') continue;
    const disciplineIds = disciplines ? [...disciplines.refusalDisciplineIds(id, subject)] : [];
    if (matchesC5Refusal({ id, conceptId: id, disciplineIds }, refusalScope)) continue;
    concepts.push({
      id, subject, purpose: concept.purpose, beliefState: mastery.beliefState, stabilityDays: mastery.stabilityDays ?? null,
      lastAttemptAt: recordFlowAttempts(id, snap).find(a => a.verdict !== 'unanswered')?.occurredAt ?? null,
    });
    for (const link of relations) {
      if (link.kind !== 'targets_concept' || link.to.sourceUse.id !== id) continue;
      const question = snapshots.get(link.from.sourceUse.id);
      const chapter = chapters.get(link.from.sourceUse.id) ?? chapters.get(id);
      if (question?.type !== assetType || !chapter) continue;
      const item = await readQuestion(read, question, id, chapter).catch(() => null);
      if (item) questions.push(item);
    }
  }
  const pack = buildInterleavedDiscriminationPack({ context, concepts, edges, questions });
  if (!pack) return null;
  const id = stableId('blind-strategy', context.day, JSON.stringify(pack));
  return {
    id: 'strategy:' + id, focus: pack.focus, kind: 'probe', topic: pack.subject, minutes: pack.minutes,
    title: '盲选起手式 · ' + pack.subject, input: 'tap', open: { kind: 'activity', id, rev: 1 },
    reason: '和同伴一起辨析易混的旧题，只选第一步。', evidence: pack.items.map(item => item.questionId),
    durationBasis: '两道题，只辨起手式。', delayImpact: '可以留到下次再辨析。',
  } satisfies PlanCandidate;
}

// Bind the catalog to the already authorized, effective observations of this snapshot.
// Neither a stored "eligible" flag nor a matching concept identifier proves attribution.
export function openMasteryEvidence(
  tx: ReadTransaction, use: string, attempts: readonly ConceptEvidenceRow[], permits: (f: FactSnapshot) => boolean = () => true,
) {
  const key = (id: string, rev: number, item: string, concept: string) => JSON.stringify([id, rev, item, concept]);
  const rows = new Map(attempts.map(row => [
    key(row.submission.id, row.submission.rev, row.itemId ?? row.questionId, row.conceptId), row,
  ]));
  const authorized = new Set(attempts.flatMap(r => [r.submission.id, r.conceptId, r.questionId, ...r.basisRefs.map(b => b.id)]));
  const bus = createBusScope(tx, {
    actor: 'learner', purpose: use, maySend: permits, defaultPreset: 'source',
    presets: new Map([['source', (fact: FactSnapshot) => fact.ref]]),
    catalog: {
      verify: async fact => authorized.has(fact.ref.id),
      async qualify(fact, event) {
        if (!event.conceptId) return;
        const row = rows.get(key(fact.ref.id, fact.ref.rev, event.itemId, event.conceptId));
        if (!row || row.submission.type !== fact.type || (row.evidenceKind ?? 'attempt') !== event.kind) return;
        const track = row.exposure === 'independent' ? 'independent' : row.exposure === 'exposed' ? 'assisted' : 'context';
        return { track, outcome: row.outcome, helpLevel: row.helpLevel };
      },
    },
  });
  const types = [...new Set(attempts.map(row => row.submission.type))];
  return (conceptId: ConceptEvidenceRow['conceptId'], limit = 50, cursor?: string) =>
    bus.query({ types, limit, catalog: { version: 1, view: 'evidence', conceptId, ...(cursor && { cursor }) } });
}
