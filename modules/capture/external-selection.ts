import { factId, FactNotFoundError, type CommandContext, type FactId, type FactSnapshot, type LearnerId, type ReadContext } from '@mangekyo/kernel';
import { externalHash, externalRecord, externalResourceId, externalSelectionId, type ExternalRoot, type ExternalSelectionWitness } from './external-values.ts';

export const externalSelectionType = 'capture.externalSelection';
export const grantExternalSelectionCommand = 'capture.grantExternalSelection';
export const revokeExternalSelectionCommand = 'capture.revokeExternalSelection';
export type ExternalRetainedPreset = 'storage' | 'learning';
export type ExternalPreset = ExternalRetainedPreset | 'turn-only' | 'temporary';
export type ExternalRecipientUse = { readonly id: string; readonly purpose: string };
type SelectionSettings = {
  id: string;
  connectorId?: string;
  root: ExternalRoot;
  preset: ExternalPreset;
  recipients: ExternalRecipientUse[];
  remote?: string;
};
type ContinuousUse = ExternalRecipientUse & { sinceEpoch: string };
export type ExternalSelection = SelectionSettings & {
  active: boolean;
  selectionEpoch: string;
  learner: LearnerId;
  continuity: readonly ContinuousUse[];
};
export type ExternalReadOptions = Parameters<ReadContext['fact']>[1];
export type ExternalFactReader = { fact(id: FactId, options: ExternalReadOptions): Promise<FactSnapshot> };

export function externalRetainedPurposes(preset: ExternalPreset = 'storage'): readonly string[] {
  switch (preset) {
    case 'storage': return ['storage'];
    case 'learning': return ['storage', 'learning', 'teaching', 'background-research'];
    default: throw new Error('该外部来源用途不能保存为长期原件。');
  }
}

function onlyFields(row: Record<string, unknown>, fields: readonly string[]) {
  if (Object.keys(row).some(key => !fields.includes(key))) throw new Error('外部选源包含未知字段。');
}

export function externalRoot(input: unknown): ExternalRoot {
  const root = externalRecord(input);
  onlyFields(root, ['kind', 'id']);
  if (typeof root.kind !== 'string' || !root.kind.trim() || root.kind.length > 64) {
    throw new Error('请选择有效的外部来源根类型。');
  }
  return { kind: root.kind.trim(), id: externalResourceId(root.id) };
}

export function externalEpoch(value: unknown): string {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) throw new Error('选源代次无效。');
  return value;
}

function recipientUse(input: unknown): ExternalRecipientUse {
  const pair = externalRecord(input);
  onlyFields(pair, ['id', 'purpose']);
  const { id, purpose } = pair;
  if (typeof id !== 'string' || !id.trim() || id !== id.trim() || id.length > 256 ||
      typeof purpose !== 'string' || !purpose) throw new Error('外部来源接收方或用途无效。');
  return { id, purpose };
}

function parseConnectorId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^[a-z0-9_-]{1,64}$/.test(value)) throw new Error('连接器标识无效。');
  return value;
}

function settings(row: Record<string, unknown>): SelectionSettings {
  const { preset, recipients, remote } = row;
  if (preset !== 'storage' && preset !== 'learning' && preset !== 'turn-only' && preset !== 'temporary')
    throw new Error('请选择外部来源用途。');
  const permitted = preset === 'turn-only' || preset === 'temporary'
    ? ['turn-answer', 'turn-tool'] : externalRetainedPurposes(preset).filter(purpose => purpose !== 'storage');
  if (!Array.isArray(recipients)) throw new Error('请显式指定接收方。');
  const uses = recipients.map(recipientUse);
  if (uses.some(use => !permitted.includes(use.purpose))) throw new Error('该用途不属于所选预设。');
  if (new Set(uses.map(use => JSON.stringify([use.id, use.purpose]))).size !== uses.length)
    throw new Error('外部来源接收方与用途重复。');
  const root = externalRoot(row.root);
  if (remote !== undefined && (remote !== 'mcp' || root.kind !== 'page' || preset !== 'storage' || uses.length))
    throw new Error('MCP 模式只支持本人核实单页的访问。');
  const connectorId = parseConnectorId(row.connectorId);
  return {
    id: externalSelectionId(row.selectionId),
    ...(connectorId ? { connectorId } : {}),
    root,
    preset,
    recipients: uses,
    ...(remote === 'mcp' ? { remote } : {}),
  };
}

