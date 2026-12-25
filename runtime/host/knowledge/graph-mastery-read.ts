import type { PythonDeriverHost } from '@mangekyo/python-deriver';
import {
  createBusScope, factId, isFactUnavailable, listFactIds, listLiveFactRows, readable, readLearnerClock,
  readObjectCatalog, snapshotFactReaders, stableId,
  readCognitionCheckpoint, type publishCognitionCheckpoint,
  type FactSnapshot, type BusWitness, type ExternalSourceCheck, type ExternalSourceRecipient, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import {
  conceptForecastSignals, visibleConceptEvidence, readPaperConceptQuestions, readConceptAttemptEvidence, type ConceptEvidenceRow,
} from '@mangekyo/module-activity/views/concept-evidence';
import { projectGraphMastery, withCapturedPaperReview } from '@mangekyo/module-activity/views/graph-mastery-evidence';
import { interactiveCheck, interactiveCheckType, interactiveEvents } from '@mangekyo/module-activity/views/interactive-check';
import { workbookAttempt, workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { shadowCognitionEvent } from '@mangekyo/module-activity/views/shadow-observation-evidence';
import { busWitnessOf, tryOr } from '@mangekyo/module-activity/views/validation';
import { extractDiscipline, readAuthorizedKnowledgeGraph } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { projectBatchConceptMastery } from '@mangekyo/module-learner/views/knowledge-mastery';
import { graphMasteryConceptGraph } from '@mangekyo/module-learner/views/graph-mastery';
import vocabEncounter from '@mangekyo/module-learner/facts/vocab-encounter';
import {
  mergeMistakeMicrocardRows, projectMemorizeEvidenceForCognition,
} from '@mangekyo/module-learner/views/memorize-read';
import { projectFaultMicrocardDrips } from '@mangekyo/module-plan/views/asymmetric-recipe';
import rule from '@mangekyo/module-plan/facts/rule';
import { revokedDripIdsFromRules } from '@mangekyo/module-plan/views/rules';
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
import {
  collectSingleConceptFaultWitnesses, FLOW_DERIVATION_SLOT_TYPES, recordFlowAttempts, type FlowGraphSnapshot,
} from '@mangekyo/module-learner/views/record-flow';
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

// 只数同一用途内已核验的原提交题位，多条概念映射或来源不重复计数。
export function motifEvidenceCounts(rows: readonly ConceptEvidenceRow[]) {
  const keys = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!row.itemId || row.evidenceKind === 'correction' || row.outcome === 'unknown' ||
        row.exposure !== 'independent' || row.helpLevel !== 'independent') continue;
    const seen = keys.get(row.conceptId) ?? new Set<string>();
    seen.add(JSON.stringify([row.submission.id, row.submission.rev, row.itemId]));
    keys.set(row.conceptId, seen);
  }
  return (id: string) => keys.get(id)?.size ?? 0;
}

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
  const independent = motifEvidenceCounts(visibleConceptEvidence(attempts, held));
  const pairs = groundedMotifPairs(graph.nodes.map(node => ({
    ...node, notesCount: node.learnerNoteCount ?? 0, independentCount: independent(node.id),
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

// 只重开在本次授权题位中仍有唯一原错题的微卡。词面和客户端 conceptId 均不能建立归属。
async function recallEvidence(
  tx: ReadTransaction, read: ReturnType<typeof graphEvidenceReader>, attempts: readonly ConceptEvidenceRow[],
  held: ReadonlySet<string>, asOf: string,
) {
  const faults = attempts.filter(row => row.submission.type === workbookAttemptType && row.itemId &&
    (row.outcome === 'incorrect' || row.outcome === 'partial') && !held.has(row.submission.id));
  if (!faults.length) return [];
  const byDrip = Map.groupBy(faults, row => `drip:${row.submission.id}:${row.conceptId}`);
  const ids = await listFactIds(tx, {
    types: [vocabEncounter.type], purpose, jsonField: ['dripId', [...byDrip.keys()]],
  });
  if (!ids.length) return [];
  const { snap } = await loadFlowDirectorySnapshot(tx, {
    purpose, directory: 'memorize', includeDerivations: FLOW_DERIVATION_SLOT_TYPES,
    excludedIds: held, propagateHolds: true,
  });
  const pending = new Map([...Map.groupBy(faults, row => row.submission.id)].map(([id, rows]) =>
    [id, new Set(rows.map(row => row.itemId!))] as const));
  const revoked = await listLiveFactRows(tx, {
    types: [rule.type], purpose: 'storage', jsonField: ['kind', 'drip_revoke'],
  });
  const revokedIds = revokedDripIdsFromRules(revoked.map(row => rule.schema.parse(row.data)));
  const cards = new Map(collectSingleConceptFaultWitnesses(snap, pending).flatMap(fault => {
    const drips = projectFaultMicrocardDrips([fault], { revokedIds });
    const rows = drips[0] && byDrip.get(drips[0].dripId);
    const row = rows?.length === 1 && rows[0];
    if (!row || (fault.questionId !== row.itemId && fault.questionId !== row.questionId)) return [];
    return mergeMistakeMicrocardRows([], { drips, revokedIds }).map(card => [card.dripId, { card, row }] as const);
  }));
  if (!cards.size) return [];
  for (let i = 0; i < ids.length; i += 256) await read.preloadFollowing(ids.slice(i, i + 256));
  const evidence = [];
  for (const id of ids) {
    if (held.has(id)) continue;
    const fact = await readable(() => read.fact(id, { mode: 'following' }));
    if (!fact || isCuriosityIsolated(fact)) continue;
    const value = tryOr(() => vocabEncounter.schema.parse(fact.value));
    if (!value?.dripId || value.deckId || value.signal.sourceOrigin !== 'personal') continue;
    const match = cards.get(value.dripId);
    if (!match || match.card.key !== value.key || match.card.lang !== value.lang) continue;
    const { row } = match;
    if (row.conceptId !== value.conceptId || !(Date.parse(row.occurredAt) <= Date.parse(value.createdAt) &&
      Date.parse(value.createdAt) <= Date.parse(asOf))) continue;
    const refs = [row.submission, { id: row.questionId, rev: row.questionRev }, ...row.basisRefs];
    const opened = await readable(async () => Promise.all([
      read.fact(row.conceptId, { mode: 'following' }),
      ...refs.map(ref => read.fact(ref.id, { mode: 'following' })),
    ]));
    if (!opened || opened.some(f => held.has(f.ref.id) || isCuriosityIsolated(f)) ||
        refs.some((ref, i) => opened[i + 1]?.ref.rev !== ref.rev)) continue;
    const { events } = projectMemorizeEvidenceForCognition([{ ref: fact.ref, value, conceptId: row.conceptId }]);
    evidence.push({ event: events[0]!, witnesses: [fact, ...opened].map(f => busWitnessOf(f, 'following')) });
  }
  return evidence;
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
    if (checkUse === purpose && !windowTruncated) {
      const eligible = attempts.filter(a =>
        !incompleteConceptIds.has(a.conceptId) && !suppressedConcepts?.has(a.conceptId));
      auxiliaryEvidence.push(...await recallEvidence(tx, auxiliaryRead, eligible, held, asOf));
    }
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

function strategyReader(tx: ReadTransaction, held: ReadonlySet<string>, maySend?: ExternalSourceRecipient) {
  const reader = snapshotFactReaders(tx)(purpose, fact =>
    !held.has(fact.ref.id) && eligibleFact(fact) && (!maySend || maySend(fact)));
  const basis = new Map<string, FactSnapshot>();
  return {
    basis,
    async fact(...args: Parameters<typeof reader.fact>) {
      const fact = await reader.fact(...args);
      await checkStudioExternalFact(tx, fact, purpose, maySend ?? 'learner');
      basis.set(fact.ref.id, fact);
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
    questionId: question.ref.id, questionRev: question.ref.rev, conceptId, chapterTitle, strategy, prompt: questionPrompt(asset),
    discriminator: { term: tag.term, ...tag.contrast }, purpose: question.purpose,
  };
}

/** 仅接纳同一教学快照里已核验的原提交题位。是否独立成功仍由掌握投影裁决。 */
function attemptedStrategyQuestions(snap: FlowGraphSnapshot, rows: readonly ConceptEvidenceRow[], asOf: number) {
  const answered = new Map<string, ConceptEvidenceRow>();
  const opened = new Map<string, ReturnType<typeof workbookAttempt>>();
  for (const row of rows) {
    const { submission, conceptId, questionId, questionRev, itemId } = row;
    if (!itemId || submission.type !== workbookAttemptType || !(Date.parse(row.occurredAt) <= asOf)) continue;
    if (!snap.workbookEvidence?.get(`${submission.id}:${submission.rev}:${itemId}`)?.concepts.has(conceptId)) continue;
    if (snap.hiddenAttemptItems?.has(`${submission.id}:${itemId}`)) continue;
    if (snap.factsById.get(questionId)?.rev !== questionRev || [submission, ...row.basisRefs].some(ref => {
      const fact = snap.factsById.get(ref.id);
      return fact?.type !== ref.type || fact.rev !== ref.rev;
    })) continue;
    const attempt = opened.get(submission.id) ?? workbookAttempt(snap.factsById.get(submission.id)!.data);
    opened.set(submission.id, attempt);
    const [item, duplicate] = attempt.paper.questions.filter(q => q.id === itemId);
    const [reply, repeated] = attempt.feedback.filter(f => f.questionId === itemId);
    const ref = item?.sourceQuestionRef;
    if (duplicate || repeated || !reply || reply.result === 'unanswered') continue;
    if (ref?.id !== questionId || ref.rev !== questionRev || (attempt.focusIds && !attempt.focusIds.includes(itemId))) continue;
    if (attempt.answers[itemId] == null && !attempt.questionAttachments?.[itemId]?.length) continue;
    const key = `${conceptId}:${questionId}`;
    if ((answered.get(key)?.occurredAt ?? '') < row.occurredAt) answered.set(key, row);
  }
  return answered;
}

export async function selectInterleavedStrategy(
  tx: ReadTransaction, context: InterleavedContext,
  refused: TodayRefusalScope | readonly string[], held: ReadonlySet<string>,
  local: FlowGraphSnapshot, maySend?: ExternalSourceRecipient,
) {
  const refusalScope = normalizeRefusalScope(refused);
  if (interleavedQuiet(context) || refusalScope.unscoped) return null;
  const possible = await listLiveFactRows(tx, { types: [knowledgeEdgeType], purpose, jsonField: ['kind', 'confusable'], limit: 1 });
  if (!possible.length) return null;
  const { snapshots, snap, evidence } = await loadFlowDirectorySnapshot(tx, {
    purpose,
    directory: 'confusable',
    workbookEvidence: 'mastery',
    learningAsOfMs: Date.parse(context.now),
    ...(maySend && { maySend }),
    excludedIds: held,
    include: async (_, fact) => eligibleFact(fact),
    includeDerivations: [
      'predict.forecast', 'learner.cognition',
      'activity.workbookRubricAssessment', 'activity.workbookFormalAssessment',
    ],
  });
  if (!evidence || evidence.windowTruncated) return null;
  const answered = attemptedStrategyQuestions(snap, evidence.attempts, Date.parse(context.now));
  if (!answered.size) return null;
  const read = strategyReader(tx, held, maySend);
  const relations: KnowledgeEdge[] = [];
  const witnesses = new Map<KnowledgeEdge, FactSnapshot[]>();
  for (const fact of snapshots.values()) {
    if (fact.type !== knowledgeEdgeType ||
      !['confusable', 'targets_concept', 'maps_to_chapter'].includes(trimmedStr(asRecord(fact.value).kind))) continue;
    read.basis.clear();
    const opened = await openKnowledgeEdgeRevision({ learner: tx.learner, read }, fact.ref.id, { mode: 'following' })
      .catch(() => null);
    if (!opened) continue;
    const { edge } = opened;
    if ([edge.from, edge.to].every(e => snapshots.get(e.sourceUse.id)?.ref.rev === e.sourceUse.rev)) {
      relations.push(edge);
      witnesses.set(edge, [...read.basis.values()]);
    }
  }
  const edges = relations.filter(e => e.kind === 'confusable' && e.from.kind === 'concept' && e.to.kind === 'concept')
    .map(e => ({ kind: e.kind, from: e.from.sourceUse.id, to: e.to.sourceUse.id, scope: e.scope, purpose: [purpose] }));
  const concepts: InterleavedConcept[] = [];
  const questions: InterleavedQuestion[] = [];
  const chapters = new Map<string, { title: string; edge: KnowledgeEdge }>();
  const questionBasis = new Map<InterleavedQuestion, FactSnapshot[]>();
  for (const edge of relations) {
    if (edge.kind !== 'maps_to_chapter') continue;
    const chapter = asRecord(snapshots.get(edge.to.sourceUse.id)?.value);
    if (!chapter.archived && trimmedStr(chapter.title)) {
      chapters.set(edge.from.sourceUse.id, { title: trimmedStr(chapter.title), edge });
    }
  }
  const disciplines = refusalScope.targetIds.length ? disciplineLookup(local) : undefined;
  const refusedSubjects = new Set(disciplines ? refusalScope.targetIds.map(value => disciplines.resolve(value)) : []);
  for (const id of new Set(edges.flatMap(e => [e.from, e.to]))) {
    const concept = snapshots.get(id);
    const mastery = snap.masteryByConcept?.get(id);
    const subject = extractDiscipline(concept?.value);
    if (!concept || !subject || mastery?.beliefState !== 'observed' || snap.suppressedConceptIds?.has(id)) continue;
    const disciplineIds = disciplines ? [...disciplines.refusalDisciplineIds(id, subject)] : [];
    const subjects = disciplines?.refusalSubjects(id, subject) ?? [];
    if ([...subjects].some(name => refusedSubjects.has(name))) continue;
    const scopeIds = [trimmedStr(asRecord(concept.value).title), subject, ...subjects];
    if (matchesC5Refusal({ id, conceptId: id, disciplineIds, scopeIds }, refusalScope)) continue;
    concepts.push({
      id, subject, purpose: concept.purpose, beliefState: mastery.beliefState, stabilityDays: mastery.stabilityDays ?? null,
      lastAttemptAt: recordFlowAttempts(id, snap).find(a => a.verdict !== 'unanswered')?.occurredAt ?? null,
    });
    for (const link of relations) {
      if (link.kind !== 'targets_concept' || link.to.sourceUse.id !== id) continue;
      const question = snapshots.get(link.from.sourceUse.id);
      const chapter = chapters.get(link.from.sourceUse.id) ?? chapters.get(id);
      const history = answered.get(`${id}:${link.from.sourceUse.id}`);
      if (question?.type !== assetType || !chapter || !history || matchesC5Refusal({ id: question.ref.id }, refusalScope)) continue;
      read.basis.clear();
      const item = await readQuestion(read, question, id, chapter.title).catch(() => null);
      if (!item) continue;
      questions.push(item);
      questionBasis.set(item, [
        question, concept, ...[history.submission, ...history.basisRefs].map(ref => snapshots.get(ref.id)!),
        ...witnesses.get(link)!, ...witnesses.get(chapter.edge)!, ...read.basis.values(),
      ]);
    }
  }
  const pack = buildInterleavedDiscriminationPack({ context, concepts, edges, questions });
  if (!pack) return null;
  const pair = relations.find(e => e.kind === 'confusable' && e.from.sourceUse.id === pack.items[0].conceptId &&
    e.to.sourceUse.id === pack.items[1].conceptId)!;
  const facts = [...witnesses.get(pair)!, ...pack.items.flatMap(item => questionBasis.get(item)!)];
  const basis = [...new Map(facts.map(f => [f.ref.id, f])).values()].sort((a, b) => a.ref.id.localeCompare(b.ref.id));
  const pins = basis.map(f => [f.ref.id, f.ref.rev, f.accessEpoch]);
  const id = stableId('blind-strategy', tx.learner, purpose, context.day, JSON.stringify(pack), JSON.stringify(pins));
  return { id, pack, basis };
}

export async function projectInterleavedDiscriminationCandidate(
  tx: ReadTransaction, context: InterleavedContext, refused: TodayRefusalScope | readonly string[],
  held: ReadonlySet<string>, local: FlowGraphSnapshot,
) {
  const selected = await selectInterleavedStrategy(tx, context, refused, held, local);
  if (!selected) return null;
  const { id, pack } = selected;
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
