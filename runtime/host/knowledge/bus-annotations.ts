import {
  canonicalJsonString, commandId, deleteSessionEffects, isFactUnavailable, isKernelErrorKind, listEffectRows,
  readAvailable, readObjectCatalog, readRecordedCommand, type Db, type DbTransaction, type FactId, type FactSnapshot,
  type Json, type JsonObject, type Revision,
} from '@mangekyo/kernel/host-api';
import annotationFact from '@mangekyo/module-activity/facts/passage-annotation';
import { memoAsync, REQUEST_ID_PATTERN, tryOr } from '@mangekyo/module-activity/views/validation';
import { materialType } from '@mangekyo/module-content/views/text-material';
import { rec as objVal, str as trimmed } from '@mangekyo/module-learner/views/mastery';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { endpointDigest, RequestError } from '../core/endpoint-kit.ts';
import { stableId, storageRead, studioHost, studioLearner, studioModule, ulidExact } from '../core/identity.ts';
import {
  type PassageRefPayload, OWN_REF, INTAKE_REF, HIDDEN_NOT_FOUND, anchorFromPayload, readAtRev, readMaterialAnchor, annotationAnchor,
  bad, extractPassageBlocks, projectionFromPayload,
} from './bus-passage-ref.ts';

const ANNOTATION_OWNER = stableId('bus-passage-annotations-v1', studioLearner);
const ANNOTATION_LABEL = 'bus-passage-annotation';
const annotationCommand = 'activity.savePassageAnnotation';
const citationInputObject = (input: Record<string, unknown>): JsonObject =>
  JSON.parse(canonicalJsonString(input, { omitUndefined: true })) as JsonObject;

type SavedAnnotation = ReturnType<typeof annotationFact.schema.parse>;
type AnnotationRequest = {
  readonly annotationId: string | null; readonly ref: string;
  readonly kind: SavedAnnotation['kind']; readonly note: string | null; readonly deleted: boolean;
};
const annotationResponse = ({ basis: _basis, ...record }: SavedAnnotation) => ({ ...record, id: record.annotationId });
const annotationDigest = (input: AnnotationRequest) => endpointDigest(input as unknown as Json);

async function openAnnotations(db: Db, tx: DbTransaction, sourceId: FactId) {
  const read = storageRead(tx);
  const source = await read.fact(sourceId, { mode: 'following' });
  const send = studioHost(db).boundHandler([await studioModule('activity')], createStudioCommandHooks(), tx);
  const readAnchor = (ref: string, payload: PassageRefPayload) =>
    readAvailable(async () => {
      if (source.ref.id !== payload.id) return;
      if (source.type === materialType)
        return readMaterialAnchor(tx, payload, 'storage', !ref.startsWith(OWN_REF) && !ref.startsWith(INTAKE_REF));
      if (ref.startsWith(OWN_REF) || ref.startsWith(INTAKE_REF)) return;
      const fact = await readAtRev(read, source, payload.rev);
      const projection = projectionFromPayload(extractPassageBlocks(fact), payload);
      return projection ? { projection, sources: [source] } : undefined;
    });
  const identity = (reqId: string) => commandId(stableId(annotationCommand, sourceId, reqId));
  const lookup = async (id: string) => {
    const fact = await readAvailable(() => read.fact(id as FactId, { mode: 'following' }));
    return fact?.type === annotationFact.type ? { rev: fact.ref.rev, data: annotationFact.schema.parse(fact.value) } : undefined;
  };
  const basisFor = (sources: readonly FactSnapshot[]) => sources.map(f => ({ id: f.ref.id, rev: f.ref.rev, epoch: f.accessEpoch }));
  const commit = async (data: SavedAnnotation, expectedRev: Revision | null, input: AnnotationRequest) => {
    await send({
      id: identity(data.requestId), type: annotationCommand, purpose: 'storage',
      input: { data, expectedRev, digest: annotationDigest(input) },
    });
    return data;
  };

  const rows = (await listEffectRows(tx, {
    ownerKind: 'session', ownerIds: [ANNOTATION_OWNER, sourceId], label: ANNOTATION_LABEL, order: 'started_asc',
  })).filter(row => (objVal(row.result).sourceId ?? objVal(row.input).sourceId) === sourceId);
  const retracted = new Set<string>();
  for (const row of rows) {
    const legacy = (row.result ?? row.input) as Partial<Omit<SavedAnnotation, 'basis'>> | null;
    if (
      !legacy || typeof legacy.ref !== 'string' || typeof legacy.annotationId !== 'string' ||
      !ulidExact.test(legacy.annotationId) || typeof legacy.requestId !== 'string'
    )
      continue;
    const payload = annotationAnchor(legacy.ref);
    const anchor = payload && (await readAnchor(legacy.ref, payload));
    if (!anchor || !payload) continue;
    const prior = await lookup(legacy.annotationId);
    const record = tryOr(() => annotationFact.schema.parse({
      ...legacy, sourceId, rev: payload.rev,
      anchor: { ...anchorFromPayload(payload, anchor.projection), quote: anchor.projection.quote },
      basis: basisFor(anchor.sources),
    }));
    if (!record) continue;
    if (!retracted.has(record.annotationId) && !(await readRecordedCommand(tx, identity(record.requestId)))) {
      await commit(record, prior?.rev ?? null, {
        annotationId: prior ? record.annotationId : null, ref: record.ref, kind: record.kind,
        note: record.note ?? null, deleted: record.deleted === true,
      });
    }
    if (record.deleted) retracted.add(record.annotationId);
    await deleteSessionEffects(tx, { ownerId: row.ownerId, stepKey: row.stepKey, label: ANNOTATION_LABEL });
  }
  return {
    readAnchor, lookup, commit, basisFor,
    async replay(requestId: string, input: AnnotationRequest) {
      const recorded = await readRecordedCommand(tx, identity(requestId));
      if (!recorded) return;
      const sub = (recorded.input as { input: { digest: string; data: unknown } }).input;
      if (recorded.type !== annotationCommand || recorded.state !== 'done' || sub.digest !== annotationDigest(input))
        throw new RequestError(409, '标注内容和上次不同，请刷新后重试。', 'annotation_conflict');
      return annotationFact.schema.parse(sub.data);
    },
  };
}

