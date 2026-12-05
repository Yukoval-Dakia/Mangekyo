import { sourcesExistedAtTurnStart } from './studio-reads.ts';
import { createHash } from 'node:crypto';
import {
  createCommandReadContext, factId, FactNotFoundError, isFactReadDenied, isFactUnavailable, readable,
  turnOnlyPurpose,
  type FactId, type FactReadOptions, type FactSnapshot, type ReadTransaction, type Revision,
} from '../../kernel/src/index.ts';
import { materialType, storagePurpose } from '../../modules/activity/library-values.ts';
import { isSourceFactId, sourceReference, type SourceAnchorV1 } from '../../modules/activity/source-values.ts';
import { studyTurn, studyTurnForRouting, type studyAttachment } from '../../modules/activity/values.ts';
import { intakeTextOf, materialTextOf } from '../../modules/activity/workspace-source-projection.ts';
import { intakeDocument, intakeFactType } from '../../modules/capture/intake-values.ts';
import { intakeIdFor, purpose, storageRead } from './identity.ts';

export { intakeTextOf, materialTextOf, textSlice } from '../../modules/activity/workspace-source-projection.ts';
export { intakeIdFor as relatedIntakeId } from './identity.ts';

async function readStudyTurn(tx: ReadTransaction, id: string, use: string, options: FactReadOptions) {
  const fact = await createCommandReadContext(tx, use).fact(factId(id), options);
  if (fact.type !== 'activity.studyTurn') throw new FactNotFoundError('学习回合不存在。');
  return fact;
}
export const readTeachingTurn = (tx: ReadTransaction, id: string) => readStudyTurn(tx, id, purpose, { mode: 'following' });
export const readOwnStudyTurn = async (tx: ReadTransaction, id: string, options: FactReadOptions = { mode: 'following' }) => {
  for (const use of [storagePurpose, turnOnlyPurpose(id)]) {
    try { return await readStudyTurn(tx, id, use, options); }
    catch (error) { if (!isFactReadDenied(error) || error.reason !== 'purpose') throw error; }
  }
  return readStudyTurn(tx, id, purpose, options);
};

export async function readMaterialText(tx: ReadTransaction, id: string) {
  if (!isSourceFactId(id)) return null;
  const read = storageRead(tx);
  return await readable(async () => {
    const snapshot = await read.fact(factId(id), { mode: 'following' });
    if (snapshot.type !== materialType) return null;
    const link = await materialIntakeLink(tx, snapshot.ref.id);
    if (!link) return { id, ...materialTextOf(snapshot), sourceRef: sourceReference(snapshot, { kind: 'whole' }) };
    if (!link.matches) return null;
    const source = await read.fact(link.id, { mode: 'following' });
    return isMaterialIntakePair(snapshot.ref.id, source)
      ? { id, ...intakeTextOf(source), sourceRef: materialIntakeReference(snapshot, source, { kind: 'whole' }) } : null;
  }) ?? null;
}

type AttachmentBinding = { id: FactId; phase: 'bind' | 'read' };

