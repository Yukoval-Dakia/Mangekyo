import { factId, type CommandContext, type FactId, type FactSnapshot, type LearnerId, type Revision } from '@mangekyo/kernel';
import { captureSourceType, isExternalSourceData, sourceEnvelope, type SourceEnvelope } from './source.ts';
import { externalRevisionDiff } from './external-diff.ts';
import {
  externalRecord, externalResourceId, externalSelectionId, externalSourceId, externalSourceProjection,
  externalTimestamp, type ExternalRoot, type ExternalSelectionWitness,
} from './external-values.ts';
import {
  externalRetainedPurposes, externalRoot, externalSelectionWitness, readExternalSelection, selectionAllows,
  type ExternalFactReader, type ExternalReadOptions, type ExternalSelection,
} from './external-selection.ts';

export {
  openCurrentExternalBlock, openPinnedExternalBlock, planExternalBlockWork, planExternalBlockRetirements,
  externalBlockPurposes, externalBlockWitness, parseExternalBlockSlotKey, externalBlockRetirementMatchesSlot,
  reconstructExternalFactPair, type ExternalBlockWitness, type ExternalBlockPurpose,
  type PlannedExternalBlockRetirement, type ExternalFactTransitionRow,
} from './external-blocks.ts';
export {
  consumeExternalBlockLink, externalBlockDeriver, externalBlockSlot, externalBlockWorkKey, externalBlockLinkEffect,
  verifyExternalBlockEdges,
} from './external-block-work.ts';
export {
  buildExternalInvalidationTarget, filterInvalidatedExternalTargets, externalRecordPurpose, externalRetainedPurposes,
  externalSelectionFromSnapshot, externalSelectionInvalidatesRecipient, externalSelectionInvalidatesSource,
  planExternalSelectionInvalidation, selectionAllows as externalRecipientAllowed,
} from './external-selection.ts';
export type {
  ExternalInvalidationSourceRow, ExternalInvalidationTarget, ExternalPreset, ExternalRetainedPreset,
  ExternalSelection, ExternalSelectionInvalidation, ExternalSelectionUseRetraction,
} from './external-selection.ts';
export type { ExternalSelectionWitness, ExternalRoot, ExternalCursor } from './external-values.ts';
export type { ExternalRefreshInput, ExternalRefreshTarget, ExternalObservation } from './external-observation.ts';
export {
  prepareExternalRefreshInput, externalResourceObservationId, externalResourceObservationType, UnchangedExternalSourceError,
} from './external-observation.ts';

export const refreshExternalSourceCommand = 'capture.refreshExternalSource';
export const revokeExternalSourceCommand = 'capture.revokeExternalSource';
export const setExternalPurposeCommand = 'capture.setExternalPurpose';

export class ExternalSelectionUnavailable extends Error {
  constructor() { super('外部选源不可用。'); }
}

export class ExternalSourceChanged extends Error {}
export class ExternalTemporaryFailure extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
export class ExternalSourceUnavailable extends Error {
  readonly status: number;
  readonly invalidated?: ({ readonly kind: 'selection' } | { readonly kind: 'resource'; readonly resourceId: string }) | undefined;
  constructor(status: number, message: string, invalidated?: { readonly kind: 'selection' } | { readonly kind: 'resource'; readonly resourceId: string }) {
    super(message);
    this.status = status;
    this.invalidated = invalidated;
  }
}

function matchesRoot(selection: ExternalSelection, source: SourceEnvelope): boolean {
  return selection.active && selection.remote !== 'mcp' && isExternalSourceData(source) &&
    source.sourceSelectionId === selection.id &&
    source.sourceRoot?.kind === selection.root.kind &&
    source.sourceRoot.id === selection.root.id &&
    (selection.root.kind !== 'page' || source.externalId === selection.root.id);
}

