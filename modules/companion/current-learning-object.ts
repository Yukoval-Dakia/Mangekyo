import { createAuthorizedFactReader, factId, readable, type FactSnapshot, type ReadTransaction, type Revision } from '@mangekyo/kernel';
import { studyObjectBasisDigest, type StudyObjectWitness } from '@mangekyo/module-activity/facts/current-object';
import { organizerNoteType } from '@mangekyo/module-activity/facts/organizer-values';
import { sourceReference, type SourceRefV1 } from '@mangekyo/module-activity/facts/source-values';
import type { OpenedWorkbookDiagnosisSource, StudioDiagnosisAccess } from '@mangekyo/module-activity/facts/diagnosis-contracts';
import type { StudyCurrentObjectSelection } from '@mangekyo/module-activity/facts/values';
import { workbookAttemptType } from '@mangekyo/module-activity/facts/workbook-values';
import { workbookAnswerText } from '@mangekyo/module-activity/facts/workspace-projection';
import { textSlice } from '@mangekyo/module-activity/facts/workspace-source-projection';
import { workspaceEntry, workspaceEntryType } from '@mangekyo/module-activity/facts/workspace-values';
import { textbookPageType } from '@mangekyo/module-content/facts/textbook-page';
import { hasAttemptAnswerContent, sortStudyObjectBasis } from '@mangekyo/module-content/facts/workspace-slice';

type CurrentObjectPorts = {
  readonly purpose: string;
  readonly openAttempt: (tx: ReadTransaction, ref: SourceRefV1, access: StudioDiagnosisAccess) => Promise<OpenedWorkbookDiagnosisSource | undefined>;
  readonly openPage: (tx: ReadTransaction, ref: SourceRefV1, access: StudioDiagnosisAccess) => Promise<{ readonly title: string; readonly content: unknown } | undefined>;
};

export function currentObjectAlias(kind: StudyCurrentObjectSelection['kind']) { return kind === 'attempt' ? 'current_attempt' : 'current_page'; }
export function projectCurrentLearningObject(ports: CurrentObjectPorts, tx: ReadTransaction, selection: StudyCurrentObjectSelection, maySend: StudioDiagnosisAccess['maySend'], ownerExternalRead?: true) {
  return readable(async () => {
    const { kind, id, rev } = selection;
    const fact = await createAuthorizedFactReader(tx, ports.purpose, maySend).fact(factId(id), { mode: 'pinned', rev: rev as Revision });
    const sourceRef = sourceReference(fact, { kind: 'whole' }), witnesses = new Map<string, StudyObjectWitness>();
    const track = (source: FactSnapshot, mode: 'following' | 'pinned' = 'following') => {
      const key = `${source.ref.id}:${source.ref.rev}`;
      if (!(mode === 'pinned' && witnesses.has(key))) {
        witnesses.set(key, { id: source.ref.id, rev: source.ref.rev, type: source.type, epoch: source.accessEpoch, mode });
      }
    };
    const access = { maySend, track, ...(ownerExternalRead && { ownerExternalRead }) };
    let title: string, original: string, hasAnswer = false, answerSlot: string | undefined;
    if (kind === 'attempt') {
      if (fact.type !== workbookAttemptType) return;
      const opened = await ports.openAttempt(tx, sourceRef, access);
      if (!opened) return;
      title = opened.source.title;
      original = workbookAnswerText(opened.attempt, true);
      if (opened.attempt.paper.questions.length === 1) answerSlot = opened.attempt.paper.questions[0]?.id;
      hasAnswer = hasAttemptAnswerContent(opened.attempt.answers);
    } else {
      if (fact.type !== textbookPageType && fact.type !== organizerNoteType && (fact.type !== workspaceEntryType || workspaceEntry(fact.value).kind !== 'page')) return;
      const page = await ports.openPage(tx, sourceRef, access);
      if (!page || typeof page.content !== 'string') return;
      title = page.title;
      original = page.content;
    }
    const root = witnesses.get(`${id}:${rev}`);
    if (!root) return;
    const basis = sortStudyObjectBasis(witnesses.values()), basisDigest = await studyObjectBasisDigest(basis), { content, nextOffset } = textSlice(original, 0, 3000);
    return { root, basis, basisDigest, answerSlot, openedAnswer: hasAnswer && nextOffset === null, view: { alias: currentObjectAlias(kind), sourceRef, title, content, truncated: nextOffset !== null }, };
  });
}
export type OpenedCurrentLearningObject = NonNullable<Awaited<ReturnType<typeof projectCurrentLearningObject>>>;
