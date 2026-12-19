import { isRecord, type FactId, type Revision, type Tick } from '@mangekyo/kernel';

export const silentMaintenanceLabel = 'knowledge-maintenance-v1';
export const silentCompletionLabels = {
  verification: 'question-verification-completed-v1',
  retentionForecast: 'retention-forecast-completed-v1',
  retentionReconciliation: 'retention-reconciliation-completed-v1',
  intake: 'intake-mineru-completed-v1',
} as const;
export type SilentCompletion = keyof typeof silentCompletionLabels;

const maintenanceCopy = {
  compressedEmergencyCards: ['把几条错因笔记合成了一张应急卡。', '下次复习时，可以用一张卡回看这些错因。'],
  reinterpretedAttempts: ['为一份作答补了一条错因解释。', '再看这份作答时，可以对照另一种解释。'],
  gardenedQuestionMeta: ['给一道题补了一份题目资料建议。', '下次整理题库时，可以查看建议里的补充。'],
  proposedEdges: ['记录了一个知识点之间的关联建议。', '下次梳理这两个知识点时，可以对照这条建议。'],
  authoredQuestions: ['为一个知识点备好了一道验过的新题。', '下次整理题库时，可以查看这道备用题。'],
  proposedTextbookUpdates: ['为一章活教材整理了一处更新。', '下次看这一章时，可以查看新增的整理或建议。'],
} as const;
const completionCopy = {
  verification: ['独立验收了一道题。', '这道题有了独立验收结果，选题时可以据此判断。'],
  retentionForecast: ['记录了一次对学习保持情况的预测。', '下次做独立练习后，可以和这次预测对照。'],
  retentionReconciliation: ['把一次独立作答和此前的保持预测对照了。', '下次复盘时，可以查看预测和实际作答是否一致。'],
  intake: ['从一份交入的原件提取了文字。', '下次打开这份材料时，可以读到提取出的文字。'],
} as const;

export type SilentMaintenanceKind = keyof typeof maintenanceCopy;
export type SilentBasisRef = Readonly<{ id: FactId; rev: Revision; accessEpoch: Tick }>;
export type SilentMaintenanceAction = Readonly<{
  kind: SilentMaintenanceKind; key: string; basis: readonly SilentBasisRef[];
}>;
type SilentEffect = Readonly<{
  ownerKind: string; ownerId: string; stepKey: string; label: string;
  state: string; endedTick: Tick | null; input: unknown; result: unknown;
}>;
type SilentCandidate = Readonly<{
  kind: string;
  id: string; dedupKey: string; at: number; tick: Tick; purpose: string;
  basis: readonly SilentBasisRef[]; copy: readonly [string, string];
}>;
export type SilentActionReceipt = Readonly<{
  id: string; dedupKey: string; occurredAt: string; what: string; basis: string; impact: string;
}>;

function isBasisRef(ref: unknown): ref is SilentBasisRef {
  return isRecord(ref) && typeof ref.id === 'string' && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(ref.id) &&
    typeof ref.rev === 'number' && Number.isSafeInteger(ref.rev) && ref.rev > 0 &&
    typeof ref.accessEpoch === 'string' && /^\d+$/.test(ref.accessEpoch);
}

function hasOutput(kind: SilentCompletion, result: Record<string, unknown>) {
  switch (kind) {
    case 'verification': return result.status === 'ready' || result.status === 'needs-review';
    case 'retentionForecast': return result.estimate === 'categorical' || result.estimate === 'probabilistic';
    case 'retentionReconciliation': return result.status === 'matched' || result.status === 'missed';
    case 'intake': return (result.status === 'ok' || result.status === 'partial') &&
      typeof result.characters === 'number' && Number.isSafeInteger(result.characters) && result.characters > 0;
  }
}