export function externalSourceRecipient(selection: ExternalSelection | null, purpose: string, recipientId: string) {
  return (fact: FactSnapshot): boolean => {
    if (!selection || fact.type !== captureSourceType || fact.ref.learner !== selection.learner ||
        !selectionAllows(selection, purpose, recipientId)) return false;
    const source = sourceEnvelope(fact.value);
    if (!matchesRoot(selection, source) || !source.sourceSelectionEpoch) return false;
    const use = selection.continuity?.find(entry => entry.id === recipientId && entry.purpose === purpose);
    if (!use) return false;
    const origin = BigInt(source.sourceSelectionEpoch);
    return origin >= BigInt(use.sinceEpoch) && origin <= BigInt(selection.selectionEpoch);
  };
}

export type SelectedExternalAccess = {
  readonly selectionRead: ExternalFactReader;
  readonly sourceRead: ExternalFactReader;
  readonly learner: LearnerId;
  readonly purpose: string;
  readonly recipientId: string;
  readonly checkSelection?: (selection: ExternalSelection, source: SourceEnvelope) => Promise<void>;
};

export async function openSelectedExternalSource(access: SelectedExternalAccess, id: FactId, options: ExternalReadOptions) {
  const requested = await access.sourceRead.fact(id, options);
  return authorizeExternalRead(access, id, options, requested);
}

async function authorizeExternalRead(
  access: SelectedExternalAccess, id: FactId, options: ExternalReadOptions, requested: FactSnapshot,
) {
  const current = options.mode === 'following' ? requested : await access.sourceRead.fact(id, { mode: 'following' });
  if (current.type !== captureSourceType || current.ref.learner !== access.learner || current.ref.id !== id)
    throw new ExternalSelectionUnavailable();
  const source = sourceEnvelope(current.value);
  if (!isExternalSourceData(source) || !source.sourceSelectionId) throw new ExternalSelectionUnavailable();
  const selection = await readExternalSelection(access.selectionRead, access.learner, source.sourceSelectionId, source.connectorId);
  const allowed = externalSourceRecipient(selection, access.purpose, access.recipientId);
  const check = (fact: FactSnapshot) => fact.ref.id === id && fact.purpose.includes(access.purpose) && allowed(fact);
  if (!selection || !check(current) || (options.mode === 'pinned' && (requested.ref.rev !== options.rev || !check(requested))))
    throw new ExternalSelectionUnavailable();
  await access.checkSelection?.(selection, source);
  return requested;
}

export function withSelectedExternalSources(access: SelectedExternalAccess): ExternalFactReader {
  return {
    async fact(id, options) {
      const requested = await access.sourceRead.fact(id, options);
      if (requested.type !== captureSourceType || !isExternalSourceData(sourceEnvelope(requested.value))) return requested;
      return authorizeExternalRead(access, id, options, requested);
    },
  };
}

export async function checkExternalAdmission(ctx: CommandContext, id: FactId, source: SourceEnvelope, purposes: readonly string[]) {
  if (!source.sourceSelectionId || !source.externalId) throw new Error('外部选源不可用。');
  const selection = await readExternalSelection(ctx.read, ctx.learner, source.sourceSelectionId, source.connectorId);
  if (!selection || !matchesRoot(selection, source) || selection.selectionEpoch !== source.sourceSelectionEpoch ||
      await externalSourceId(ctx.learner, selection.id, source.externalId, selection.selectionEpoch) !== id ||
      !purposes.every(use => externalRetainedPurposes(selection.preset).includes(use))) {
    throw new Error('外部选源或用途已变更。');
  }
}

