import {
  factId, isFactUnavailable, readable, snapshotFactReaders, type ExternalSourceCheck, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { readConceptAttemptEvidence, type ConceptEvidenceRow } from '@mangekyo/module-activity/views/concept-evidence';
import { readMasteryRebuttals } from '@mangekyo/module-activity/views/mastery-rebuttals';
import { isUlid, optionalRecord } from '@mangekyo/module-activity/views/validation';
import { workbookPaper, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { extractedUnderstanding } from '@mangekyo/module-companion/views/understanding';
import { memoryAssertionType } from '@mangekyo/module-companion/views/memory-assertion';
import { readAuthorizedKnowledgeGraph } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { detectSafetyFallback, type AutonomyGuardState } from '@mangekyo/module-learner/views/autonomy-fading';
import { projectRecoveryFootnotes, projectRecoveryRhythms } from '@mangekyo/module-learner/views/recovery-rhythm';
import type { PlanCandidate } from '@mangekyo/module-plan/views/today';
import { localHourAt } from '../core/dialogue-pacing.ts';
import { trySync } from '../core/read-support.ts';
import { readQuietHours } from './curiosity.ts';
import { graphEvidenceReader } from './graph-mastery-read.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { createKnowledgeGraphAccess } from './source-read.ts';

const purpose = 'storage';
type EvidenceReader = ReturnType<typeof graphEvidenceReader>;

export async function readRecoveryGuard(
  tx: ReadTransaction, asOf: string, timeZone: string, calmShield: boolean, carePaused: boolean,
): Promise<AutonomyGuardState> {
  const ms = Date.parse(asOf);
  const localHour = localHourAt(ms, timeZone);
  const quiet = await readQuietHours(tx, ms, timeZone);
  return {
    localHour, hoursToExam: calmShield ? 0 : quiet.hoursToNearestExam,
    carePaused: carePaused || quiet.carePaused,
  };
}

async function recoveryExclusions(tx: ReadTransaction, read: EvidenceReader) {
  const held = await listMemoryHolds(tx);
  const excluded = new Set(held);
  for (const id of held) {
    if (!isUlid(id)) continue;
    const fact = await readable(() => read.fact(factId(id), { mode: 'following' }));
    if (fact?.type === 'learner.misconception' || fact?.type === 'companion.mistakeCrystal') {
      const concept = optionalRecord(fact.value)?.conceptId;
      if (typeof concept === 'string') excluded.add(concept);
    }
    if (fact?.type !== memoryAssertionType) continue;
    const assertion = trySync(() => extractedUnderstanding(fact.value));
    if (assertion?.kind === 'misconception' && assertion.scope.kind === 'object') excluded.add(assertion.scope.object);
  }
  return excluded;
}

export async function readRecoveryRhythms(
  tx: ReadTransaction, read: EvidenceReader, asOf: string, guard: AutonomyGuardState,
  evidence: readonly ConceptEvidenceRow[], concepts: ReadonlySet<string>, windowTruncated = false,
) {
  const held = detectSafetyFallback(guard) || !concepts.size ? undefined : await recoveryExclusions(tx, read);
  const observations = held ? evidence.flatMap(row => {
    if (!concepts.has(row.conceptId) || row.evidenceKind === 'correction' || row.helpLevel !== 'independent' ||
        held.has(row.conceptId) || held.has(row.submission.id) || held.has(row.questionId) ||
        row.basisRefs.some(ref => held.has(ref.id))) return [];
    const paper = row.basisRefs.find(ref => ref.type === workbookPaperType);
    const href = paper && row.itemId
      ? `/papers/${paper.id}?${new URLSearchParams({ attempt: row.submission.id, item: row.itemId })}`
      : undefined;
    return [{ ...row, exposure: { kind: row.exposure }, href }];
  }) : [];
  const rebuttals = await readMasteryRebuttals(tx, read, { purpose, asOf }, new Set(observations.map(row => row.conceptId)));
  return projectRecoveryRhythms(observations, rebuttals, asOf, guard, { windowTruncated });
}

export type RecoveryRhythms = Awaited<ReturnType<typeof readRecoveryRhythms>>;

export async function readTodayRecoveryRhythm(
  tx: ReadTransaction, check: ExternalSourceCheck, scheduled: readonly PlanCandidate[],
  clock: { asOf: string; timeZone: string; calmShield: boolean; carePaused: boolean },
) {
  const reviews = scheduled.filter(candidate =>
    candidate.kind === 'review' && candidate.open?.kind === 'activity' && candidate.state !== 'completed' && !candidate.refused);
  if (!reviews.length) return;
  const { asOf, timeZone, calmShield, carePaused } = clock;
  const guard = await readRecoveryGuard(tx, asOf, timeZone, calmShield, carePaused);
  if (detectSafetyFallback(guard)) return;
  const read = graphEvidenceReader(tx, snapshotFactReaders(tx), purpose, check);
  const graph = await readAuthorizedKnowledgeGraph(tx, createKnowledgeGraphAccess(tx, read, purpose, check, read.preloadFollowing));
  const graphConcepts = new Set<string>(graph.nodes.map(node => node.id));
  const targets = [];
  for (const { id, open } of reviews) {
    if (!open || !isUlid(open.id)) continue;
    if (graphConcepts.has(open.id)) {
      targets.push({ id, conceptIds: [open.id] });
      continue;
    }
    const fact = await readable(() => read.fact(factId(open.id), { mode: 'following' }));
    if (fact?.type !== workbookPaperType || fact.ref.rev !== open.rev) continue;
    const paper = trySync(() => workbookPaper(fact.value));
    const conceptIds = [...new Set(paper?.questions.flatMap(q => q.conceptIds ?? []))].filter(cid => graphConcepts.has(cid));
    if (conceptIds.length) targets.push({ id, conceptIds });
  }
  if (!targets.length) return;
  const concepts = new Set(targets.flatMap(target => target.conceptIds));
  const { attempts, incompleteConceptIds, windowTruncated } = await readConceptAttemptEvidence(
    tx, read, graph.questionConceptLinks, isFactUnavailable,
    { purpose, concepts: new Set([...concepts].map(factId)) },
  );
  for (const id of incompleteConceptIds) concepts.delete(id);
  const rhythms = await readRecoveryRhythms(tx, read, asOf, guard, attempts, concepts, windowTruncated);
  const footnotes = projectRecoveryFootnotes(targets, rhythms, asOf);
  return Object.keys(footnotes).length ? footnotes : undefined;
}
