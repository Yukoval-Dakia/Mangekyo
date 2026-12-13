import type { LearnerId } from '@mangekyo/kernel';
import { assertUnique, captureChoice, captureEpoch, compact, onlyKeys } from '../../views/parse.ts';
import { externalRecord, externalResourceId, externalSelectionId, type ExternalRoot } from '../../views/external-values.ts';

const externalPresets = ['storage', 'learning', 'turn-only', 'temporary'] as const;
type ExternalPreset = (typeof externalPresets)[number];
export type ExternalRecipientUse = { readonly id: string; readonly purpose: string };
export type SelectionSettings = {
  id: string; connectorId?: string; root: ExternalRoot; preset: ExternalPreset;
  recipients: ExternalRecipientUse[]; remote?: string;
};
export type ContinuousUse = ExternalRecipientUse & { sinceEpoch: string };

export function externalRetainedPurposes(preset: ExternalPreset = 'storage'): readonly string[] {
  if (preset === 'storage') return ['storage'];
  if (preset === 'learning') return ['storage', 'learning', 'teaching', 'background-research'];
  throw new Error('该外部来源用途不能保存为长期原件。');
}

export function externalRoot(input: unknown): ExternalRoot {
  const root = externalRecord(input);
  onlyKeys(root, ['kind', 'id'], '外部选源包含未知字段。');
  if (typeof root.kind !== 'string' || !root.kind.trim() || root.kind.length > 64) throw new Error('请选择有效的外部来源根类型。');
  return { kind: root.kind.trim(), id: externalResourceId(root.id) };
}

export function recipientUse(input: unknown): ExternalRecipientUse {
  const pair = externalRecord(input);
  onlyKeys(pair, ['id', 'purpose'], '外部选源包含未知字段。');
  const { id, purpose } = pair;
  if (typeof id !== 'string' || !id.trim() || id !== id.trim() || id.length > 256 || typeof purpose !== 'string' || !purpose) {
    throw new Error('外部来源接收方或用途无效。');
  }
  return { id, purpose };
}

export function parseConnectorId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^[a-z0-9_-]{1,64}$/.test(value)) throw new Error('连接器标识无效。');
  return value;
}

export function settings(row: Record<string, unknown>): SelectionSettings {
  const preset = captureChoice(row.preset, externalPresets, '请选择外部来源用途。');
  const permitted = preset === 'turn-only' || preset === 'temporary'
    ? ['turn-answer', 'turn-tool']
    : externalRetainedPurposes(preset).filter(purpose => purpose !== 'storage');
  if (!Array.isArray(row.recipients)) throw new Error('请显式指定接收方。');
  const uses = row.recipients.map(recipientUse);
  if (uses.some(use => !permitted.includes(use.purpose))) throw new Error('该用途不属于所选预设。');
  assertUnique(uses, use => JSON.stringify([use.id, use.purpose]), '外部来源接收方与用途重复。');
  const root = externalRoot(row.root);
  if (row.remote !== undefined && (row.remote !== 'mcp' || root.kind !== 'page' || preset !== 'storage' || uses.length)) {
    throw new Error('MCP 模式只支持本人核实单页的访问。');
  }
  return compact({
    id: externalSelectionId(row.selectionId), connectorId: parseConnectorId(row.connectorId),
    root, preset, recipients: uses, remote: row.remote === 'mcp' ? row.remote : undefined,
  });
}

export function selectionValue(input: unknown): SelectionSettings & { active: boolean; continuity?: ContinuousUse[] } {
  const row = externalRecord(input);
  if (typeof row.active !== 'boolean') throw new Error('选源状态无效。');
  const value = { ...settings({ ...row, selectionId: row.id }), active: row.active };
  if (row.continuity === undefined) return value;
  if (!Array.isArray(row.continuity)) throw new Error('选源连续授权记录无效。');
  const continuity = row.continuity.map(entry => {
    const { id, purpose, sinceEpoch } = externalRecord(entry);
    return { ...recipientUse({ id, purpose }), sinceEpoch: captureEpoch(sinceEpoch, '选源代次无效。') };
  });
  return { ...value, continuity };
}

export function selectionUses(value: SelectionSettings & { active: boolean }, learner: LearnerId) {
  if (!value.active || (value.preset !== 'learning' && value.preset !== 'storage')) return [];
  return [{ id: learner, purpose: 'storage' }, ...value.recipients];
}