export async function prepareExternalRevision(selection: ExternalSelection, resource: unknown, recordedAt: string, connectorId?: string) {
  externalRetainedPurposes(selection.preset);
  const witness = externalSelectionWitness(selection);
  const row = externalRecord(resource);
  if (row.dispatch !== undefined) {
    const dispatch = externalRecord(row.dispatch);
    const root = row.root !== undefined ? externalRoot(row.root) : selection.root;
    if (dispatch.learner !== witness.learner || dispatch.selectionId !== witness.selectionId ||
        dispatch.selectionEpoch !== witness.selectionEpoch || root.kind !== selection.root.kind ||
        root.id !== selection.root.id) throw new Error('外部拉取见证已变更。');
  }
  const projection = await externalSourceProjection(resource);
  if (selection.root.kind === 'page' && projection.externalId !== externalResourceId(selection.root.id)) {
    throw new Error('外部页面不在获准来源内。');
  }
  const resolvedConnector = connectorId ?? selection.connectorId;
  const envelope = {
    ...projection,
    kind: 'external' as const,
    ...(resolvedConnector ? { connectorId: resolvedConnector } : {}),
    sourceSelectionId: externalSelectionId(selection.id),
    sourceSelectionEpoch: selection.selectionEpoch,
    sourceRoot: selection.root,
    recordedAt: externalTimestamp(recordedAt),
    retentionPolicy: 'retained' as const,
    originals: [],
  };
  sourceEnvelope(envelope);
  return envelope;
}

export async function prepareExternalIngest(selection: ExternalSelection, resource: unknown, recordedAt: string, connectorId?: string) {
  const purpose = externalRetainedPurposes(selection.preset);
  const envelope = await prepareExternalRevision(selection, resource, recordedAt, connectorId);
  const id = await externalSourceId(selection.learner, selection.id, envelope.externalId, selection.selectionEpoch);
  return { id, envelope, purpose };
}

export function externalSourceTarget(input: unknown) {
  const { id, expectedRev, accessEpoch, selectionId } = externalRecord(input);
  if (typeof id !== 'string' || typeof expectedRev !== 'number' || !Number.isSafeInteger(expectedRev) || expectedRev < 1 ||
      typeof accessEpoch !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(accessEpoch)) throw new Error('外部原件见证无效。');
  return { id: factId(id), expectedRev: expectedRev as Revision, accessEpoch, selectionId: externalSelectionId(selectionId) };
}

export async function readExternalSourceTarget(ctx: CommandContext, target: ReturnType<typeof externalSourceTarget>) {
  const current = await ctx.read.fact(target.id, { mode: 'following' });
  if (current.type !== captureSourceType || current.ref.rev !== target.expectedRev || current.accessEpoch !== target.accessEpoch) {
    throw new Error('外部原件版本或授权已变更。');
  }
  const source = sourceEnvelope(current.value);
  if (!isExternalSourceData(source) || source.sourceSelectionId !== target.selectionId) throw new Error('外部授权来源已变更。');
  return { current, source };
}

export { externalRevisionDiff };

export function externalRefreshHasChanges(previous: SourceEnvelope, next: SourceEnvelope): boolean {
  const diff = externalRevisionDiff(previous, next);
  return previous.unit.title !== next.unit.title || Object.values(diff).some(ids => ids.length > 0);
}

export async function readActiveExternalSelectionSummary(
  tx: { readonly learner: LearnerId; query<Row>(sql: string, params: readonly (string | number | null)[]): Promise<{ readonly rows: readonly Row[] }> },
  selectionRead: ExternalFactReader,
  openSource: (id: FactId) => Promise<FactSnapshot | undefined>,
  selectionId: string,
) {
  const selection = await readExternalSelection(selectionRead, tx.learner, selectionId);
  if (!selection?.active) return undefined;
  const { rows } = await tx.query<{ id: string }>(
    `SELECT f.id FROM facts f JOIN fact_revs r ON (f.learner_id,f.id,f.current_rev)=(r.learner_id,r.fact_id,r.rev)
     WHERE f.learner_id=$1 AND f.type=$2 AND f.retracted_rev IS NULL
       AND (r.data ? 'sourceSelectionId' OR r.data ? 'connectorId')
       AND r.data->>'sourceSelectionId'=$3 AND r.data->>'sourceSelectionEpoch'=$4`,
    [tx.learner, captureSourceType, selection.id, selection.selectionEpoch],
  );
  let sourceCount = 0;
  for (const row of rows) if (await openSource(factId(row.id))) sourceCount += 1;
  return {
    title: `外部选源 · ${selection.id}`,
    summary: `已授权 ${sourceCount} 份同步来源（代次 ${selection.selectionEpoch}）`,
    sourceCount,
  };
}
