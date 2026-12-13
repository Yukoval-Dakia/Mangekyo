import type { FactSnapshot } from '@mangekyo/kernel';
import {
  factId, isFactUnavailable, listLiveFactRows, snapshotFactReaders, type ExternalSourceRecipient, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { latestReadingEvidence, readConceptAttemptEvidence } from '@mangekyo/module-activity/views/concept-evidence';
import { catchUnavailable, optionalRecord, tryOr } from '@mangekyo/module-activity/views/validation';
import {
  workbookAttempt, workbookAttemptType,
} from '@mangekyo/module-activity/views/workbook-values';
import evaluation from '@mangekyo/module-learner/facts/workbook-self-evaluation';
import { detectSafetyFallback, type AutonomyGuardState } from '@mangekyo/module-learner/views/autonomy-fading';
import { projectBatchConceptMastery } from '@mangekyo/module-learner/views/knowledge-mastery';
import { epistemicCheckNeeded } from '@mangekyo/module-learner/views/metacognitive-calibration';
import { indexRecordFlowSnapshot } from '@mangekyo/module-learner/views/record-flow';
import { projectMetacognitivePatterns, type MetacognitiveObservation } from '@mangekyo/module-plan/views/metacognitive-patterns';
import { purpose } from '../core/identity.ts';
import { openWorkbookQuestionSources } from '../knowledge/source-read.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';

export type CalibrationBasis = {
  readonly fact: FactSnapshot;
  readonly mode: 'pinned' | 'following';
};

export type ClosureContext = {
  guard: AutonomyGuardState;
  maySend?: ExternalSourceRecipient;
  focusId?: string | undefined;
  submittedAtMs?: number | undefined;
};

const evidenceWindow = { purpose, limit: 32 };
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
  const read = snapshotFactReaders(tx)(purpose, maySend);
  const open = (id: string) => catchUnavailable(() => read.fact(factId(id), { mode: 'following' }), isFactUnavailable);
  const focusId = input.focusId;
  const focus = focusId && await open(focusId);
  if (focusId && !focus) return;
  const witnesses = new Map<string, CalibrationBasis>();
  const recordWitness = (fact: FactSnapshot, mode: 'pinned' | 'following') => {
    witnesses.set(`${fact.ref.id}:${fact.ref.rev}:${mode}`, { fact, mode });
  };
  const verified = new Set<string>();
  const verifyAttempt = async (fact: FactSnapshot) => {
    if (verified.has(fact.ref.id)) return true;
    const opened = await openWorkbookQuestionSources(tx, fact, {
      purpose, maySend, track: (basis, mode = 'following') => recordWitness(basis, mode),
    });
    if (!opened) return false;
    verified.add(fact.ref.id);
    return true;
  };
  const topics = new Set<FactSnapshot['ref']['id']>();
  if (focus) {
    recordWitness(focus, 'following');
    if (focus.type === 'content.asset' && optionalRecord(focus.value)?.kind === 'concept') topics.add(focus.ref.id);
    if (focus.type === workbookAttemptType) {
      const attempt = workbookAttempt(focus.value);
      const item = attempt.paper.questions.length === 1 && attempt.paper.questions[0];
      if (item && await verifyAttempt(focus)) {
        for (const id of item.conceptIds ?? []) topics.add(factId(id));
      }
    }
  }

  let targetConceptState: 'fragile' | 'untested' | undefined;
  let independentTransferSolved = false;
  const observations: MetacognitiveObservation[] = [];
  const asOfAt = new Date(input.submittedAtMs ?? Date.now()).toISOString();
  if (topics.size) {
    const { attempts, incompleteConceptIds, windowTruncated } = await readConceptAttemptEvidence(
      tx, read, [], isFactUnavailable, evidenceWindow,
    );
    const rows = attempts.filter(row => topics.has(row.conceptId) && row.evidenceKind !== 'correction' && row.occurredAt <= asOfAt)
      .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
    const latest = latestReadingEvidence(rows, topics, asOfAt);
    // A recent independent success supersedes stale concerns. Never use an unavailable source even to suppress a check.
    for (const row of latest.values()) {
      if (row.outcome !== 'correct' || Date.parse(asOfAt) - Date.parse(row.occurredAt) > 30 * 60_000) continue;
      const attempt = await open(row.submission.id);
      if (attempt && await verifyAttempt(attempt)) {
        independentTransferSolved = true;
        break;
      }
    }
    if (independentTransferSolved) return { independentTransferSolved, basis: [] };
    const mastery = projectBatchConceptMastery({
      asOf: asOfAt, conceptIds: [...topics], attempts, incompleteConceptIds,
    });
    for (const [id, state] of mastery) {
      if (held.has(id)) continue;
      if (state.status === 'fragile') {
        for (const ref of state.basisRefs) {
          const fact = await catchUnavailable(() => read.fact(ref.id, { mode: 'pinned', rev: ref.rev }), isFactUnavailable);
          if (!fact || (fact.type === workbookAttemptType && !await verifyAttempt(fact))) return;
          recordWitness(fact, 'pinned');
        }
        targetConceptState = 'fragile';
        break;
      }
      if (!windowTruncated && state.reason === 'no-independent-evidence') targetConceptState = 'untested';
    }
    const ratings = await listLiveFactRows(tx, {
      types: [evaluation.type], order: 'changed_desc', ...evidenceWindow,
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
        if (basis.type === workbookAttemptType && !await verifyAttempt(basis)) return;
        recordWitness(basis, 'following');
      }
      for (const ref of [...source.basisRefs, ...next.basisRefs]) {
        const basis = await catchUnavailable(() => read.fact(ref.id, { mode: 'pinned', rev: ref.rev }), isFactUnavailable);
        if (!basis || basis.ref.rev !== ref.rev) return;
        recordWitness(basis, 'pinned');
      }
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
    guard: input.guard, topicIds: [...topics], masteryIllusionAlerts, independentTransferSolved,
    metacognitiveEvents: observations.map(o => ({ claimedMastered: true, nextIndependentCorrect: o.verdict === 'correct' })),
  });
  if (!needed && !targetConceptState) return;
  return { needed, targetConceptState, basis: [...witnesses.values()] };
}
