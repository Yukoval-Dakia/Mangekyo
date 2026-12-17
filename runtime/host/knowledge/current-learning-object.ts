import { createAuthorizedFactReader, factId, readable, type ExternalSourceCheck, type FactSnapshot, type ReadTransaction, type Revision } from '@mangekyo/kernel';
import { studyTurn, type StudyCurrentObjectSelection } from '@mangekyo/module-activity/views/turn-values';
import { allowsPurpose } from '@mangekyo/module-activity/views/validation';
import { studyObjectBasisDigest, type StudyObjectWitness } from '@mangekyo/module-activity/views/current-object';
import { organizerNoteType } from '@mangekyo/module-activity/views/organizer-note';
import { sourceReference } from '@mangekyo/module-activity/views/source-values';
import type { StudioDiagnosisAccess } from '@mangekyo/module-activity/views/diagnosis-contracts';
import { workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { workbookAnswerText } from '@mangekyo/module-activity/views/workspace';
import { textSlice } from '@mangekyo/module-activity/views/workspace';
import { workspaceEntry, workspaceEntryType } from '@mangekyo/module-activity/views/workspace-entry-values';
import { originalHypothesisObject } from '@mangekyo/module-companion/views/belief';
import { claimRef } from '@mangekyo/module-companion/views/claim';
import type { ExtractedUnderstanding } from '@mangekyo/module-companion/views/understanding';
import { textbookPageType } from '@mangekyo/module-content/views/textbook-page';
import { hasAttemptAnswerContent, sortStudyObjectBasis } from '@mangekyo/module-content/views/workspace-slice';
import { openWorkbookDiagnosisSource } from './workbook-diagnosis-source.ts';
import { verifyExternalSourceFact } from '../core/external-source-host.ts';
import { purpose, purposeReader, teachingRead } from '../core/identity.ts';
import { resolveSource, type WorkspaceSourceRecipient } from './source-read.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { readWorkspaceReference } from './workspace-read.ts';

export async function openHypothesisObject(
  tx: ReadTransaction, data: ExtractedUnderstanding, maySend: WorkspaceSourceRecipient, checkSelf?: ExternalSourceCheck,
) {
  if (data.scope.kind !== 'object') return [];
  const reader = purposeReader(tx, maySend);
  return readable(async () => {
    let basis = data.belief?.objectBasis;
    if (!basis) {
      const original = await originalHypothesisObject(teachingRead(tx), data);
      const opened = original ? await readCurrentLearningObject(tx, original, maySend, checkSelf && true) : undefined;
      if (!opened || opened.basisDigest !== original!.basisDigest) return;
      basis = opened.basis;
    }
    for (const w of basis) {
      const fact = await reader.reopen({ ...claimRef({ id: w.id, rev: w.rev, accessEpoch: w.epoch }), mode: w.mode, type: w.type });
      await verifyExternalSourceFact(tx, fact, checkSelf ? 'storage' : 'teaching', checkSelf, false, checkSelf ? 'learner' : maySend);
    }
    return basis;
  });
}

export function currentObjectAlias(kind: StudyCurrentObjectSelection['kind']) {
  return kind === 'attempt' ? 'current_attempt' : 'current_page';
}

// Reopen in the submission transaction. The client cannot supply the accepted purposes.
export async function verifyTurnUses(tx: ReadTransaction, source: FactSnapshot) {
  const turn = studyTurn(source.value);
  const selection = turn.currentObject;
  if (selection?.kind !== 'attempt' || !selection.itemId || turn.turnOnly || !turn.answer) return [];
  const held = await listMemoryHolds(tx);
  if (held.has(turn.sessionId)) return [];
  const uses: string[] = [];
  for (const use of ['teaching', 'background-research'] as const) {
    if (!allowsPurpose(source.purpose, use)) continue;
    const current = await readCurrentLearningObject(tx, selection, f => !held.has(f.ref.id), undefined, use);
    if (current?.basisDigest === selection.basisDigest) uses.push(use);
  }
  return uses;
}

export function readCurrentLearningObject(
  tx: ReadTransaction, selection: StudyCurrentObjectSelection, maySend: StudioDiagnosisAccess['maySend'], ownerExternalRead?: true,
  use: 'teaching' | 'background-research' = purpose,
) {
  return readable(async () => {
    const { kind, id, rev } = selection;
    if (use !== purpose && selection.kind !== 'attempt') return;
    const reader = createAuthorizedFactReader(tx, use, maySend);
    const fact = await reader.fact(factId(id), { mode: 'pinned', rev: rev as Revision });
    const sourceRef = sourceReference(fact, { kind: 'whole' }), witnesses = new Map<string, StudyObjectWitness>();
    const track = (source: FactSnapshot, mode: 'following' | 'pinned' = 'following') => {
      const key = `${source.ref.id}:${source.ref.rev}`;
      if (!(mode === 'pinned' && witnesses.has(key))) {
        witnesses.set(key, { id: source.ref.id, rev: source.ref.rev, type: source.type, epoch: source.accessEpoch, mode });
      }
    };
    const access = { purpose: use, maySend, track, ...(ownerExternalRead && { ownerExternalRead }) };
    let title: string, original: string, hasAnswer = false, answerSlot: string | undefined;
    if (kind === 'attempt') {
      if (fact.type !== workbookAttemptType) return;
      const opened = await openWorkbookDiagnosisSource(tx, sourceRef, access);
      if (!opened?.basis) return;
      const { attempt } = opened.basis;
      if (selection.itemId && !attempt.paper.questions.some(q => q.id === selection.itemId)) return;
      title = opened.source.title;
      original = workbookAnswerText(attempt, true);
      if (attempt.paper.questions.length === 1) answerSlot = attempt.paper.questions[0]?.id;
      hasAnswer = hasAttemptAnswerContent(attempt.answers);
    } else if (fact.type === organizerNoteType) {
      if ((await listMemoryHolds(tx)).has(id)) return;
      if ((await reader.fact(fact.ref.id, { mode: 'following' })).ref.rev !== rev) return;
      // Share open_learning's pinned read without requesting its related activity or write capabilities.
      const note = await readWorkspaceReference(tx, sourceRef, track, maySend);
      if (typeof note?.content !== 'string' || typeof note.title !== 'string') return;
      title = note.title;
      original = note.content;
    } else {
      if (fact.type !== textbookPageType && (fact.type !== workspaceEntryType || workspaceEntry(fact.value).kind !== 'page')) return;
      const page = await resolveSource(tx, sourceRef, { recipient: 'workspace', ...access });
      if (!page || typeof page.content !== 'string') return;
      title = page.title;
      original = page.content;
    }
    const root = witnesses.get(`${id}:${rev}`);
    if (!root) return;
    const basis = sortStudyObjectBasis(witnesses.values()), basisDigest = await studyObjectBasisDigest(basis), { content, nextOffset } = textSlice(original, 0, 3000);
    return { root, basis, basisDigest, answerSlot, openedAnswer: hasAnswer && nextOffset === null, view: { alias: currentObjectAlias(kind), sourceRef, title, content, truncated: nextOffset !== null } };
  });
}

export type OpenedCurrentLearningObject = NonNullable<Awaited<ReturnType<typeof readCurrentLearningObject>>>;