export async function attachmentSources(
  tx: ReadTransaction,
  attachment: ReturnType<typeof studyAttachment>,
  binding?: AttachmentBinding,
) {
  const source = await readMaterialText(tx, attachment.id);
  if (!source || source.title !== attachment.title || !source.text.includes(attachment.text)) return;
  const { fact, textFact } = source.sourceRef;
  const storage = createCommandReadContext(tx, 'storage');
  const facts = await Promise.all([fact, ...(textFact ? [textFact] : [])]
    .map(({ id, rev }) => storage.fact(factId(id), { mode: 'pinned', rev: rev as Revision })));
  const document = textFact && facts[1];
  const preset = document && intakeDocument(document.value).purposePreset;
  const selection = attachment.selection;
  const once = selection?.once === true;
  const restricted = once || preset === 'turn_only' || facts.some(row => row.purpose.includes('turn-only'));
  if (selection) {
    const advance = restricted && binding?.phase === 'read' ? 1 : 0;
    if (fact.rev !== selection.materialRev + advance || textFact?.rev !== selection.intakeRev + advance) return;
  }
  if (restricted) {
    if (!binding || (once ? preset !== 'save_only' && preset !== undefined : preset !== 'turn_only')) return;
    const scope = turnOnlyPurpose(binding.id);
    if (binding.phase === 'read') {
      if (facts.some(row => !row.purpose.includes(scope))) return;
    } else if (once) {
      if (!document || intakeDocument(document.value).title.startsWith('【考后封存】') || facts.some(row => !row.purpose.includes('storage') || row.purpose.includes('turn-only') ||
          row.purpose.includes('teaching') || row.purpose.includes('all'))) return;
    } else if (facts.some(row => !row.purpose.includes('turn-only') || row.purpose.length !== 2)) return;
  } else if ((preset === 'save_only' || preset === 'learning') && facts.some(row => !row.purpose.includes('teaching') && !row.purpose.includes('all'))) return;
  // Binding appends one revision and advances the epoch on each source in the submit transaction.
  const bindingNow = restricted && binding?.phase === 'bind';
  const witnesses = facts.map(({ ref, accessEpoch }) => ({
    ref: { id: ref.id, rev: bindingNow ? (ref.rev + 1) as Revision : ref.rev },
    accessEpoch: bindingNow ? (BigInt(accessEpoch) + 1n).toString() as typeof accessEpoch : accessEpoch,
  }));
  const digest = createHash('sha256').update(JSON.stringify(witnesses)).digest('hex');
  return { witnesses, digest, turnOnly: restricted };
}

export async function attachmentCurrent(tx: ReadTransaction, origin: ReturnType<typeof studyTurn>) {
  if (!origin.attachment) return !origin.turnOnly;
  const opened = await attachmentSources(tx, origin.attachment,
    origin.turnOnly ? { id: origin.sessionId, phase: 'read' } : undefined)
    .catch(error => { if (!isFactUnavailable(error)) throw error; });
  if (!opened || opened.turnOnly !== Boolean(origin.turnOnly)) return false;
  if (origin.attachmentBasis !== undefined) return opened.digest === origin.attachmentBasis;
  return sourcesExistedAtTurnStart(tx, origin.sessionId, opened.witnesses.map(w => w.ref));
}

export async function teachingOrigin(tx: ReadTransaction, turn: ReturnType<typeof studyTurn>) {
  if (!turn.parentId) return turn;
  const id = turn.sessionId, following = { mode: 'following' } as const;
  const root = await readTeachingTurn(tx, id).catch(error =>
    isFactReadDenied(error) && error.reason === 'purpose'
      ? readStudyTurn(tx, id, turnOnlyPurpose(id), following) : Promise.reject(error));
  return studyTurnForRouting(studyTurn(root.value));
}

export async function teachingTurnAllowed(
  tx: ReadTransaction,
  turn: ReturnType<typeof studyTurn>,
  grantCurrent: (turn: ReturnType<typeof studyTurn>) => Promise<boolean>,
  origin?: ReturnType<typeof studyTurn>,
) {
  if (!await grantCurrent(turn)) return false;
  origin ??= await teachingOrigin(tx, turn);
  return (origin === turn || await grantCurrent(origin)) && await attachmentCurrent(tx, origin);
}

export async function materialIntakeLink(tx: ReadTransaction, materialId: FactId) {
  const id = intakeIdFor(materialId);
  const { rows: [row] } = await tx.query<{ type: string; purpose: string[]; retracted: boolean; materialId: string | null }>(
    `SELECT f.type, f.purpose, f.retracted_rev IS NOT NULL AS retracted, r.data->>'materialId' AS "materialId"
     FROM facts f LEFT JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     WHERE f.learner_id=$1 AND f.id=$2`, [tx.learner, id]);
  return row && { id, purpose: row.purpose, matches: row.type === intakeFactType && !row.retracted && row.materialId === materialId };
}
export const relatedMaterialId = (document: FactSnapshot) => intakeDocument(document.value).materialId;
export const isMaterialIntakePair = (materialId: FactId, document: FactSnapshot) =>
  document.ref.id === intakeIdFor(materialId) && document.type === intakeFactType && relatedMaterialId(document) === materialId;
export const materialIntakeReference = (material: FactSnapshot, document: FactSnapshot, anchor: SourceAnchorV1) =>
  ({ ...sourceReference(material, anchor), textFact: sourceReference(document, { kind: 'whole' }).fact });
