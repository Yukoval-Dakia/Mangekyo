import type { FactSnapshot } from '@mangekyo/kernel';
import {
  factId, isFactUnavailable, listActiveFactsByTypes, listLiveFactRows, snapshotFactReaders,
  type ExternalSourceRecipient, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { latestReadingEvidence, readConceptAttemptEvidence } from '@mangekyo/module-activity/views/concept-evidence';
import { classifyEvidenceNovelty } from '@mangekyo/module-activity/views/evidence';
import { readActivitySubmissionBirth } from '@mangekyo/module-activity/views/evidence-read';
import { posttestSubmissionType } from '@mangekyo/module-activity/views/retention-posttest';
import { catchUnavailable, optionalRecord, tryOr } from '@mangekyo/module-activity/views/validation';
import {
  workbookAttempt, workbookAttemptType,
} from '@mangekyo/module-activity/views/workbook-values';
import evaluation from '@mangekyo/module-learner/facts/workbook-self-evaluation';
import { detectSafetyFallback, type AutonomyGuardState } from '@mangekyo/module-learner/views/autonomy-fading';
import { projectBatchConceptMastery } from '@mangekyo/module-learner/views/knowledge-mastery';
import {
  describePracticeContrasts, independentObservation, selectPracticeContrasts,
} from '@mangekyo/module-learner/views/diagnosis-slice';
import { epistemicCheckNeeded } from '@mangekyo/module-learner/views/metacognitive-calibration';
import { indexRecordFlowSnapshot } from '@mangekyo/module-learner/views/record-flow';
import { projectMetacognitivePatterns, type MetacognitiveObservation } from '@mangekyo/module-plan/views/metacognitive-patterns';
import { purpose } from '../core/identity.ts';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import type { QuestionConceptLink } from '@mangekyo/module-content/views/knowledge-graph-overview';
import {
  openKnowledgeEdge, openWorkbookQuestionSources, resolveSource, type SourceTrack,
} from '../knowledge/source-read.ts';
import { studioWorkbookEvidence } from '../knowledge/posttest-reads.ts';
import { isResearchUnavailable } from '../research/research-shared.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { workspaceAssessmentBasis, type WorkspaceAssessmentBasis } from '../knowledge/workspace-read.ts';

export type CalibrationBasis = {
  readonly fact: FactSnapshot;
  readonly mode: 'pinned' | 'following';
};

export type ClosureContext = {
  guard: AutonomyGuardState;
  maySend?: ExternalSourceRecipient;
  focusId?: string | undefined;
  submittedAtMs?: number | undefined;
  trackAssessment?: (basis: WorkspaceAssessmentBasis) => void;
};

const claimLimit = 32;
const privatePresets = new Set(['save_only', 'turn_only', 'ephemeral_24h']);

function readClaim(fact: FactSnapshot) {
  const rating = tryOr(() => evaluation.schema.parse(fact.value));
  return rating?.verdict === 'mastered' ? rating : undefined;
}

export async function collectCalibration(tx: ReadTransaction, input: ClosureContext) {
  if (!input.focusId || detectSafetyFallback(input.guard)) return;
  const held = await listMemoryHolds(tx);
  const maySend: ExternalSourceRecipient = Object.assign((fact: FactSnapshot) => {
    const data = optionalRecord(fact.value);
    return !held.has(fact.ref.id) && !data?.turnOnly && !privatePresets.has(String(data?.purposePreset)) &&
      (input.maySend?.(fact) ?? true);
  }, input.maySend?.recipientId ? { recipientId: input.maySend.recipientId } : {});
  const readers = snapshotFactReaders(tx);
  const controlled = studioWorkbookEvidence(purpose, maySend, undefined, held);
  const read = readers(purpose, maySend);
  const open = (id: string) => catchUnavailable(() => read.fact(factId(id), { mode: 'following' }), isFactUnavailable);
  const focus = await open(input.focusId);
  if (!focus) return;
  const witnesses = new Map<string, CalibrationBasis>();
  const recordWitness = (fact: FactSnapshot, mode: 'pinned' | 'following') => {
    witnesses.set(`${fact.ref.id}:${fact.ref.rev}:${mode}`, { fact, mode });
  };
  const verified = new Set<string>();
  const verifyAttempt = async (fact: FactSnapshot) => {
    if (verified.has(fact.ref.id)) return true;
    if (fact.type === posttestSubmissionType) {
      const birth = await readActivitySubmissionBirth(tx, fact.ref, posttestSubmissionType);
      const attempt = workbookAttempt(fact.value);
      if (!birth?.unchanged || birth.submittedAt !== attempt.submittedAt) return false;
      const tracked = readers(purpose, maySend, { onRead: (f, mode = 'following') => recordWitness(f, mode) });
      if (!await catchUnavailable(
        () => controlled.openControlledSubmission(tx, tracked, attempt, birth.tick), isResearchUnavailable,
      )) return false;
      verified.add(fact.ref.id);
      return true;
    }
    const opened = await openWorkbookQuestionSources(tx, fact, {
      purpose, maySend, held, track: (basis, mode = 'following') => recordWitness(basis, mode),
    });
    if (!opened) return false;
    verified.add(fact.ref.id);
    return true;
  };
  const topics = new Set<FactSnapshot['ref']['id']>();
  let question: { id: string; rev: number } | undefined;
  recordWitness(focus, 'following');
  if (focus.type === 'content.asset' && optionalRecord(focus.value)?.kind === 'concept') topics.add(focus.ref.id);
  if (focus.type === workbookAttemptType) {
    const attempt = workbookAttempt(focus.value);
    const item = attempt.paper.questions.length === 1 && attempt.paper.questions[0];
    if (item && await verifyAttempt(focus)) {
      question = item.sourceQuestionRef;
      for (const id of item.conceptIds ?? []) topics.add(factId(id));
    }
  }

  let targetConceptState: 'fragile' | 'untested' | undefined;
  let recentOutcome: 'correct' | 'partial' | 'incorrect' | undefined;
  let practice: (ReturnType<typeof describePracticeContrasts> & {
    anchor: { id: string; rev: number }; limited: boolean;
  }) | undefined;
  const observations: MetacognitiveObservation[] = [];
  const asOfAt = new Date(input.submittedAtMs ?? Date.now()).toISOString();
  if (topics.size || question) {
    const sourceAccess = { recipient: 'workspace', purpose, maySend, held, exactReadModes: true, trackAssetBasis: true } as const;
    const links: QuestionConceptLink[] = [];
    const proofs = new Map<string, Parameters<SourceTrack>[]>();
    const recordOpened = (opened: Parameters<SourceTrack>[]) => {
      for (const [fact, mode = 'following'] of opened) recordWitness(fact, mode);
    };
    const candidates = (end: string, ids: string[]) => listLiveFactRows(tx, {
      types: [knowledgeEdgeType], purpose, order: 'id', limit: 1025, jsonClauses: [
        { field: 'kind', op: 'eq', value: 'targets_concept' },
        { field: [end, 'sourceUse', 'id'], op: 'in', values: ids },
      ],
    }, true);
    const addLink = async (id: FactSnapshot['ref']['id']) => {
      if (proofs.has(id)) return;
      const edge = await openKnowledgeEdge(tx, id, sourceAccess);
      if (edge?.value.kind !== 'targets_concept' || edge.from.kind !== 'question' || edge.to.kind !== 'concept') return;
      if (edge.from.id === question?.id && edge.from.rev !== question.rev) return;
      const [source, current] = await Promise.all([open(edge.from.id), open(edge.to.id)]);
      const value = optionalRecord(current?.value);
      if (source?.ref.rev !== edge.from.rev || current?.ref.rev !== edge.to.rev ||
          value?.merged_into || value?.mergedInto) return;
      topics.add(edge.to.id);
      links.push({ conceptId: edge.to.id, questionId: edge.from.id, questionRev: edge.from.rev,
        edgeRef: { id, rev: edge.value.rev, type: knowledgeEdgeType } });
      proofs.set(id, edge.opened);
      // 当前题的边决定校准范围，即使没有独立作答也要能复核。其他题仅在采用其证据时登记。
      if (edge.from.id === question?.id) recordOpened(edge.opened);
    };
    if (question) {
      const current = await candidates('from', [question.id]);
      if (current.length > 1024) return;
      for (const { id } of current) await addLink(id);
      if (current.some(({ id }) => !proofs.has(id))) return;
    }
    for (const topic of topics) {
      const opened: Parameters<SourceTrack>[] = [];
      const resolved = await resolveSource(tx, topic, { ...sourceAccess, track: (...w) => opened.push(w) });
      if (resolved?.kind !== 'concept') return;
      const root = opened.find(([fact]) => fact.ref.id === topic && fact.ref.rev === resolved.rev)?.[0];
      const value = optionalRecord(root?.value);
      if (value?.kind !== 'concept' || value.merged_into || value.mergedInto) return;
      recordOpened(opened);
    }
    if (!topics.size) return;
    const related = await candidates('to', [...topics]);
    if (related.length > 1024) return;
    for (const { id } of related) await addLink(id);
    const evidence = await readConceptAttemptEvidence(tx, read, links, isFactUnavailable, {
      purpose, concepts: topics, held, maxRelevantSubmissions: 32, omitNovelty: !question || topics.size < 2,
    });
    if (evidence.windowTruncated) return;
    const incompleteConceptIds = new Set(evidence.incompleteConceptIds);
    const attempts = [];
    for (const row of evidence.attempts) {
      if (!topics.has(row.conceptId) || !(Date.parse(row.occurredAt) <= Date.parse(asOfAt))) continue;
      if (row.assessment) {
        const grade = input.trackAssessment && await workspaceAssessmentBasis(
          tx, { kind: 'slot', mode: 'following', ...row.assessment }, maySend, purpose, held,
        );
        if (!grade) {
          incompleteConceptIds.add(row.conceptId);
          continue;
        }
        input.trackAssessment?.(grade);
      }
      attempts.push(row);
    }
    const rows = attempts.filter(row => row.evidenceKind !== 'correction')
      .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
    const latest = latestReadingEvidence(rows, topics, asOfAt);
    for (const row of latest.values()) {
      if (rows.some(other => other.conceptId === row.conceptId && independentObservation(other) &&
          Date.parse(other.occurredAt) === Date.parse(row.occurredAt) && other.outcome !== row.outcome))
        incompleteConceptIds.add(row.conceptId);
    }
    const verifyRefs = async (refs: (typeof rows)[number]['basisRefs']) => {
      for (const ref of refs) {
        const fact = await catchUnavailable(() => read.fact(ref.id, { mode: 'pinned', rev: ref.rev }), isFactUnavailable);
        if (!fact || fact.type !== ref.type) return false;
        const isAttempt = fact.type === workbookAttemptType || fact.type === posttestSubmissionType;
        if (isAttempt && !await verifyAttempt(fact)) return false;
        recordOpened(proofs.get(ref.id) ?? []);
        recordWitness(fact, 'pinned');
      }
      return true;
    };
    if (topics.size === 1 && attempts.length > 1) {
      const { selected, truncated } = selectPracticeContrasts(attempts, asOfAt, focus.ref.id);
      const confirmed = [];
      for (const row of selected) {
        if (incompleteConceptIds.has(row.conceptId)) continue;
        const source = await open(row.submission.id);
        if (!source || source.ref.rev !== row.submission.rev || source.type !== row.submission.type) continue;
        if (source.type === workbookAttemptType) {
          const item = workbookAttempt(source.value).paper.questions.find(q => q.id === row.itemId);
          if (!item || (item.kind === 'exact' && item.selfCheck) || !await verifyAttempt(source)) continue;
        }
        if (source.type === posttestSubmissionType && !await verifyAttempt(source)) continue;
        if (!await verifyRefs(row.basisRefs)) continue;
        recordWitness(source, 'following');
        confirmed.push(row);
      }
      if (confirmed.length > 1) practice = {
        ...describePracticeContrasts(confirmed), anchor: { id: focus.ref.id, rev: focus.ref.rev },
        limited: truncated || confirmed.length !== selected.length,
      };
    }
    const recent = [...latest.values()];
    // Current evidence must agree across the actual target and all its concepts.
    // Ordering simultaneous contradictory answers by id must not decide a lesson.
    const outcome = recent[0]?.outcome;
    const currentTarget = focus.type !== workbookAttemptType || recent.every(row =>
      row.submission.id === focus.ref.id && row.submission.rev === focus.ref.rev);
    if (currentTarget && outcome && outcome !== 'unknown' && recent.length === topics.size && recent.every(row =>
      !incompleteConceptIds.has(row.conceptId) && row.outcome === outcome &&
      Date.parse(asOfAt) - Date.parse(row.occurredAt) <= 30 * 60_000)) {
      for (const row of recent) {
        const attempt = await open(row.submission.id);
        const concept = await open(row.conceptId);
        if (!concept || !attempt || attempt.ref.rev !== row.submission.rev ||
            !await verifyAttempt(attempt) || !await verifyRefs(row.basisRefs)) return;
        recordWitness(concept, 'following');
        recordWitness(attempt, 'following');
      }
      if (focus.type === workbookAttemptType) recentOutcome = outcome;
      if (outcome === 'correct') {
        const transfer = async () => {
          if (!question || topics.size < 2 || recent.some(row => row.uncertainNovelty ||
              row.questionId !== question?.id || row.questionRev !== question.rev ||
              !links.some(l => l.questionId === question?.id && l.conceptId === row.conceptId))) return false;
          const events = [];
          for (const group of Map.groupBy(rows, r => JSON.stringify([r.submission.id, r.itemId])).values()) {
            const row = group[0]!;
            if (!row.itemId || row.uncertainNovelty || !row.promptKey || !independentObservation(row) ||
                !group.every(r => links.some(l => l.questionId === r.questionId &&
                  l.questionRev === r.questionRev && l.conceptId === r.conceptId))) return false;
            if (!await verifyRefs([row.submission, ...group.flatMap(r => r.basisRefs)])) return false;
            events.push({
              submission: row.submission, itemId: row.itemId, occurredAt: row.occurredAt, promptKey: row.promptKey,
              paperId: row.questionId, sourceQuestionId: row.questionId, concepts: group.map(r => r.conceptId),
              helpLevel: row.helpLevel, result: row.outcome,
            });
          }
          return classifyEvidenceNovelty(events).some(event =>
            event.submission.id === focus.ref.id && event.novelty === 'transfer');
        };
        return {
          recentIndependentSuccess: true, recentOutcome, practice, independentTransferSolved: await transfer(),
          basis: [...witnesses.values()],
        };
      }
    }
    const mastery = projectBatchConceptMastery({
      asOf: asOfAt, conceptIds: [...topics], attempts, incompleteConceptIds,
    });
    for (const [id, state] of mastery) {
      if (held.has(id)) continue;
      if (state.status === 'fragile') {
        if (!await verifyRefs(state.basisRefs)) return;
        targetConceptState = 'fragile';
        break;
      }
      if (state.reason === 'no-independent-evidence') {
        if (related.some(({ id }) => !proofs.has(id))) return;
        const observed = rows.filter(row => row.conceptId === id);
        const seen = new Set(observed.map(row => row.submission.id));
        const workbookTargets = { concepts: [id], questions: links.filter(l => l.conceptId === id).map(l => l.questionId) };
        for (const use of [purpose, 'storage']) {
          // Check candidate addresses only. An unreadable history cannot establish an empty history.
          const { rows } = await listActiveFactsByTypes(tx, {
            types: [posttestSubmissionType, workbookAttemptType], purpose: use, limit: 33, workbookTargets,
          });
          if (rows.some(row => !seen.has(row.id))) return;
        }
        for (const row of observed) {
          if (!await verifyRefs([row.submission, ...row.basisRefs])) return;
          for (const ref of row.helpRefs ?? []) {
            const help = await open(ref.id);
            if (!help || help.ref.rev !== ref.rev) return;
            recordWitness(help, 'following');
          }
        }
        targetConceptState = 'untested';
      }
    }
    const ratings = await listLiveFactRows(tx, {
      types: [evaluation.type], order: 'changed_desc', purpose, limit: claimLimit,
    });
    const used = new Set<string>();
    for (const { id } of ratings) {
      const fact = await open(id);
      if (!fact) continue;
      const claim = readClaim(fact);
      if (!claim) continue;
      const source = rows.find(row => row.submission.id === claim.attemptRef.id && row.submission.rev === claim.attemptRef.rev &&
        (!claim.itemId || row.itemId === claim.itemId) && (!claim.paperId || row.basisRefs[0]?.id === claim.paperId));
      if (!source || claim.recordedAt < source.occurredAt) continue;
      if (!claim.itemId) {
        const original = await open(source.submission.id);
        if (!original || workbookAttempt(original.value).paper.questions.length !== 1) continue;
      }
      const next = rows.find(row => row.conceptId === source.conceptId && row.exposure === 'independent' &&
        row.occurredAt > claim.recordedAt && row.questionId !== source.questionId && row.outcome !== 'unknown');
      if (!next || !next.itemId || used.has(next.submission.id)) continue;
      used.add(next.submission.id);
      recordWitness(fact, 'following');
      for (const ref of [source.submission, next.submission]) {
        const basis = await open(ref.id);
        if (!basis || basis.ref.rev !== ref.rev) return;
        if (!await verifyAttempt(basis)) return;
        recordWitness(basis, 'following');
      }
      if (!await verifyRefs([...source.basisRefs, ...next.basisRefs])) return;
      observations.push({
        id, itemId: next.itemId, attemptId: next.submission.id, conceptId: next.conceptId,
        occurredAt: next.occurredAt, verdict: next.outcome, confidence: 'high', helpLevel: 'independent',
      });
    }
  }
  const { masteryIllusionAlerts } = projectMetacognitivePatterns({
    snap: indexRecordFlowSnapshot([], []), observations, asOfAt,
  });
  const needed = epistemicCheckNeeded({
    guard: input.guard, topicIds: [...topics], masteryIllusionAlerts, independentTransferSolved: false,
    metacognitiveEvents: observations.map(o => ({ claimedMastered: true, nextIndependentCorrect: o.verdict === 'correct' })),
  });
  if (!needed && !targetConceptState && !recentOutcome && !practice) return;
  return { needed, targetConceptState, recentOutcome, practice, basis: [...witnesses.values()] };
}