export function selectionValue(input: unknown): SelectionSettings & { active: boolean; continuity?: ContinuousUse[] } {
  const row = externalRecord(input);
  if (typeof row.active !== 'boolean') throw new Error('选源状态无效。');
  const value = { ...settings({ ...row, selectionId: row.id }), active: row.active };
  if (row.continuity === undefined) return value;
  if (!Array.isArray(row.continuity)) throw new Error('选源连续授权记录无效。');
  const continuity = row.continuity.map(entry => {
    const { id, purpose, sinceEpoch } = externalRecord(entry);
    return { ...recipientUse({ id, purpose }), sinceEpoch: externalEpoch(sinceEpoch) };
  });
  return { ...value, continuity };
}

function retainedUses(value: SelectionSettings & { active: boolean }, learner: LearnerId): ExternalRecipientUse[] {
  if (!value.active || (value.preset !== 'learning' && value.preset !== 'storage')) return [];
  return [{ id: learner, purpose: 'storage' }, ...value.recipients];
}

function nextContinuity(value: SelectionSettings & { active: boolean }, learner: LearnerId,
  epoch: string, previous?: ExternalSelection) {
  const sameRoot = previous?.active && previous.root.kind === value.root.kind && previous.root.id === value.root.id;
  return retainedUses(value, learner).map(use => {
    const existing = sameRoot && previous.continuity.find(entry => entry.id === use.id && entry.purpose === use.purpose);
    return { ...use, sinceEpoch: existing ? existing.sinceEpoch : epoch };
  });
}

export async function externalSelectionFactId(learner: LearnerId, selectionId: string, selectionType = externalSelectionType) {
  const hash = await externalHash(JSON.stringify([selectionType, learner, externalSelectionId(selectionId)]));
  return factId(hash.slice(0, 26).toUpperCase());
}

export function externalSelectionFromSnapshot(snapshot: FactSnapshot): ExternalSelection {
  if (snapshot.type !== externalSelectionType && !snapshot.type.endsWith('Selection')) {
    throw new Error('选源记录不匹配。');
  }
  const value = selectionValue(snapshot.value);
  const selectionEpoch = String(snapshot.ref.rev);
  const continuity = value.continuity ?? nextContinuity(value, snapshot.ref.learner, selectionEpoch);
  if (continuity.some(use => use.sinceEpoch === '0' || BigInt(use.sinceEpoch) > BigInt(selectionEpoch)))
    throw new Error('选源连续授权代次无效。');
  return { ...value, learner: snapshot.ref.learner, selectionEpoch, continuity };
}

export async function readExternalSelectionRecord(
  read: ExternalFactReader,
  learner: LearnerId,
  selectionId: string,
  connectorId?: string,
  legacyFactId?: FactId,
): Promise<{ readonly id: FactId; readonly type: string; readonly selection: ExternalSelection } | null> {
  const candidates = new Set<FactId>([await externalSelectionFactId(learner, selectionId)]);
  if (legacyFactId) candidates.add(legacyFactId);
  if (connectorId) candidates.add(await externalSelectionFactId(learner, selectionId, `capture.${connectorId}Selection`));
  for (const id of candidates) {
    let snapshot: FactSnapshot;
    try { snapshot = await read.fact(id, { mode: 'following' }); }
    catch (error) { if (error instanceof FactNotFoundError) continue; throw error; }
    if (snapshot.ref.learner !== learner || snapshot.ref.id !== id) throw new Error('选源记录不匹配。');
    const selection = externalSelectionFromSnapshot(snapshot);
    if (selection.id !== selectionId) throw new Error('选源记录不匹配。');
    return { id, type: snapshot.type, selection };
  }
  return null;
}

