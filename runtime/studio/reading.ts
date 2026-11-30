import { createHash } from 'node:crypto';
import {
  createCommandReadContext, factId, FactNotFoundError, isFactReadDenied, readable, turnOnlyPurpose,
  type FactId, type FactReadOptions, type FactSnapshot, type ReadTransaction,
} from '../../kernel/src/index.ts';
import { materialType, storagePurpose } from '../../modules/activity/library-values.ts';
import { isSourceFactId, sourceReference, type SourceAnchorV1 } from '../../modules/activity/source-values.ts';
import { studyTurn, studyTurnForRouting } from '../../modules/activity/values.ts';
import { intakeTextOf, materialTextOf } from '../../modules/activity/workspace-source-projection.ts';
import { intakeDocument, intakeFactType } from '../../modules/capture/intake-values.ts';
import { purpose, storageRead } from './identity.ts';
import { intakeIdFor } from './intake-lifecycle.ts';
import { createTurnAttachmentReader } from '../../modules/companion/turn-attachment-host.ts';
export { intakeTextOf, materialTextOf, textSlice } from '../../modules/activity/workspace-source-projection.ts';
export { intakeIdFor as relatedIntakeId } from './intake-lifecycle.ts';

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

export const { attachmentSources, attachmentCurrent } = createTurnAttachmentReader(
  readMaterialText, value => createHash('sha256').update(value).digest('hex'));
export async function teachingOrigin(tx: ReadTransaction, turn: ReturnType<typeof studyTurn>) {
  if (!turn.parentId) return turn;
  const id = turn.sessionId, following = {mode: 'following'} as const;
  const root = await readTeachingTurn(tx, id).catch(error =>
    isFactReadDenied(error) && error.reason === 'purpose'
      ? readStudyTurn(tx, id, turnOnlyPurpose(id), following) : Promise.reject(error));
  return studyTurnForRouting(studyTurn(root.value));
}
export async function teachingTurnAllowed(tx: ReadTransaction, turn: ReturnType<typeof studyTurn>,
  grantCurrent: (turn: ReturnType<typeof studyTurn>) => Promise<boolean>, origin?: ReturnType<typeof studyTurn>) {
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
