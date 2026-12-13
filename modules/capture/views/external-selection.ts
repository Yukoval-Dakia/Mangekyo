import { factId, FactNotFoundError, isRecord, type FactId, type FactSnapshot, type LearnerId, type ReadContext } from '@mangekyo/kernel';
import { captureEpoch, compact, onlyKeys, opt, sha256FactId } from './parse.ts';
import { externalRecord, externalSelectionId, type ExternalRoot, type ExternalSelectionWitness } from './external-values.ts';
import {
  type ContinuousUse, type ExternalRecipientUse, type SelectionSettings,
  parseConnectorId, recipientUse, selectionUses, selectionValue, settings,
} from '../facts/external/selection.ts';

export const externalSelectionType = 'capture.externalSelection';
export const grantExternalSelectionCommand = 'capture.grantExternalSelection';
export const revokeExternalSelectionCommand = 'capture.revokeExternalSelection';

export type ExternalSelection = SelectionSettings & { active: boolean; selectionEpoch: string; learner: LearnerId; continuity: readonly ContinuousUse[] };
export type ExternalReadOptions = Parameters<ReadContext['fact']>[1];
export type ExternalFactReader = { fact(id: FactId, options: ExternalReadOptions): Promise<FactSnapshot> };

export const externalEpoch = (value: unknown): string => captureEpoch(value, '选源代次无效。');

export const externalSelectionFactId = (learner: LearnerId, selectionId: string, selectionType = externalSelectionType) =>
  sha256FactId([selectionType, learner, externalSelectionId(selectionId)]);

export function externalSelectionFromSnapshot(snapshot: FactSnapshot): ExternalSelection {
  if (snapshot.type !== externalSelectionType && !snapshot.type.endsWith('Selection')) throw new Error('选源记录不匹配。');
  const value = selectionValue(snapshot.value);
  const selectionEpoch = String(snapshot.ref.rev);
  const continuity = value.continuity ?? selectionUses(value, snapshot.ref.learner).map(use => ({ ...use, sinceEpoch: selectionEpoch }));
  if (continuity.some(use => use.sinceEpoch === '0' || BigInt(use.sinceEpoch) > BigInt(selectionEpoch))) {
    throw new Error('选源连续授权代次无效。');
  }
  return { ...value, learner: snapshot.ref.learner, selectionEpoch, continuity };
}

export async function readExternalSelectionRecord(
  read: ExternalFactReader, learner: LearnerId, selectionId: string, connectorId?: string | readonly string[], legacyFactId?: FactId,
): Promise<{ readonly id: FactId; readonly type: string; readonly selection: ExternalSelection } | null> {
  const candidates = new Set<FactId>([await externalSelectionFactId(learner, selectionId)]);
  if (legacyFactId) candidates.add(legacyFactId);
  const connectors = typeof connectorId === 'string' ? [connectorId] : connectorId ?? [];
  for (const id of connectors) if (id) candidates.add(await externalSelectionFactId(learner, selectionId, `capture.${id}Selection`));
  for (const id of candidates) {
    let snapshot: FactSnapshot;
    try { snapshot = await read.fact(id, { mode: 'following' }); }
    catch (error) {
      if (error instanceof FactNotFoundError) continue;
      throw error;
    }
    if (snapshot.ref.learner !== learner || snapshot.ref.id !== id) throw new Error('选源记录不匹配。');
    const selection = externalSelectionFromSnapshot(snapshot);
    if (selection.id !== selectionId) throw new Error('选源记录不匹配。');
    return { id, type: snapshot.type, selection };
  }
  return null;
}

export async function readExternalSelection(
  read: ExternalFactReader, learner: LearnerId, selectionId: string, connectorId?: string, legacyFactId?: FactId,
): Promise<ExternalSelection | null> {
  return (await readExternalSelectionRecord(read, learner, selectionId, connectorId, legacyFactId))?.selection ?? null;
}

function changeTarget(row: Record<string, unknown>) {
  const selectionFactId = opt(row.selectionFactId, value => {
    if (typeof value !== 'string' || !value.trim()) throw new Error('选源记录标识无效。');
    return factId(value);
  });
  return compact({
    selectionId: externalSelectionId(row.selectionId), expectedEpoch: externalEpoch(row.expectedEpoch),
    connectorId: parseConnectorId(row.connectorId), selectionFactId,
  });
}

export function selectionChange(input: unknown) {
  const row = externalRecord(input);
  onlyKeys(row, ['selectionId', 'expectedEpoch', 'recipient', 'connectorId', 'selectionFactId'], '外部选源包含未知字段。');
  return compact({ ...changeTarget(row), recipient: opt(row.recipient, recipientUse) });
}

