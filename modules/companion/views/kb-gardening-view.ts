import type { FactId, Revision } from '@mangekyo/kernel';
import type { GardeningInboxPlan, GardeningYellowProposal } from '../kb-gardening.ts';

export type HostSourceUse = { id: string; rev: number; accessEpoch?: string | number };

export type HostContentRow = {
  readonly id: FactId;
  readonly type: string;
  readonly rev: Revision;
  readonly accessEpoch: string;
  readonly purpose: readonly string[];
  readonly sticky: boolean;
  readonly retracted: boolean;
  readonly anyLearnerRev: boolean;
  readonly data: Record<string, unknown>;
  readonly revoked: boolean;
};

export type GardeningDecisionRow = {
  readonly proposalId: string;
  readonly decision: 'accept' | 'dismiss';
  readonly result: Record<string, unknown>;
};

export type GardeningGreenRow = {
  readonly stepKey: string;
  readonly actionId: string;
  readonly undoToken: string;
  readonly result: Record<string, unknown>;
  readonly undone: boolean;
  readonly recordedAt: string | null;
};

export type PlaybookRetireProposal = {
  readonly proposalId: string;
  readonly playbookId: string;
  readonly expectedRev: number;
  readonly version: number;
  readonly liftId: string;
  readonly sticky: boolean;
  readonly title: string;
  readonly summary: string;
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
    return out;
  }
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>;
    const epoch =
      typeof record.accessEpoch === 'string' || typeof record.accessEpoch === 'number'
        ? record.accessEpoch
        : record.epoch;
    if (
      typeof record.id === 'string' &&
      typeof record.rev === 'number' &&
      (typeof epoch === 'string' || typeof epoch === 'number')
    ) {
      out.push({ id: record.id, rev: record.rev, accessEpoch: epoch });
    }
    for (const value of Object.values(record)) collectSourceUses(value, out);
  }
  return out;
}

export const isLiveEntry = (
  entries: ReadonlyMap<string, HostContentRow>,
  id: unknown,
  allowArchived = false,
): boolean => {
  if (typeof id !== 'string' || !id) return false;
  const found = entries.get(id);
  return Boolean(
    found &&
      !found.revoked &&
      !found.retracted &&
      (allowArchived || found.type !== 'content.textbookPage' || found.data.archived !== true),
  );
};

export const liveEntry = (
  entries: ReadonlyMap<string, HostContentRow>,
  id: string,
): HostContentRow | undefined => {
  const found = entries.get(id);
  return found && !found.retracted && !found.revoked ? found : undefined;
};

export function isGreenExecutionAuthorized(
  row: GardeningGreenRow,
  entries: ReadonlyMap<string, HostContentRow>,
): boolean {
  const action = row.result.action as Record<string, unknown> | undefined;
  const undo = row.result.undo as Record<string, unknown> | undefined;
  if (!action || !undo) return false;
  if (undo.kind === 'undo_page_archive') {
    return isLiveEntry(entries, undo.pageId, true) && entries.get(String(undo.pageId))?.data.archived === true;
  }
  if (undo.kind === 'undo_page_creation') return isLiveEntry(entries, undo.pageId);
  if (undo.kind === 'resume_question') return isLiveEntry(entries, undo.questionId);
  if (undo.kind === 'restore_edge') {
    const preview = action.preview as Record<string, unknown> | undefined;
    return (
      isLiveEntry(entries, undo.repointedEdgeId) &&
      (!preview?.toTargetId || isLiveEntry(entries, preview.toTargetId)) &&
      !(preview?.fromTargetId && entries.get(String(preview.fromTargetId))?.revoked)
    );
  }
  if (undo.kind === 'undo_alias') return isLiveEntry(entries, undo.entityId);
  if (undo.kind === 'restore_retired_edge') return entries.get(String(undo.withdrawnEdgeId))?.retracted === true;
  if (undo.kind === 'undo_crystal' || undo.kind === 'retired_crystal') return isLiveEntry(entries, undo.crystalId);
  return false;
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
    .filter(item => !item.sticky && !resolved.has(item.proposalId))
    .map(item => ({
      proposalId: item.proposalId,
      tier: 'yellow',
      proposalKind: 'retire_playbook' as unknown as GardeningYellowProposal['proposalKind'],
      title: item.title,
      summary: item.summary,
      requiresApproval: true,
      suggestedCommand: 'learner.retirePlaybook' as unknown as GardeningYellowProposal['suggestedCommand'],
      targetIds: [item.playbookId as FactId],
      detail: {},
    }));
  const yellow = [...plan.yellow.filter(proposal => !resolved.has(proposal.proposalId)), ...pbYellows];
  const executed = effects.green
    .filter(row => !row.undone && isGreenExecutionAuthorized(row, entries))
    .map(row => ({ ...(row.result.action as Record<string, unknown>), executed: true }));
  // Unexecuted candidates carry an empty undo_token so UI disables the Undo button until actually applied.
  const pending = (plan.green as unknown as Record<string, unknown>[]).map(action => ({
    ...action,
    undo_token: '',
    executed: false,
  }));
  const seen = new Set<string>();
  const green: Record<string, unknown>[] = [];
  for (const action of [...executed, ...pending] as Record<string, unknown>[]) {
    const actionId = String(action.actionId ?? '');
    if (!actionId || seen.has(actionId)) continue;
    seen.add(actionId);
    green.push(action);
  }
  return {
    ...plan,
    yellow,
    green: green as never,
    summary: { ...plan.summary, greenCount: green.length, yellowCount: yellow.length },
  };
}

/** Classify expected kernel command errors & gardening rejections into HTTP status codes. */
export function classifyGardeningError(
  error: unknown,
  checks: { readonly isUnavailable: (e: unknown) => boolean; readonly isExternalUnconfirmed: (e: unknown) => boolean },
): { status: number; message: string; code?: string } | null {
  if (error instanceof GardeningRejection) return { status: error.status, message: error.message, code: error.code };
  if (error && typeof error === 'object' && typeof (error as { status?: unknown }).status === 'number') return null;
  if (checks.isExternalUnconfirmed(error)) {
    return { status: 503, message: '暂时无法核对外部来源，请稍后重试。', code: 'external_source_unconfirmed' };
  }
  if (checks.isUnavailable(error)) return { status: 403, message: '目标或依据当前不可读。', code: 'access_denied' };
  if (error instanceof Error) {
    const msg = error.message;
    if (/Fact revision conflict|Fact already exists|冲突|已变化|已归档|已有同名/.test(msg)) {
      return { status: 409, message: msg, code: 'command_conflict' };
    }
    if (/无效|缺少|不能|需要|仅能|不可|重复|超过|须与|重挂/.test(msg)) {
      return { status: 400, message: msg, code: 'command_invalid' };
    }
  }
  return null;
}