export async function readExternalSelection(
  read: ExternalFactReader,
  learner: LearnerId,
  selectionId: string,
  connectorId?: string,
  legacyFactId?: FactId,
): Promise<ExternalSelection | null> {
  return (await readExternalSelectionRecord(read, learner, selectionId, connectorId, legacyFactId))?.selection ?? null;
}

function parseSelectionFactId(value: unknown): FactId | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) throw new Error('选源记录标识无效。');
  return factId(value);
}

function changeTarget(row: Record<string, unknown>) {
  const connectorId = parseConnectorId(row.connectorId);
  const selectionFactId = parseSelectionFactId(row.selectionFactId);
  return {
    selectionId: externalSelectionId(row.selectionId),
    expectedEpoch: externalEpoch(row.expectedEpoch),
    ...(connectorId ? { connectorId } : {}),
    ...(selectionFactId ? { selectionFactId } : {}),
  };
}

export function selectionChange(input: unknown) {
  const row = externalRecord(input);
  onlyFields(row, ['selectionId', 'expectedEpoch', 'recipient', 'connectorId', 'selectionFactId']);
  return { ...changeTarget(row), ...(row.recipient === undefined ? {} : { recipient: recipientUse(row.recipient) }) };
}

export function selectionGrant(input: unknown) {
  const row = externalRecord(input);
  onlyFields(row, ['selectionId', 'expectedEpoch', 'root', 'preset', 'recipients', 'remote', 'connectorId', 'selectionFactId']);
  return { ...changeTarget(row), settings: settings(row) };
}

export async function changeExternalSelection(ctx: CommandContext, target: ReturnType<typeof selectionChange>, grant?: SelectionSettings) {
  const found = await readExternalSelectionRecord(ctx.read, ctx.learner, target.selectionId, target.connectorId, target.selectionFactId);
  const current = found?.selection ?? null;
  if ((current?.selectionEpoch ?? '0') !== target.expectedEpoch) throw new Error('选源代次已变更。');
  if (current && grant && current.remote !== grant.remote) throw new Error('外部选源不能更改连接方式。');
  const id = found?.id ?? await externalSelectionFactId(ctx.learner, target.selectionId);
  if (!current) {
    if (!grant) throw new Error('找不到选源。');
    const data = { ...grant, active: true };
    return [{ kind: 'create' as const, id, factType: externalSelectionType, purpose: ['storage'],
      data: { ...data, continuity: nextContinuity(data, ctx.learner, '1') } }];
  }
  if (!current.active && !grant) return [];
  let data: SelectionSettings & { active: boolean };
  if (grant) {
    data = { ...grant, active: true };
  } else if (target.recipient) {
    const excluded = target.recipient;
    const recipients = current.recipients.filter(use => use.id !== excluded.id || use.purpose !== excluded.purpose);
    if (recipients.length === current.recipients.length) throw new Error('找不到选定的接收方与用途。');
    data = {
      id: current.id, ...(current.connectorId ? { connectorId: current.connectorId } : {}),
      root: current.root, preset: current.preset, recipients, active: true,
      ...(current.remote ? { remote: current.remote } : {}),
    };
  } else {
    data = {
      id: current.id, ...(current.connectorId ? { connectorId: current.connectorId } : {}),
      root: current.root, preset: current.preset, recipients: [], active: false,
      ...(current.remote ? { remote: current.remote } : {}),
    };
  }
  const expectedRev = Number(current.selectionEpoch) as FactSnapshot['ref']['rev'];
  const continuity = nextContinuity(data, ctx.learner, String(expectedRev + 1), current);
  return [{ kind: 'correct' as const, id, expectedRev, data: { ...data, continuity } }];
}

export function selectionAllows(selection: ExternalSelection | null, purpose: string, recipientId: string): boolean {
  if (!selection?.active) return false;
  if (purpose === 'storage') return recipientId === selection.learner &&
    (selection.preset === 'learning' || selection.preset === 'storage');
  return selection.recipients.some(use => use.id === recipientId && use.purpose === purpose);
}

