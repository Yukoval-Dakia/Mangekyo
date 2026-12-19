import {
  attachPracticeOutcome, factId, pendingPracticeCitations, practiceSourceKey, readAvailable,
  type DbTransaction, type FactId, type FactSnapshot, type Revision,
} from '@mangekyo/kernel/host-api';
import { openMountedWorkbookItems } from '@mangekyo/module-activity/views/evidence-read';
import { sharedMaterialWitnesses, workbookAttempt } from '@mangekyo/module-activity/views/workbook-values';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { storageRead, teachingRead } from '../core/identity.ts';
import { listMemoryHolds } from '../core/memory-holds.ts';
import { permitsRecallFact } from '../knowledge/companion-recall.ts';
import { workbookQuestionReader } from '../knowledge/source-read.ts';
import { equivalentGrantRevision } from './shared.ts';

export async function recordPracticeFeedback(tx: DbTransaction, id: FactId) {
  const read = teachingRead(tx);
  const current = (target: FactId) => readAvailable(() => read.fact(target, { mode: 'following' }));
  const submission = await current(id);
  if (!submission || !await equivalentGrantRevision(tx, id, 1 as Revision, submission)) return;
  const attempt = workbookAttempt(submission.value);
  if (attempt.paper.assessmentRelease || attempt.questionAttachments) return;
  const held = await listMemoryHolds(tx);
  const pending = await pendingPracticeCitations(tx, [...held], attempt.submittedAt);
  const concepts = new Set(pending.flatMap(item => item.concepts));
  if (!concepts.size) return;
  const maySend = (f: FactSnapshot) => !held.has(f.ref.id) && !isCuriosityIsolated(f) && permitsRecallFact(f);
  const paperId = factId(attempt.paperId);
  const paper = await current(paperId);
  if (!paper || !maySend(submission) || !maySend(paper)) return;
  const open = await workbookQuestionReader(tx, submission, { maySend, track() {} });
  if (!open) return;
  const mounted = openMountedWorkbookItems(tx, storageRead(tx));
  const outcomes = new Map<string, Parameters<typeof attachPracticeOutcome>[1][number]>();
  const questions = new Map(attempt.paper.questions.map(q => [q.id, q]));
  for (const { questionId, result, answer } of attempt.feedback) {
    if ((result !== 'correct' && result !== 'incorrect') || answer === null) continue;
    const q = questions.get(questionId);
    if (!q?.conceptIds?.some(c => concepts.has(c))) continue;
    if (q.kind === 'rubric' || (q.kind === 'exact' && q.selfCheck)) continue;
    if (attempt.process?.some(item => item.itemId === questionId && item.kind === 'revision')) continue;
    const tracked = new Set<string>();
    const opened = await open(questionId, f => { tracked.add(f.ref.id); });
    if (!opened || (attempt.paperRev && opened.paper.rev !== attempt.paperRev)) continue;
    if (paper.ref.rev !== opened.paper.rev &&
        !await equivalentGrantRevision(tx, paperId, opened.paper.rev, paper)) return;
    const { process } = await mounted(submission.ref, opened.paper, questionId, opened.birth.tick);
    if (process.helpLevel !== 'independent') continue;
    // Shared materials are fixed-epoch witnesses: keep their bare ids so any change clears credit.
    const shared = new Set<string>(sharedMaterialWitnesses(q.sharedMaterials).map(witness => witness.id));
    const basis = new Set([practiceSourceKey(paperId)]);
    for (const source of tracked) basis.add(shared.has(source) ? source : practiceSourceKey(source));
    for (const concept of q.conceptIds) {
      if (!concepts.has(concept)) continue;
      const source = await current(concept);
      if (!source || !maySend(source) || !['content.asset', 'activity.workspaceEntry'].includes(source.type)) continue;
      if ((source.value as { kind?: string })?.kind !== 'concept') continue;
      for (const { event, concepts } of pending) {
        if (concepts.includes(concept) && !outcomes.has(event)) {
          outcomes.set(event, { event, basis: [...basis, practiceSourceKey(concept)], result });
        }
      }
      concepts.delete(concept);
    }
  }
  await attachPracticeOutcome(tx, [...outcomes.values()], id);
}