export function selectionGrant(input: unknown) {
  const row = externalRecord(input);
  onlyKeys(row, ['selectionId', 'expectedEpoch', 'root', 'preset', 'recipients', 'remote', 'connectorId', 'selectionFactId'], '外部选源包含未知字段。');
  return { ...changeTarget(row), settings: settings(row) };
}

export function selectionAllows(selection: ExternalSelection | null, purpose: string, recipientId: string): boolean {
  if (!selection?.active) return false;
  if (purpose === 'storage') return recipientId === selection.learner && (selection.preset === 'learning' || selection.preset === 'storage');
  return selection.recipients.some(use => use.id === recipientId && use.purpose === purpose);
}

type ExternalSelectionUseRetraction = { readonly recipientId: string; readonly purpose: string; readonly sinceEpoch: string; readonly untilEpoch: string };
type ExternalSelectionInvalidation = {
  readonly learner: LearnerId; readonly selectionId: string; readonly previousEpoch: string; readonly selectionEpoch: string;
  readonly previousRoot: ExternalRoot; readonly root: ExternalRoot; readonly rootChanged: boolean;
  readonly retractedResourceIds: readonly string[]; readonly retracted: readonly ExternalSelectionUseRetraction[]; readonly continued: readonly ExternalRecipientUse[];
};

export function planExternalSelectionInvalidation(previous: ExternalSelection, current: ExternalSelection): ExternalSelectionInvalidation {
  const prevEpoch = externalEpoch(previous.selectionEpoch);
  const currEpoch = externalEpoch(current.selectionEpoch);
  if (prevEpoch === '0' || previous.id !== current.id || previous.learner !== current.learner || currEpoch !== String(BigInt(prevEpoch) + 1n)) {
    throw new Error('选源失效计划需要同一授权的连续修订。');
  }
  const sameRoot = previous.root.kind === current.root.kind && previous.root.id === current.root.id;
  const toMap = (uses: readonly ContinuousUse[]) => new Map(uses.map(use => [JSON.stringify([use.id, use.purpose]), use]));
  const before = toMap(previous.continuity);
  const after = current.active && sameRoot ? toMap(current.continuity) : new Map<string, ContinuousUse>();
  const continued: ExternalRecipientUse[] = [];
  const retracted: ExternalSelectionUseRetraction[] = [];
  for (const [key, prevUse] of before) {
    const nextUse = after.get(key);
    if (nextUse && nextUse.sinceEpoch === prevUse.sinceEpoch) continued.push({ id: nextUse.id, purpose: nextUse.purpose });
    else retracted.push({ recipientId: prevUse.id, purpose: prevUse.purpose, sinceEpoch: prevUse.sinceEpoch, untilEpoch: currEpoch });
  }
  const retractedResourceIds = previous.root.kind === 'page' && (!sameRoot || retracted.length > 0) ? [previous.root.id] : [];
  return {
    learner: current.learner, selectionId: current.id, previousEpoch: prevEpoch, selectionEpoch: currEpoch,
    previousRoot: previous.root, root: current.root, rootChanged: !sameRoot, retractedResourceIds, retracted, continued,
  };
}

export type ExternalInvalidationSourceRow = {
  readonly id: string; readonly sourceSelectionId?: string | null | undefined;
  readonly sourceSelectionEpoch?: string | null | undefined; readonly externalId?: string | null | undefined;
};
type ExternalInvalidationTarget = {
  readonly sourceIds: readonly string[]; readonly purpose?: string | undefined;
  readonly recipientId?: string | undefined; readonly blockWork?: boolean | undefined;
};

function invalidatesSource(invalidation: ExternalSelectionInvalidation, source: ExternalInvalidationSourceRow): readonly ExternalSelectionUseRetraction[] {
  if (!invalidation.retracted.length || source.sourceSelectionId !== invalidation.selectionId || !source.sourceSelectionEpoch) return [];
  if (invalidation.retractedResourceIds.length > 0 && (!source.externalId || !invalidation.retractedResourceIds.includes(source.externalId))) return [];
  const origin = BigInt(source.sourceSelectionEpoch);
  return invalidation.retracted.filter(use => origin >= BigInt(use.sinceEpoch) && origin < BigInt(use.untilEpoch));
}

function invalidatesRecipient(
  invalidation: ExternalSelectionInvalidation, retractions: readonly ExternalSelectionUseRetraction[],
  { purpose, recipientId, blockWork }: Pick<ExternalInvalidationTarget, 'purpose' | 'recipientId' | 'blockWork'>,
): boolean {
  if (!retractions.length) return false;
  if (purpose || recipientId) {
    return retractions.some(use => (!purpose || use.purpose === purpose) && (!recipientId || use.recipientId === recipientId));
  }
  if (blockWork) {
    return invalidation.rootChanged || !invalidation.continued.some(use =>
      use.purpose === 'learning' || use.purpose === 'teaching' || use.purpose === 'background-research');
  }
  return invalidation.rootChanged || invalidation.continued.length === 0;
}

