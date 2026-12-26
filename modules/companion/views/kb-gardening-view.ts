import type { FactId, Revision } from '@mangekyo/kernel';
import { dedupeBy } from '@mangekyo/module-content/views/parse';
import {
  gardeningLabels, type GardeningGreenAction, type GardeningInboxPlan, type GardeningYellowProposal, type KbGardeningSnapshot,
} from './kb-gardening.ts';

export type HostSourceUse = { id: string; rev: number; accessEpoch?: string | number };
export type HostContentRow = {
  readonly id: FactId; readonly type: string; readonly rev: Revision; readonly accessEpoch: string;
  readonly purpose: readonly string[]; readonly sticky: boolean; readonly retracted: boolean;
  readonly anyLearnerRev: boolean; readonly data: Record<string, unknown>; readonly revoked: boolean;
};
export type GardeningDecisionRow = { readonly proposalId: string; readonly decision: 'accept' | 'dismiss'; readonly result: Record<string, unknown> };
export type GardeningGreenRow = {
  readonly stepKey: string; readonly actionId: string; readonly undoToken: string;
  readonly result: Record<string, unknown> & { readonly action?: GardeningInboxPlan['green'][number] };
  readonly undone: boolean; readonly recordedAt: string | null;
};
export type PlaybookRetireProposal = {
  readonly proposalId: string; readonly playbookId: string; readonly expectedRev: number;
  readonly version: number; readonly liftId: string; readonly sticky: boolean; readonly title: string; readonly summary: string;
};

/** Deep-walk JSON for {id,rev,accessEpoch} or {id,rev,epoch} source-use witnesses. */
export function collectSourceUses(data: unknown, out: HostSourceUse[] = []): HostSourceUse[] {
  if (Array.isArray(data)) {
    for (const item of data) collectSourceUses(item, out);
  } else if (data && typeof data === 'object') {
    const rec = data as Record<string, unknown>;
    const epoch = typeof rec.accessEpoch === 'string' || typeof rec.accessEpoch === 'number' ? rec.accessEpoch : rec.epoch;
    if (typeof rec.id === 'string' && typeof rec.rev === 'number' && (typeof epoch === 'string' || typeof epoch === 'number')) {
      out.push({ id: rec.id, rev: rec.rev, accessEpoch: epoch });
    }
    for (const value of Object.values(rec)) collectSourceUses(value, out);
  }
  return out;
}

export const liveEntry = (entries: ReadonlyMap<string, HostContentRow>, id: unknown): HostContentRow | undefined => {
  const found = typeof id === 'string' && id ? entries.get(id) : undefined;
  return found && !found.retracted && !found.revoked ? found : undefined;
};

export const isLiveEntry = (entries: ReadonlyMap<string, HostContentRow>, id: unknown, allowArchived = false): boolean => {
  const found = liveEntry(entries, id);
  return !!found && (allowArchived || found.type !== 'content.textbookPage' || found.data.archived !== true);
};

// 早期记录可能缺少 preview。只从原始撤回凭据和当前获准边读取对应端点。
function repointEndpoints(action: GardeningGreenAction, undo: Record<string, unknown>, entries: ReadonlyMap<string, HostContentRow>) {
  const edge = liveEntry(entries, String(undo.repointedEdgeId));
  const key = action.actionId.includes(':fromId:') ? 'from' : 'to';
  const original = undo.originalEdge as Record<string, unknown> | undefined;
  const before = action.preview?.fromTargetId ?? undo.fromTargetId ?? collectSourceUses(original?.[key])[0]?.id;
  const current = collectSourceUses(edge?.data[key])[0]?.id;
  const after = action.preview?.toTargetId ?? current;
  return { edge, before, after, current };
}

export function isGreenExecutionAuthorized(row: GardeningGreenRow, entries: ReadonlyMap<string, HostContentRow>): boolean {
  const action = row.result.action;
  const undo = row.result.undo as Record<string, unknown> | undefined;
  if (!action || !undo) return false;
  switch (undo.kind) {
    case 'undo_page_archive': return isLiveEntry(entries, undo.pageId, true) && entries.get(String(undo.pageId))?.data.archived === true;
    case 'undo_page_creation': return isLiveEntry(entries, undo.pageId);
    case 'resume_question': return isLiveEntry(entries, undo.questionId);
    case 'restore_edge': {
      const { edge, before, after, current } = repointEndpoints(action, undo, entries);
      return !!edge && !edge.sticky && (!current || current === after)
        && isLiveEntry(entries, before) && isLiveEntry(entries, after)
        && (action.preview?.redirectChain ?? []).every(id => isLiveEntry(entries, id));
    }
    case 'undo_alias': return isLiveEntry(entries, undo.entityId);
    case 'restore_retired_edge': return entries.get(String(undo.withdrawnEdgeId))?.retracted === true
      && (!undo.goneTargetId || isLiveEntry(entries, undo.goneTargetId));
    case 'undo_crystal':
    case 'retired_crystal': return isLiveEntry(entries, undo.crystalId);
    default: return false;
  }
}