const runAnnotationTx = <T>(db: Db, fn: (tx: DbTransaction) => Promise<T>) =>
  studioHost(db).lockedTx(fn).catch(error => {
    if (isFactUnavailable(error)) return { hidden: true as const, reason: 'revoked' as const, items: [] };
    if (isKernelErrorKind(error, 'already_exists') || isKernelErrorKind(error, 'revision_conflict'))
      throw new RequestError(409, '标注已有更新，请重新读取。', 'annotation_conflict');
    throw error;
  });

export async function saveBusAnnotation(db: Db, input: Record<string, unknown>) {
  const [sourceId, requestId, ref] = [
    trimmed(input.sourceId),
    typeof input.requestId === 'string' && REQUEST_ID_PATTERN.test(input.requestId) ? input.requestId : '',
    trimmed(input.ref),
  ];
  const payload = annotationAnchor(ref);
  const deleted = input.delete === true;
  const kind = input.kind ?? 'highlight';
  const annotationId = input.annotationId;
  const note = input.note === undefined
    ? ''
    : String(input.note ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, 500).toWellFormed();
  if (!ulidExact.test(sourceId)) bad('标注来源标识无效。');
  if (!requestId) bad('这次操作无效，请重试。');
  if (!payload || payload.id !== sourceId) bad('标注引用句柄无效。');
  if (kind !== 'highlight' && kind !== 'note') bad('标注类型无效。');
  if (kind === 'note' && !deleted && !note) bad('笔记内容不能为空。');
  if (annotationId !== undefined && (typeof annotationId !== 'string' || !ulidExact.test(annotationId))) bad('标注标识无效。');
  const request: AnnotationRequest = { annotationId: annotationId ?? null, ref, kind, note: note || null, deleted };
  return runAnnotationTx(db, async tx => {
    const ann = await openAnnotations(db, tx, payload.id);
    const replayed = await ann.replay(requestId, request);
    if (replayed) return { ok: true, annotation: annotationResponse(replayed), replayed: true };
    const anchor = await ann.readAnchor(ref, payload);
    if (!anchor) throw new RequestError(422, '标注引用已无法在固定版本中核对。', 'passage_unverified');
    const prior = annotationId && (await ann.lookup(annotationId));
    if (annotationId && (!prior || prior.data.sourceId !== sourceId))
      throw new RequestError(404, '找不到要更正的标注。', 'annotation_not_found');
    const now = new Date().toISOString();
    const saved = await ann.commit(
      {
        annotationId: (annotationId ?? stableId('bus-annotation', sourceId, ref, requestId)) as FactId,
        requestId, sourceId: payload.id, ref, rev: payload.rev,
        anchor: citationInputObject({ ...anchorFromPayload(payload, anchor.projection), quote: anchor.projection.quote }),
        kind, ...(note ? { note } : {}), ...(deleted ? { deleted: true } : {}),
        createdAt: prior ? prior.data.createdAt : now, updatedAt: now, basis: ann.basisFor(anchor.sources),
      },
      prior ? prior.rev : null,
      request,
    );
    return { ok: true, annotation: annotationResponse(saved), replayed: false };
  });
}

export async function listBusAnnotations(db: Db, rawSourceId: string) {
  const sourceId = rawSourceId.trim();
  if (!ulidExact.test(sourceId)) return { ...HIDDEN_NOT_FOUND, items: [] };
  return runAnnotationTx(db, async tx => {
    const ann = await openAnnotations(db, tx, sourceId as FactId);
    const rows = await readObjectCatalog(tx, {
      types: [annotationFact.type], purpose: 'storage', jsonField: ['sourceId', sourceId], order: 'changed_desc',
    });
    const openAnchor = memoAsync(ann.readAnchor);
    const items = [];
    for (const { currentRev, purpose, data } of rows.toReversed()) {
      const record = annotationFact.schema.parse(data);
      const payload = !record.deleted && annotationAnchor(record.ref);
      if (!payload) continue;
      const resolved = await openAnchor(record.ref, payload);
      if (resolved) {
        const { quote, start, end, occurrenceIndex, page } = resolved.projection;
        const teaching = purpose.includes('teaching');
        items.push({ ...annotationResponse(record), factRev: currentRev, teaching, quote, start, end, occurrenceIndex, page });
      }
    }
    return { hidden: false as const, sourceId, items };
  });
}
