import { createCommandReadContext, factId, isFactUnavailable, sourcesExistedAtTurnStart, turnOnlyPurpose,
  type FactId, type ReadTransaction, type Revision } from '@mangekyo/kernel';
import { studyTurn, type studyAttachment } from '@mangekyo/module-activity/facts/values';
import { intakeDocument } from '@mangekyo/module-capture/facts/intake-document';

type Source = { title: string; text: string; sourceRef: {
  fact: { id: string; rev: number }; textFact?: { id: string; rev: number };
} };
type Binding = { id: FactId; phase: 'bind' | 'read' };

export function createTurnAttachmentReader(readSource: (tx: ReadTransaction, id: string) => Promise<Source | null>,
  hash: (witnesses: string) => string) {
  async function attachmentSources(tx: ReadTransaction, attachment: ReturnType<typeof studyAttachment>, binding?: Binding) {
    const source = await readSource(tx, attachment.id);
    if (!source || source.title !== attachment.title || !source.text.includes(attachment.text)) return;
    const { fact, textFact } = source.sourceRef;
    const storage = createCommandReadContext(tx, 'storage');
    const facts = await Promise.all([fact, ...(textFact ? [textFact] : [])]
      .map(({id, rev}) => storage.fact(factId(id), {mode: 'pinned', rev: rev as Revision})));
    const document = textFact && facts[1];
    const preset = document && intakeDocument(document.value).purposePreset;
    if ((preset === 'save_only' || preset === 'learning') && facts.some(row => !row.purpose.includes('teaching') && !row.purpose.includes('all'))) return;
    const restricted = preset === 'turn_only' || facts.some(row => row.purpose.includes('turn-only'));
    if (restricted) {
      if (!binding || preset !== 'turn_only') return;
      const scope = turnOnlyPurpose(binding.id);
      if (facts.some(row => !row.purpose.includes('turn-only') ||
        (binding.phase === 'bind' ? row.purpose.length !== 2 : !row.purpose.includes(scope)))) return;
    }
    // Binding appends one revision and advances the epoch on each source in the submit transaction.
    const bindingNow = restricted && binding?.phase === 'bind';
    const witnesses = facts.map(({ ref, accessEpoch }) => ({
      ref: { id: ref.id, rev: bindingNow ? (ref.rev + 1) as Revision : ref.rev },
      accessEpoch: bindingNow ? (BigInt(accessEpoch) + 1n).toString() as typeof accessEpoch : accessEpoch,
    }));
    return { witnesses, digest: hash(JSON.stringify(witnesses)), turnOnly: restricted };
  }

  async function attachmentCurrent(tx: ReadTransaction, origin: ReturnType<typeof studyTurn>) {
    if (!origin.attachment) return !origin.turnOnly;
    const opened = await attachmentSources(tx, origin.attachment,
      origin.turnOnly ? { id: origin.sessionId, phase: 'read' } : undefined)
      .catch(error => { if (!isFactUnavailable(error)) throw error; });
    if (!opened || opened.turnOnly !== Boolean(origin.turnOnly)) return false;
    if (origin.attachmentBasis !== undefined) return opened.digest === origin.attachmentBasis;
    return sourcesExistedAtTurnStart(tx, origin.sessionId, opened.witnesses.map(w => w.ref));
  }
  return { attachmentSources, attachmentCurrent };
}