export type ExternalSelectionUseRetraction = {
  readonly recipientId: string;
  readonly purpose: string;
  readonly sinceEpoch: string;
  readonly untilEpoch: string;
};

export type ExternalSelectionInvalidation = {
  readonly learner: LearnerId;
  readonly selectionId: string;
  readonly previousEpoch: string;
  readonly selectionEpoch: string;
  readonly previousRoot: ExternalRoot;
  readonly root: ExternalRoot;
  readonly rootChanged: boolean;
  readonly retractedResourceIds: readonly string[];
  readonly retracted: readonly ExternalSelectionUseRetraction[];
  readonly continued: readonly ExternalRecipientUse[];
};

export function planExternalSelectionInvalidation(
  previous: ExternalSelection, current: ExternalSelection,
): ExternalSelectionInvalidation {
  const prevEpoch = externalEpoch(previous.selectionEpoch);
  const currEpoch = externalEpoch(current.selectionEpoch);
  if (prevEpoch === '0' || previous.id !== current.id || previous.learner !== current.learner ||
      currEpoch !== String(BigInt(prevEpoch) + 1n)) {
    throw new Error('选源失效计划需要同一授权的连续修订。');
  }
  const sameRoot = previous.root.kind === current.root.kind && previous.root.id === current.root.id;
  const before = new Map(previous.continuity.map(use => [JSON.stringify([use.id, use.purpose]), use]));
  const after = current.active && sameRoot
    ? new Map(current.continuity.map(use => [JSON.stringify([use.id, use.purpose]), use]))
    : new Map<string, ContinuousUse>();
  const continued: ExternalRecipientUse[] = [];
  const retracted: ExternalSelectionUseRetraction[] = [];
  for (const [key, prevUse] of before.entries()) {
    const nextUse = after.get(key);
    if (nextUse && nextUse.sinceEpoch === prevUse.sinceEpoch) {
      continued.push({ id: nextUse.id, purpose: nextUse.purpose });
    } else {
      retracted.push({ recipientId: prevUse.id, purpose: prevUse.purpose, sinceEpoch: prevUse.sinceEpoch, untilEpoch: currEpoch });
    }
  }
  const retractedResourceIds = previous.root.kind === 'page' && (!sameRoot || retracted.length > 0) ? [previous.root.id] : [];
  return {
    learner: current.learner, selectionId: current.id, previousEpoch: prevEpoch, selectionEpoch: currEpoch,
    previousRoot: previous.root, root: current.root, rootChanged: !sameRoot, retractedResourceIds, retracted, continued,
  };
}

export type ExternalInvalidationSourceRow = {
  readonly id: string;
  readonly sourceSelectionId?: string | null | undefined;
  readonly sourceSelectionEpoch?: string | null | undefined;
  readonly externalId?: string | null | undefined;
};

export type ExternalInvalidationTarget = {
  readonly sourceIds: readonly string[];
  readonly purpose?: string | undefined;
  readonly recipientId?: string | undefined;
  readonly blockWork?: boolean | undefined;
};

export function externalSelectionInvalidatesSource(
  invalidation: ExternalSelectionInvalidation,
  source: ExternalInvalidationSourceRow,
): readonly ExternalSelectionUseRetraction[] {
  if (!invalidation.retracted.length || source.sourceSelectionId !== invalidation.selectionId || !source.sourceSelectionEpoch) return [];
  if (invalidation.retractedResourceIds.length > 0 && (!source.externalId || !invalidation.retractedResourceIds.includes(source.externalId))) return [];
  const origin = BigInt(source.sourceSelectionEpoch);
  return invalidation.retracted.filter(use => origin >= BigInt(use.sinceEpoch) && origin < BigInt(use.untilEpoch));
}