export function silentActionCandidates(effect: SilentEffect): readonly SilentCandidate[] {
  const { ownerKind, ownerId, stepKey, state, endedTick, label, input, result } = effect;
  if (state !== 'done' || !endedTick || !isRecord(input) || !isRecord(result)) return [];
  const maintenance = label === silentMaintenanceLabel;
  const at = maintenance ? input.silentCompletedAtMs : result.completedAtMs;
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0 || at > 8.64e15) return [];
  const candidate = (kind: string, key: unknown, basis: unknown, purpose: string, copy: SilentCandidate['copy']) => {
    if (typeof key !== 'string' || !key || !Array.isArray(basis) || !basis.length || !basis.every(isBasisRef)) return [];
    return [{
      kind, id: JSON.stringify([label, ownerId, stepKey, kind, key]), dedupKey: JSON.stringify([kind, key]),
      at, tick: endedTick, purpose, basis, copy,
    }];
  };
  if (maintenance) {
    if (ownerKind !== 'session' || stepKey !== label || input.force !== false || !Array.isArray(input.silentActions)) return [];
    const recorded = input.silentActions.filter(isRecord);
    return (Object.keys(maintenanceCopy) as SilentMaintenanceKind[]).flatMap(kind => {
      const count = result[kind];
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0) return [];
      const actions = recorded.filter(action => action.kind === kind);
      if (actions.length > count) return [];
      return actions.flatMap(action => candidate(kind, action.key, action.basis, 'teaching', maintenanceCopy[kind]));
    });
  }
  const kind = (Object.keys(silentCompletionLabels) as SilentCompletion[]).find(key => silentCompletionLabels[key] === label);
  if (!kind || stepKey !== label || ownerKind !== (kind === 'intake' ? 'session' : 'derivation') || !hasOutput(kind, result)) return [];
  return candidate(kind, input.key, input.basis, kind === 'intake' ? 'storage' : 'teaching', completionCopy[kind]);
}

export function projectSilentActionReceipt(
  candidate: SilentCandidate, authorizedBasis: readonly (string | null)[],
): SilentActionReceipt | null {
  if (authorizedBasis.length !== candidate.basis.length) return null;
  const titles = [...new Set(authorizedBasis.flatMap(title => title?.trim() ? [title.trim()] : []))].slice(0, 2);
  const [what, impact] = candidate.copy;
  if (!titles.length || !what.trim() || !impact.trim()) return null;
  return {
    id: candidate.id, dedupKey: candidate.dedupKey, occurredAt: new Date(candidate.at).toISOString(),
    what, basis: `依据你保存的${titles.map(title => `「${title}」`).join('和')}。`, impact,
  };
}

const dayMs = 86_400_000;
export const silentReceiptWeekMs = 7 * dayMs;
const silentReceiptLimit = 5;

function compareSilentActions(a: SilentCandidate, b: SilentCandidate) {
  const left = BigInt(a.tick);
  const right = BigInt(b.tick);
  return right > left ? 1 : right < left ? -1 : b.at - a.at;
}

export function summarizeSilentActionReceipts(
  entries: readonly { readonly candidate: SilentCandidate; readonly receipt: SilentActionReceipt }[],
  nowMs: number,
  paused: boolean,
  pausedAtMs = nowMs,
) {
  const seen = new Set<string>();
  const receipts: SilentActionReceipt[] = [];
  let last: number | null = null;
  for (const { candidate, receipt } of [...entries].sort((a, b) => compareSilentActions(a.candidate, b.candidate))) {
    const { at } = candidate;
    if (at > nowMs || (paused && at >= pausedAtMs)) continue;
    last = Math.max(last ?? at, at);
    if (at < nowMs - silentReceiptWeekMs || seen.has(receipt.dedupKey)) continue;
    seen.add(receipt.dedupKey);
    if (receipts.length < silentReceiptLimit) receipts.push(receipt);
  }
  return { receipts, totalCount: seen.size, paused, lastSilentDaysAgo: last === null ? null : Math.floor((nowMs - last) / dayMs) };
}