// 还原边有新身份。按撤回回执给出的 ref 绑定，只比较同一端点、跳转轨迹及版本。
// 旧动作没有另一端的版本后缀，仍匹配原先登记的范围。还原后再次修改的边不沿用旧决定。
function repeatsUndoneRepoint(action: GardeningGreenAction, original?: string) {
  if (!original?.startsWith('green:repoint:edge:') || action.actionKind !== 'repoint_redirected_reference') return false;
  const previous = original.split(':');
  const current = (original.includes(':peer:') ? action.actionId : action.actionId.split(':peer:')[0]!).split(':');
  return current[6]?.startsWith('1@') && current.length === previous.length &&
    previous.every((part, i) => i === 3 || i === 6 || part === current[i]);
}

function executedDescription(
  action: GardeningGreenAction, row: GardeningGreenRow, snapshot: KbGardeningSnapshot | undefined,
  labels: ReturnType<typeof gardeningLabels> | undefined, entries: ReadonlyMap<string, HostContentRow>,
) {
  const undo = row.result.undo as Record<string, unknown>;
  if (undo.kind === 'restore_retired_edge') return {
    title: '已移除一条知识关联', reason: '撤回将恢复原链接，不改变两端内容。',
  };
  if (undo.kind !== 'restore_edge') return {};
  const edge = snapshot?.edges?.find(e => e.id === undo.repointedEdgeId);
  const { before, after } = repointEndpoints(action, undo, entries);
  if (!labels || !edge || typeof before !== 'string' || !after || (edge.fromId !== after && edge.toId !== after))
    return { title: '已更新一条知识关联', reason: '撤回将恢复原链接，合并结果保持不变。' };
  const title = labels.link(edge, edge.fromId === after ? 'fromId' : 'toId');
  const from = labels.name(before as FactId);
  return {
    title: `已更新${title}`,
    reason: `已将${from}换为${labels.name(after as FactId)}。撤回将恢复与${from}的链接，保留合并结果和原文。`,
  };
}

const silentKinds = new Set<GardeningGreenAction['actionKind']>([
  'normalize_equivalent_alias', 'retire_invalid_edge', 'repoint_redirected_reference',
]);
const undoKey = (action: GardeningGreenAction) => `${action.actionKind}|${action.targetId}`;

/** 预览和提交都从当前计划重算。静默维护另受白名单和已撤回决定约束。 */
export function mergeGardeningInbox(
  plan: GardeningInboxPlan,
  effects: {
    decisions: readonly GardeningDecisionRow[]; green: readonly GardeningGreenRow[];
    restoredEdges?: ReadonlyMap<string, string>;
  },
  entries: ReadonlyMap<string, HostContentRow>,
  playbookProposals: readonly PlaybookRetireProposal[] = [],
  snapshot?: KbGardeningSnapshot,
  mode: 'manual' | 'silent' = 'manual',
): GardeningInboxPlan {
  const resolved = new Set(effects.decisions.map(row => row.proposalId));
  // 旧版曾为同一持有者、目标和版本的两种投影各发一张提议。任一决定均应生效。
  for (const id of resolved) {
    if (!id.startsWith('yellow:dangling:')) continue;
    if (id.includes(':conceptIds:')) resolved.add(id.replace(':conceptIds:', ':referencedIds:'));
    if (id.includes(':referencedIds:')) resolved.add(id.replace(':referencedIds:', ':conceptIds:'));
  }
  const pbYellows: GardeningYellowProposal[] = playbookProposals
    .filter(i => !i.sticky && !resolved.has(i.proposalId))
    .map(i => ({
      proposalId: i.proposalId, tier: 'yellow',
      proposalKind: 'retire_playbook' as unknown as GardeningYellowProposal['proposalKind'],
      title: i.title, summary: i.summary, requiresApproval: true,
      suggestedCommand: 'learner.retirePlaybook' as unknown as GardeningYellowProposal['suggestedCommand'],
      targetIds: [i.playbookId as FactId], detail: {},
    }));
  const yellow = plan.yellow.filter(p => !resolved.has(p.proposalId)).map(p =>
    p.proposalKind === 'merge_duplicate_concepts' ? { ...p, targetRevisions: p.targetIds.map(id => entries.get(id)?.rev ?? 0) } : p);
  yellow.push(...pbYellows);
  const labels = snapshot && mode === 'manual' && effects.green.length ? gardeningLabels(snapshot) : undefined;
  const undone = new Set<string>();
  const executed = effects.green.flatMap(row => {
    const action = row.result.action;
    if (!action?.actionId) return [];
    if (row.undone) undone.add(undoKey(action));
    if (row.undone || !isGreenExecutionAuthorized(row, entries)) return [];
    const description = executedDescription(action, row, snapshot, labels, entries);
    return [{ ...action, ...description, undo_token: row.undoToken, executed: true }];
  });
  const pending = plan.green
    .filter(action => !repeatsUndoneRepoint(action, effects.restoredEdges?.get(action.targetId)))
    .map(action => ({ ...action, undo_token: '', executed: false }));
  const green = dedupeBy([...executed, ...pending], action => action.actionId, true)
    .filter(action => mode === 'manual' || (!action.executed && silentKinds.has(action.actionKind) && !undone.has(undoKey(action))));
  return { ...plan, yellow, green, summary: { ...plan.summary, greenCount: green.length, yellowCount: yellow.length } };
}