export function filterInvalidatedExternalTargets<Target extends ExternalInvalidationTarget>(
  invalidation: ExternalSelectionInvalidation, sources: readonly ExternalInvalidationSourceRow[], targets: readonly Target[],
): Target[] {
  const retractedBySource = new Map<string, readonly ExternalSelectionUseRetraction[]>();
  for (const source of sources) {
    const retractions = invalidatesSource(invalidation, source);
    if (retractions.length) retractedBySource.set(source.id, retractions);
  }
  if (!retractedBySource.size) return [];
  return targets.filter(target => target.sourceIds.some(sourceId => {
    const retractions = retractedBySource.get(sourceId);
    return retractions ? invalidatesRecipient(invalidation, retractions, target) : false;
  }));
}

function jsonObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try { return jsonObject(JSON.parse(value)); }
    catch { return undefined; }
  }
  return isRecord(value) ? value : undefined;
}

export function externalRecordPurpose(manifest: unknown, ...scopes: unknown[]): string | undefined {
  for (const raw of [manifest, ...scopes]) {
    const purpose = jsonObject(raw)?.purpose;
    if (typeof purpose === 'string' && purpose) return purpose;
  }
  return undefined;
}

export function buildExternalInvalidationTarget<Row extends {
  readonly id: string; readonly slotType: string; readonly slotKey: string;
  readonly scopeKeys?: unknown; readonly slotScopeKeys?: unknown; readonly manifest?: unknown;
}>(
  row: Row, options: { readonly blockSlotType: string; readonly blockSourceId?: string | undefined; readonly fallbackRecipientId?: string | undefined },
): Row & ExternalInvalidationTarget {
  const manifest = jsonObject(row.manifest);
  const scopeKeys = jsonObject(row.scopeKeys);
  const slotScope = jsonObject(row.slotScopeKeys);
  const sourceIds = new Set<string>(options.blockSourceId ? [options.blockSourceId] : []);
  if (Array.isArray(manifest?.inputs)) {
    for (const entry of manifest.inputs) {
      if (isRecord(entry) && entry.kind === 'fact' && typeof entry.id === 'string') sourceIds.add(entry.id);
    }
  }
  const recipientId = (typeof scopeKeys?.recipientId === 'string' ? scopeKeys.recipientId : undefined)
    ?? (typeof slotScope?.recipientId === 'string' ? slotScope.recipientId : undefined) ?? options.fallbackRecipientId;
  return {
    ...row, sourceIds: [...sourceIds], purpose: externalRecordPurpose(manifest, scopeKeys, slotScope),
    recipientId, blockWork: row.slotType === options.blockSlotType,
  };
}

export function externalSelectionWitness(selection: ExternalSelection): ExternalSelectionWitness {
  if (!selection.active) throw new Error('外部选源不可用。');
  return { learner: selection.learner, selectionId: selection.id, selectionEpoch: selection.selectionEpoch };
}

export const externalLearningReader = { id: 'studio:learning-reader', purpose: 'learning', label: '本机学习阅读器' } as const;

export function buildExternalPresets(teachingRecipients: readonly { readonly id: string; readonly purpose: string; readonly label: string }[]) {
  return [
    { id: 'storage', available: true, allowedRecipients: [] },
    { id: 'learning', available: true, allowedRecipients: [externalLearningReader, ...teachingRecipients] },
    { id: 'turn-only', available: false, allowedRecipients: [], reason: '当前会话尚无能复验本轮接收人和留存策略的出口。' },
    { id: 'temporary', available: false, allowedRecipients: [], reason: '临时材料尚无独立密钥、到期销毁和接收人复核出口。' },
  ] as const;
}

export function checkExternalPresetGrant(
  presets: ReturnType<typeof buildExternalPresets>, settings: { readonly preset: string; readonly recipients: readonly ExternalRecipientUse[] },
): { readonly reason: 'unavailable' | 'recipient'; readonly message: string } | null {
  const preset = presets.find(p => p.id === settings.preset)!;
  if (!preset.available) return { reason: 'unavailable', message: preset.reason };
  if (settings.recipients.some(use => !preset.allowedRecipients.some(r => r.id === use.id && r.purpose === use.purpose))) {
    return { reason: 'recipient', message: '接收人或用途未在此宿主启用。' };
  }
  return null;
}