export function externalSelectionInvalidatesRecipient(
  invalidation: ExternalSelectionInvalidation,
  retractions: readonly ExternalSelectionUseRetraction[],
  target: Pick<ExternalInvalidationTarget, 'purpose' | 'recipientId' | 'blockWork'>,
): boolean {
  if (!retractions.length) return false;
  const { purpose, recipientId, blockWork } = target;
  if (purpose && recipientId) return retractions.some(use => use.purpose === purpose && use.recipientId === recipientId);
  if (purpose) return retractions.some(use => use.purpose === purpose);
  if (recipientId) return retractions.some(use => use.recipientId === recipientId);
  if (blockWork) {
    return invalidation.rootChanged || !invalidation.continued.some(use =>
      use.purpose === 'learning' || use.purpose === 'teaching' || use.purpose === 'background-research');
  }
  return invalidation.rootChanged || invalidation.continued.length === 0;
}

export function filterInvalidatedExternalTargets<Target extends ExternalInvalidationTarget>(
  invalidation: ExternalSelectionInvalidation,
  sources: readonly ExternalInvalidationSourceRow[],
  targets: readonly Target[],
): Target[] {
  const retractedBySource = new Map<string, readonly ExternalSelectionUseRetraction[]>();
  for (const source of sources) {
    const retractions = externalSelectionInvalidatesSource(invalidation, source);
    if (retractions.length) retractedBySource.set(source.id, retractions);
  }
  if (!retractedBySource.size) return [];
  return targets.filter(target => target.sourceIds.some(sourceId => {
    const retractions = retractedBySource.get(sourceId);
    return retractions ? externalSelectionInvalidatesRecipient(invalidation, retractions, target) : false;
  }));
}

const jsonObject = (value: unknown): Record<string, unknown> | undefined => {
  if (typeof value === 'string') {
    try { return jsonObject(JSON.parse(value)); } catch { return undefined; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
};

export function externalRecordPurpose(manifest: unknown, ...scopes: unknown[]): string | undefined {
  for (const raw of [manifest, ...scopes]) {
    const purpose = jsonObject(raw)?.purpose;
    if (typeof purpose === 'string' && purpose) return purpose;
  }
  return undefined;
}

export function buildExternalInvalidationTarget<Row extends {
  readonly id: string;
  readonly slotType: string;
  readonly slotKey: string;
  readonly scopeKeys?: unknown;
  readonly slotScopeKeys?: unknown;
  readonly manifest?: unknown;
}>(
  row: Row,
  options: { readonly blockSlotType: string; readonly blockSourceId?: string | undefined; readonly fallbackRecipientId?: string | undefined },
): Row & ExternalInvalidationTarget {
  const manifest = jsonObject(row.manifest);
  const scopeKeys = jsonObject(row.scopeKeys);
  const slotScope = jsonObject(row.slotScopeKeys);
  const sourceIds = new Set<string>();
  if (Array.isArray(manifest?.inputs)) {
    for (const entry of manifest.inputs) {
      if (entry && typeof entry === 'object' && (entry as { kind?: unknown }).kind === 'fact' &&
          typeof (entry as { id?: unknown }).id === 'string') sourceIds.add((entry as { id: string }).id);
    }
  }
  if (options.blockSourceId) sourceIds.add(options.blockSourceId);
  const recipientId = (typeof scopeKeys?.recipientId === 'string' ? scopeKeys.recipientId : undefined)
    ?? (typeof slotScope?.recipientId === 'string' ? slotScope.recipientId : undefined)
    ?? options.fallbackRecipientId;
  return {
    ...row,
    sourceIds: [...sourceIds],
    purpose: externalRecordPurpose(manifest, scopeKeys, slotScope),
    recipientId,
    blockWork: row.slotType === options.blockSlotType,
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
  presets: ReturnType<typeof buildExternalPresets>,
  settings: { readonly preset: string; readonly recipients: readonly ExternalRecipientUse[] },
): { readonly status: 400 | 422; readonly message: string } | null {
  const preset = presets.find(p => p.id === settings.preset)!;
  if (!preset.available) return { status: 422, message: preset.reason };
  if (settings.recipients.some(use => !preset.allowedRecipients.some(r => r.id === use.id && r.purpose === use.purpose)))
    return { status: 400, message: '接收人或用途未在此宿主启用。' };
  return null;
}
