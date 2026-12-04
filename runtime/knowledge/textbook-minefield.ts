import { factId, snapshotFactReaders, type FactId, type ReadTransaction, type Revision, type Tick } from '../../kernel/src/index.ts';
import {
  bindPulseReader, isTextbookPulseUnavailable, textbookPulseKnowledgeEdges,
} from '../../modules/activity/textbook-pulse-evidence.ts';
import { readTextbookBlockConcepts } from '../../modules/content/textbook-mastery-pulse.ts';
import { readThoughtPinsByConcept, thoughtPinPurpose } from '../../modules/content/thought-pin.ts';
import {
  deterministicMinefieldCreatedAt, pickMinefieldText, projectTextbookMinefield, type TextbookMinefieldPayload,
} from '../../modules/plan/textbook-minefield.ts';
import type { ExternalSourceCheck } from '../../kernel/src/host-api.ts';
import { checkStudioExternalFact } from '../host-core/external-source-host.ts';

export type { TextbookMinefieldPayload };

/** Thin authorized runtime adapter invoked only on explicit L0 `GET /api/textbooks/:ulid/minefield`. */
export async function readTextbookMinefield(
  tx: ReadTransaction,
  check: ExternalSourceCheck,
  page: {
    readonly id: string; readonly rev: number; readonly accessEpoch: string;
    readonly purpose: readonly string[]; readonly blocks: readonly { readonly id: string }[];
    readonly archived?: boolean;
  },
  masteryPulse?: unknown,
): Promise<TextbookMinefieldPayload> {
  if (page.archived || !page.purpose.some(p => p === thoughtPinPurpose || p === 'all')) {
    return { pitfalls: [], thoughtPins: [] };
  }
  const snapshot = snapshotFactReaders(tx);
  const own = (fact: { ref: { learner: string } }) => fact.ref.learner === tx.learner;
  const read = bindPulseReader(snapshot(thoughtPinPurpose, own), async fact => {
    await checkStudioExternalFact(tx, fact, thoughtPinPurpose, 'learner', async source => { await check(source); return fact; });
  });
  const baseAccess = {
    learner: tx.learner, purpose: thoughtPinPurpose, recipient: tx.learner, read,
    isUnavailable: isTextbookPulseUnavailable,
    preloadFollowingEdges: (ids: readonly FactId[]) => read.preloadFollowing(ids),
  };
  const edgeRows = await textbookPulseKnowledgeEdges(tx, thoughtPinPurpose);
  const blockEdges = edgeRows.filter(r => r.kind === 'explains' || r.kind === 'maps_to_chapter').map(r => r.id);
  const explainsEdges = edgeRows.filter(r => r.kind === 'explains').map(r => r.id);
  const pagePin = { id: factId(page.id), rev: page.rev as Revision, accessEpoch: page.accessEpoch as Tick };

  return projectTextbookMinefield({
    page, masteryPulse, blockEdges, explainsEdges,
    isUnavailable: isTextbookPulseUnavailable,
    readBlockConceptIds: async blockId => {
      const ids: FactId[] = [];
      await readTextbookBlockConcepts(baseAccess as Parameters<typeof readTextbookBlockConcepts>[0],
        { block: { ...pagePin, blockId }, edges: { complete: true, edgeIds: blockEdges } },
        proof => { for (const link of proof.concepts) ids.push(link.conceptId); });
      return ids;
    },
    readConceptFact: conceptId => read.fact(conceptId, { mode: 'following' }),
    readThoughtPins: ({ conceptId, rev, accessEpoch, authorization }) => readThoughtPinsByConcept(
      {
        ...baseAccess,
        read: read as Parameters<typeof readThoughtPinsByConcept>[0]['read'],
        authorize: async () => true,
        readNote: async ({ source }) => {
          const noteFact = await read.fact(source.id, { mode: 'pinned', rev: source.rev });
          const { rows: [meta] } = await tx.query<{ sticky: boolean }>(
            `SELECT sticky FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND rev=$3 AND kind='value'`,
            [tx.learner, source.id, source.rev]);
          const text = pickMinefieldText(noteFact.value, ['text', 'markdown', 'title']);
          if (!meta?.sticky || !text) return undefined;
          const raw = noteFact.value as Record<string, unknown>;
          return {
            ref: noteFact.ref, text, sticky: true, purpose: noteFact.purpose,
            accessEpoch: noteFact.accessEpoch, createdAt: deterministicMinefieldCreatedAt(raw),
            ...(raw.source !== undefined ? { source: raw.source as Exclude<import('../../modules/content/thought-pin.ts').ThoughtPinNoteSnapshot['source'], undefined> } : {}),
          };
        },
      },
      { conceptId, concept: { id: conceptId, rev, accessEpoch }, edgeIds: explainsEdges, gate: { kind: 'explicit-l0', authorization } },
    ),
  });
}
