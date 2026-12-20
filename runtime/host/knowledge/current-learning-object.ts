import { createAuthorizedFactReader, factId, readable, type ExternalSourceCheck, type FactSnapshot, type ReadTransaction, type Revision } from '@mangekyo/kernel';
import { studyTurn, type StudyCurrentObjectSelection } from '@mangekyo/module-activity/views/turn-values';
import { allowsPurpose } from '@mangekyo/module-activity/views/validation';
import { studyObjectBasisDigest, type StudyObjectWitness } from '@mangekyo/module-activity/views/current-object';
import { materialType } from '@mangekyo/module-activity/views/library-values';
import { organizerNoteType } from '@mangekyo/module-activity/views/organizer-note';
import { intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import { sourceReference } from '@mangekyo/module-activity/views/source-values';
import type { StudioDiagnosisAccess } from '@mangekyo/module-activity/views/diagnosis-contracts';
import { workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { workbookAnswerText } from '@mangekyo/module-activity/views/workspace';
import { textSlice } from '@mangekyo/module-activity/views/workspace';
import type { HandoutReading } from '@mangekyo/module-activity/views/classroom-handout';
import { expandEvidence, previewEvidence, type EvidenceLocator, type EvidenceWindow } from '@mangekyo/executor-agent-platform';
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
  tx: ReadTransaction, data: ExtractedUnderstanding, maySend: WorkspaceSourceRecipient,
  checkSelf?: ExternalSourceCheck, held?: ReadonlySet<string>,
) {
  if (data.scope.kind !== 'object') return [];
  const reader = purposeReader(tx, maySend);
  return readable(async () => {
    let basis = data.belief?.objectBasis;
    if (!basis) {
      const original = await originalHypothesisObject(teachingRead(tx), data);
      const opened = original
        ? await readCurrentLearningObject(tx, original, maySend, checkSelf && true, undefined, undefined, held)
        : undefined;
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
  if (kind === 'attempt') return 'current_attempt';
  if (kind === 'material') return 'current_material';
  return 'current_page';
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
    const current = await readCurrentLearningObject(
      tx, selection, f => !held.has(f.ref.id), undefined, use, undefined, held,
    );
    if (current?.basisDigest === selection.basisDigest) uses.push(use);
  }
  return uses;
}

export function readCurrentLearningObject(
  tx: ReadTransaction, selection: StudyCurrentObjectSelection, maySend: StudioDiagnosisAccess['maySend'], ownerExternalRead?: true,
  use: 'teaching' | 'background-research' = purpose,
  lesson?: 'preview' | { window: EvidenceWindow; locator: EvidenceLocator } | { receipt: HandoutReading },
  held?: ReadonlySet<string>,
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
    const access = {
      purpose: use, maySend, track,
      ...(ownerExternalRead && { ownerExternalRead }),
      ...(held ? { held } : {}),
    };
    let conceptIds: readonly string[] = [];
    let title: string, original: string, hasAnswer = false, answerSlot: string | undefined;
    if (kind === 'attempt') {
      if (fact.type !== workbookAttemptType) return;
      const opened = await openWorkbookDiagnosisSource(tx, sourceRef, access);
      if (!opened?.basis) return;
      const { attempt } = opened.basis;
      if (selection.itemId && !attempt.paper.questions.some(q => q.id === selection.itemId)) return;
      const questions = attempt.paper.questions;
      const target = selection.itemId ? questions.find(q => q.id === selection.itemId) : questions[0];
      if (selection.itemId || questions.length === 1) conceptIds = target?.conceptIds ?? [];
      title = opened.source.title;
      original = workbookAnswerText(attempt, true);
      if (attempt.paper.questions.length === 1) answerSlot = attempt.paper.questions[0]?.id;
      hasAnswer = hasAttemptAnswerContent(attempt.answers);
    } else if (fact.type === organizerNoteType) {
      if ((held ?? await listMemoryHolds(tx)).has(id)) return;
      if ((await reader.fact(fact.ref.id, { mode: 'following' })).ref.rev !== rev) return;
      // Share open_learning's pinned read without requesting its related activity or write capabilities.
      const note = await readWorkspaceReference(tx, sourceRef, track, maySend, undefined, 0, held);
      if (typeof note?.content !== 'string' || typeof note.title !== 'string') return;
      title = note.title;
      original = note.content;
    } else if (kind === 'material') {
      if (fact.type !== materialType && fact.type !== intakeFactType && fact.type !== captureSourceType) return;
      if ((held ?? await listMemoryHolds(tx)).has(id)) return;
      const mat = await resolveSource(tx, sourceRef, { recipient: 'workspace', ...access });
      if (!mat || typeof mat.content !== 'string') return;
      title = mat.title;
      original = mat.content;
    } else {
      if (fact.type !== textbookPageType && (fact.type !== workspaceEntryType || workspaceEntry(fact.value).kind !== 'page')) return;
      const page = await resolveSource(tx, sourceRef, { recipient: 'workspace', ...access });
      if (!page || typeof page.content !== 'string') return;
      title = page.title;
      original = page.content;
      // The workspace projection includes catalog metadata before the body.
      // Anchor classroom ranges in the authorized author text, not the header.
      if (lesson && fact.type === workspaceEntryType) {
        const { body } = workspaceEntry(fact.value);
        if (!body || !original.includes(body)) return;
        if (body.length > 3000) original = body;
      }
    }
    const root = witnesses.get(`${id}:${rev}`);
    if (!root) return;
    const basis = sortStudyObjectBasis(witnesses.values()), basisDigest = await studyObjectBasisDigest(basis);
    const { content, nextOffset } = textSlice(original, 0, 3000);
    let reading: EvidenceWindow | undefined;
    if (lesson === 'preview' && nextOffset !== null) reading = previewEvidence({ ref: root.id, rev: root.rev }, original, 1200);
    if (lesson && lesson !== 'preview') {
      const source = 'receipt' in lesson ? lesson.receipt : lesson.window;
      if (source.ref !== root.id || source.rev !== root.rev || source.totalChars !== original.length) return;
      if ('receipt' in lesson) {
        const parts = lesson.receipt.parts.map(({ start, end }) => ({ start, end, text: original.slice(start, end) }));
        if (parts.some(p => !p.text.isWellFormed() || p.text.length !== p.end - p.start)) return;
        const { quote } = lesson.receipt;
        const excerpt = original.slice(quote.start, quote.end);
        if (!excerpt.trim() || !excerpt.isWellFormed()) return;
        reading = { ...lesson.receipt, parts, omitted: parts.flatMap((p, i) => {
          const previous = parts[i - 1]?.end ?? 0;
          return previous === p.start ? [] : [{ start: previous, end: p.start }];
        }) };
      } else {
        reading = expandEvidence(lesson.window, original, lesson.locator, 3000);
      }
    }
    return {
      root, basis, basisDigest, conceptIds, answerSlot, openedAnswer: hasAnswer && nextOffset === null,
      ...(reading && { reading }),
      view: { alias: currentObjectAlias(kind), sourceRef, title, content, truncated: nextOffset !== null },
    };
  });
}

export type OpenedCurrentLearningObject = NonNullable<Awaited<ReturnType<typeof readCurrentLearningObject>>>;
