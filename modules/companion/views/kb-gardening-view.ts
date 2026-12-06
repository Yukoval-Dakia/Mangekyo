import type { FactId, Revision } from '@mangekyo/kernel';
import type { GardeningInboxPlan, GardeningYellowProposal } from '../kb-gardening.ts';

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

export class GardeningRejection extends Error {
  constructor(readonly status: number, message: string, readonly code: string) {
    super(message);
  }
}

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

export const isLiveEntry = (entries: ReadonlyMap<string, HostContentRow>, id: unknown, allowArchived = false): boolean => {
  if (typeof id !== 'string' || !id) return false;
  const found = entries.get(id);
  return Boolean(found && !found.revoked && !found.retracted && (allowArchived || found.type !== 'content.textbookPage' || found.data.archived !== true));
};

export const liveEntry = (entries: ReadonlyMap<string, HostContentRow>, id: string): HostContentRow | undefined => {
  const found = entries.get(id);
  return found && !found.retracted && !found.revoked ? found : undefined;
};

export function isGreenExecutionAuthorized(row: GardeningGreenRow, entries: ReadonlyMap<string, HostContentRow>): boolean {
  const action = row.result.action;
  const undo = row.result.undo as Record<string, unknown> | undefined;
  if (!action || !undo) return false;
  switch (undo.kind) {
    case 'undo_page_archive': return isLiveEntry(entries, undo.pageId, true) && entries.get(String(undo.pageId))?.data.archived === true;
    case 'undo_page_creation': return isLiveEntry(entries, undo.pageId);
    case 'resume_question': return isLiveEntry(entries, undo.questionId);
    case 'restore_edge':
      return isLiveEntry(entries, undo.repointedEdgeId)
        && (!action.preview?.toTargetId || isLiveEntry(entries, action.preview.toTargetId))
        && !(action.preview?.fromTargetId && entries.get(String(action.preview.fromTargetId))?.revoked);
    case 'undo_alias': return isLiveEntry(entries, undo.entityId);
    case 'restore_retired_edge': return entries.get(String(undo.withdrawnEdgeId))?.retracted === true;
    case 'undo_crystal':
    case 'retired_crystal': return isLiveEntry(entries, undo.crystalId);
    default: return false;
  }
}

/** Merge persisted decisions/executions + playbook proposals into the freshly computed plan. */
export function mergeGardeningInbox(
  plan: GardeningInboxPlan,
  effects: { decisions: readonly GardeningDecisionRow[]; green: readonly GardeningGreenRow[] },
  entries: ReadonlyMap<string, HostContentRow>,
  playbookProposals: readonly PlaybookRetireProposal[] = [],
): GardeningInboxPlan {
  const resolved = new Set(effects.decisions.map(row => row.proposalId));
  const pbYellows: GardeningYellowProposal[] = playbookProposals
    .filter(i => !i.sticky && !resolved.has(i.proposalId))
    .map(i => ({
      proposalId: i.proposalId, tier: 'yellow',
      proposalKind: 'retire_playbook' as unknown as GardeningYellowProposal['proposalKind'],
      title: i.title, summary: i.summary, requiresApproval: true,
      suggestedCommand: 'learner.retirePlaybook' as unknown as GardeningYellowProposal['suggestedCommand'],
      targetIds: [i.playbookId as FactId], detail: {},
    }));
  const yellow = [...plan.yellow.filter(p => !resolved.has(p.proposalId)), ...pbYellows];
  const executed = effects.green.flatMap(row => row.result.action && !row.undone && isGreenExecutionAuthorized(row, entries) ? [{ ...row.result.action, executed: true }] : []);
  const pending = plan.green.map(action => ({ ...action, undo_token: '', executed: false }));
  const seen = new Set<string>();
  const green: GardeningInboxPlan['green'][number][] = [];
  for (const action of [...executed, ...pending]) {
    const id = String(action.actionId ?? '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    green.push(action);
  }
  return { ...plan, yellow, green, summary: { ...plan.summary, greenCount: green.length, yellowCount: yellow.length } };
}

/** Classify expected kernel command errors & gardening rejections into HTTP status codes. */
export function classifyGardeningError(
  error: unknown,
  checks: { readonly isUnavailable: (e: unknown) => boolean; readonly isExternalUnconfirmed: (e: unknown) => boolean },
): { status: number; message: string; code?: string } | null {
  if (error instanceof GardeningRejection) return { status: error.status, message: error.message, code: error.code };
  if (error && typeof error === 'object' && typeof (error as { status?: unknown }).status === 'number') return null;
  if (checks.isExternalUnconfirmed(error)) return { status: 503, message: '暂时无法核对外部来源，请稍后重试。', code: 'external_source_unconfirmed' };
  if (checks.isUnavailable(error)) return { status: 403, message: '目标或依据当前不可读。', code: 'access_denied' };
  if (error instanceof Error) {
    if (/Fact revision conflict|Fact already exists|冲突|已变化|已归档|已有同名/.test(error.message)) return { status: 409, message: error.message, code: 'command_conflict' };
    if (/无效|缺少|不能|需要|仅能|不可|重复|超过|须与|重挂/.test(error.message)) return { status: 400, message: error.message, code: 'command_invalid' };
  }
  return null;
}
