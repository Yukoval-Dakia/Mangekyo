import { createHash } from 'node:crypto';
import {
  factId,
  FactNotFoundError,
  isFactReadDenied,
  isRecord,
  isFactUnavailable,
  listFactsStatus,
  listLiveFactRows,
  readable,
  turnOnlyPurpose,
  type FactId,
  type FactReadOptions,
  type FactSnapshot,
  type ReadTransaction,
  type Revision,
} from '@mangekyo/kernel/host-api';
import { materialType, storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { isSourceFactId, sourceReference, type SourceAnchorV1 } from '@mangekyo/module-activity/views/source-values';
import { studyTurn, type studyAttachment } from '@mangekyo/module-activity/views/turn-values';
import { studyTurnForRouting } from '@mangekyo/module-activity/views/study-values';
import { intakeTextOf, materialTextOf } from '@mangekyo/module-activity/views/workspace';
import { intakeDocument, intakeFactType, type IntakeDocument } from '@mangekyo/module-capture/views/intake-document';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import { groundedSlice } from '@mangekyo/module-content/views/source-interrogation-view';
import { readCarePauseStatus } from './care-pause.ts';
import { busFactReader, grantsPurpose } from './read-support.ts';
import { intakeIdFor, purpose, storageRead } from './identity.ts';
import { sourcesExistedAtTurnStart } from '@mangekyo/module-activity/views/sources-existed';
import { projectVoiceSource, voiceSource } from './intake-voice-source.ts';

export { intakeTextOf, materialTextOf, textSlice } from '@mangekyo/module-activity/views/workspace';
export { intakeIdFor as relatedIntakeId } from './identity.ts';

async function readStudyTurn(tx: ReadTransaction, id: string, use: string, options: FactReadOptions) {
  const fact = await busFactReader(tx, use).fact(factId(id), options);
  if (fact.type !== 'activity.studyTurn') throw new FactNotFoundError('学习回合不存在。');
  return fact;
}

export const readTeachingTurn = (tx: ReadTransaction, id: string) => readStudyTurn(tx, id, purpose, { mode: 'following' });

export const readOwnStudyTurn = async (tx: ReadTransaction, id: string, options: FactReadOptions = { mode: 'following' }) => {
  for (const use of [storagePurpose, turnOnlyPurpose(id)]) {
    try {
      return await readStudyTurn(tx, id, use, options);
    } catch (error) {
      if (!isFactReadDenied(error) || error.reason !== 'purpose') throw error;
    }
  }
  return readStudyTurn(tx, id, purpose, options);
};

export async function readMaterialText(tx: ReadTransaction, id: string) {
  if (!isSourceFactId(id)) return null;
  const read = busFactReader(tx, storagePurpose);
  return (
    (await readable(async () => {
      const snapshot = await read.fact(factId(id), { mode: 'following' });
      const voice = voiceSource(snapshot);
      if (voice) {
        const material = projectVoiceSource(snapshot, voice);
        const block = material.blocks.length === 1 ? material.blocks[0] : undefined;
        const anchor = block ? { kind: 'block' as const, blockId: block.id } : { kind: 'whole' as const };
        return { ...material, sourceRef: sourceReference(snapshot, anchor) };
      }
      if (snapshot.type !== materialType) return null;
      const link = await materialIntakeLink(tx, snapshot.ref.id);
      if (!link) return { id, ...materialTextOf(snapshot), sourceRef: sourceReference(snapshot, { kind: 'whole' }) };
      const source = link.matches ? await read.fact(link.id, { mode: 'following' }) : null;
      return source && isMaterialIntakePair(snapshot.ref.id, source)
        ? { id, ...intakeTextOf(source), sourceRef: materialIntakeReference(snapshot, source, { kind: 'whole' }) }
        : null;
    })) ?? null
  );
}

type AttachmentBinding = { id: FactId; phase: 'bind' | 'read' };

export const readingGrant = (fact: FactSnapshot) => ({
  purpose: fact.purpose, purposePreset: isRecord(fact.value) ? fact.value.purposePreset : undefined,
});

function allowsRestrictedAttachment(
  facts: readonly FactSnapshot[], document: IntakeDocument | undefined, once: boolean, binding?: AttachmentBinding,
) {
  if (!binding) return false;
  const preset = document?.purposePreset;
  if (once ? preset !== 'save_only' && preset !== undefined : preset !== 'turn_only') return false;
  if (binding.phase === 'read') {
    const scope = turnOnlyPurpose(binding.id);
    return facts.every(row => row.purpose.includes(scope));
  }
  if (!once) return facts.every(row => row.purpose.includes('turn-only') && row.purpose.length === 2);
  if (!document || document.title.startsWith('【考后封存】')) return false;
  return facts.every(({ purpose }) =>
    purpose.includes('storage') && !purpose.includes('turn-only') && !grantsPurpose(purpose, 'teaching'),
  );
}

export async function attachmentSources(
  tx: ReadTransaction,
  attachment: ReturnType<typeof studyAttachment>,
  binding?: AttachmentBinding,
) {
  const source = await readMaterialText(tx, attachment.id);
  const { inquiry } = attachment;
  if (!source || (inquiry?.scope !== 'selection-only' && source.title !== attachment.title)) return;
  if (!inquiry && !source.text.includes(attachment.text)) return;
  const { fact, textFact } = source.sourceRef;
  const storage = storageRead(tx);
  const facts = await Promise.all(
    [fact, ...(textFact ? [textFact] : [])].map(({ id, rev }) => storage.fact(factId(id), { mode: 'pinned', rev: rev as Revision })),
  );
  const document = textFact && facts[1] ? intakeDocument(facts[1].value) : undefined;
  const preset = document?.purposePreset;
  const selection = attachment.selection;
  const once = selection?.once === true;
  const restricted = once || preset === 'turn_only' || facts.some(row => row.purpose.includes('turn-only'));
  if (inquiry) {
    if (restricted || fact.type !== materialType || fact.rev !== inquiry.materialRev ||
        textFact?.rev !== inquiry.intakeRev || (await readCarePauseStatus(tx)).active) return;
    const grants = facts.map(readingGrant);
    if (!groundedSlice({ ...source, grants }, inquiry.start, attachment.text, 'passage')) return;
  }
  if (selection) {
    const advance = restricted && binding?.phase === 'read' ? 1 : 0;
    if (fact.rev !== selection.materialRev + advance || textFact?.rev !== selection.intakeRev + advance) return;
  }
  if (restricted) {
    if (!allowsRestrictedAttachment(facts, document, once, binding)) return;
  } else if (document || fact.type === captureSourceType || selection || inquiry) {
    if (preset === 'save_only' || !facts.every(row => grantsPurpose(row.purpose, 'teaching'))) return;
    const teaching = busFactReader(tx, purpose);
    if (!await readable(() => Promise.all(facts.map(row => teaching.fact(row.ref.id, { mode: 'following' }))))) return;
  }
  const bindingNow = restricted && binding?.phase === 'bind';
  const witnesses = facts.map(({ ref, accessEpoch }) => ({
    ref: { id: ref.id, rev: bindingNow ? ((ref.rev + 1) as Revision) : ref.rev },
    accessEpoch: bindingNow ? ((BigInt(accessEpoch) + 1n).toString() as typeof accessEpoch) : accessEpoch,
  }));
  return { witnesses, digest: createHash('sha256').update(JSON.stringify(witnesses)).digest('hex'), turnOnly: restricted };
}

export async function attachmentCurrent(tx: ReadTransaction, origin: ReturnType<typeof studyTurn>) {
  if (!origin.attachment) return !origin.turnOnly;
  const opened = await attachmentSources(
    tx,
    origin.attachment,
    origin.turnOnly ? { id: origin.sessionId, phase: 'read' } : undefined,
  ).catch(error => {
    if (!isFactUnavailable(error)) throw error;
  });
  if (!opened || opened.turnOnly !== Boolean(origin.turnOnly)) return false;
  return origin.attachmentBasis !== undefined
    ? opened.digest === origin.attachmentBasis
    : sourcesExistedAtTurnStart(
        tx,
        origin.sessionId,
        opened.witnesses.map(w => w.ref),
      );
}

export async function teachingOrigin(tx: ReadTransaction, turn: ReturnType<typeof studyTurn>) {
  if (!turn.parentId) return turn;
  const id = turn.sessionId;
  const root = await readTeachingTurn(tx, id).catch(error =>
    isFactReadDenied(error) && error.reason === 'purpose'
      ? readStudyTurn(tx, id, turnOnlyPurpose(id), { mode: 'following' })
      : Promise.reject(error),
  );
  return studyTurnForRouting(studyTurn(root.value));
}

export async function teachingTurnAllowed(
  tx: ReadTransaction,
  turn: ReturnType<typeof studyTurn>,
  grantCurrent: (turn: ReturnType<typeof studyTurn>) => Promise<boolean>,
  origin?: ReturnType<typeof studyTurn>,
) {
  if (!(await grantCurrent(turn))) return false;
  origin ??= await teachingOrigin(tx, turn);
  return (origin === turn || (await grantCurrent(origin))) && (await attachmentCurrent(tx, origin));
}

export async function materialIntakeLink(tx: ReadTransaction, materialId: FactId) {
  const id = intakeIdFor(materialId);
  const [status] = await listFactsStatus(tx, [id]);
  if (!status) return undefined;
  if (status.retractedRev !== null) return { id, purpose: [] as string[], matches: false };
  const [live] = await listLiveFactRows(tx, { types: [status.type], ids: [id] });
  if (!live) return { id, purpose: [] as string[], matches: false };
  return {
    id,
    purpose: [...live.purpose],
    matches: live.type === intakeFactType && (live.data as { materialId?: unknown } | null)?.materialId === materialId,
  };
}

export const relatedMaterialId = (document: FactSnapshot) => intakeDocument(document.value).materialId;
export const isMaterialIntakePair = (materialId: FactId, document: FactSnapshot) =>
  document.ref.id === intakeIdFor(materialId) && document.type === intakeFactType && relatedMaterialId(document) === materialId;
export const materialIntakeReference = (material: FactSnapshot, document: FactSnapshot, anchor: SourceAnchorV1) => ({
  ...sourceReference(material, anchor),
  textFact: sourceReference(document, { kind: 'whole' }).fact,
});
