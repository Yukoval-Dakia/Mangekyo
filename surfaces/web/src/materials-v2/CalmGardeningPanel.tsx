import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { api, ApiError, submissionId } from '../api';
import { Banner, Button, Chip, SurfaceCard } from '../ui';
import { MathLabel } from '../math-text';
import { CarePauseContext } from '../shell/care-pause';
import { useResource } from '../workspace';

export type CalmGardeningYellowKind =
  | 'merge_duplicate_concepts' | 'propose_emergency_card' | 'cleanup_dangling_reference' | 'propose_split_coarse_concept' | 'retire_playbook';
export type CalmGardeningYellowProposal = {
  readonly proposalId: string;
  readonly tier?: 'yellow';
  readonly proposalKind: CalmGardeningYellowKind;
  readonly title: string;
  readonly summary: string;
  readonly suggestedCommand: string;
  readonly targetIds: readonly string[];
  readonly targetRevisions?: readonly number[];
  readonly createdAtMs?: number;
  readonly detail?: {
    readonly keepEntityName?: string; readonly mergeEntityName?: string; readonly noteCount?: number;
    readonly linkedQuestionCount?: number; readonly danglingReason?: string; readonly recommendedArtifact?: string;
    readonly referenceAction?: 'keep' | 'withdraw';
  };
};
export type CalmGardeningGreenAction = {
  readonly actionId: string; readonly title: string; readonly reason: string;
  readonly undo_token?: string; readonly reversible?: boolean; readonly executed?: boolean;
};
export type CalmGardeningGuard = { readonly suppressDiffs?: boolean | undefined; readonly campaignPhase?: string | undefined; readonly carePaused?: boolean | undefined };
type GardeningPlanResponse = {
  readonly yellow: readonly CalmGardeningYellowProposal[];
  readonly green: readonly CalmGardeningGreenAction[];
};
export type GardeningStatus = number | 'loading' | 'failed' | 'silent';
type ActionReceipt = { status: string; actionId?: string; results?: { proposalId: string; outcome: string }[] };

const YELLOW_LABELS: Record<CalmGardeningYellowKind, string> = {
  merge_duplicate_concepts: '重复概念合并',
  propose_emergency_card: '应急速查卡',
  cleanup_dangling_reference: '引用核对',
  propose_split_coarse_concept: '粗粒度概念拆分',
  retire_playbook: '策略卡退场',
};
const CORE_KINDS: readonly CalmGardeningYellowKind[] = [
  'merge_duplicate_concepts', 'propose_emergency_card', 'cleanup_dangling_reference', 'propose_split_coarse_concept',
];
export const GARDENING_PROPOSAL_TTL_MS = 14 * 86_400_000;
const SEEN_STORAGE_KEY = 'mangekyo:gardening:first-seen:v1';
const uniqueNames = (parts: readonly string[]) => [...new Set(parts.map(s => s.trim()).filter(Boolean))];

export function buildSplitConceptChildren(rawInput = '') {
  return uniqueNames(rawInput.split(/[\n,，、;；]+/)).map(name => ({ name }));
}

function readFirstSeenLedger(): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(SEEN_STORAGE_KEY) ?? '{}');
    if (!parsed || typeof parsed !== 'object') return {};
    return Object.fromEntries(Object.entries(parsed as Record<string, unknown>)
      .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] >= 0));
  } catch { return {}; }
}

export function gardenProposalAges(
  proposals: readonly Pick<CalmGardeningYellowProposal, 'proposalId' | 'createdAtMs'>[],
  nowMs: number,
  ledger: Record<string, number>,
): { readonly ages: ReadonlyMap<string, number>; readonly nextLedger: Record<string, number> } {
  const ages = new Map<string, number>();
  const nextLedger: Record<string, number> = {};
  for (const p of proposals) {
    if (!p.proposalId) continue;
    const explicit = typeof p.createdAtMs === 'number' && Number.isFinite(p.createdAtMs) && p.createdAtMs >= 0 ? p.createdAtMs : undefined;
    const remembered = ledger[p.proposalId];
    ages.set(p.proposalId, Math.max(0, nowMs - (explicit ?? remembered ?? nowMs)));
    if (explicit === undefined) nextLedger[p.proposalId] = remembered ?? nowMs;
  }
  return { ages, nextLedger };
}

export const isGardeningCalmSilent = (guard: CalmGardeningGuard | undefined) =>
  Boolean(guard && (guard.suppressDiffs === true || guard.carePaused === true || guard.campaignPhase === 'shield'));

export function CalmGardeningPanel({ onChanged, guard, open = true, onStatus, refreshKey }: {
  readonly onChanged?: (() => void) | undefined;
  readonly guard?: CalmGardeningGuard | undefined;
  readonly open?: boolean;
  readonly onStatus?: (status: GardeningStatus) => void;
  readonly refreshKey?: number;
}) {
  const [plan, setPlan] = useState<GardeningPlanResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [splitDrafts, setSplitDrafts] = useState<Record<string, string>>({});
  const [activeId, setActiveId] = useState<string | null>(null);
  const paused = useContext(CarePauseContext).active;
  const careState = useResource<{ pause?: { active?: boolean } }>(paused ? null : '/care/support');

  const silent = isGardeningCalmSilent({
    ...guard, carePaused: paused || guard?.carePaused === true || careState.data?.pause?.active === true,
  });
  const load = useCallback(async () => {
    request.current?.abort();
    const { signal } = request.current = new AbortController();
    setLoading(true);
    setFailed(false);
    setError('');
    try {
      const next = await api<GardeningPlanResponse>('/kb/gardening', { signal, cache: 'no-store' });
      if (signal.aborted) return;
      if (!Array.isArray(next.yellow) || !Array.isArray(next.green)) throw new Error();
      const ledger = readFirstSeenLedger();
      const { ages, nextLedger } = gardenProposalAges(next.yellow, Date.now(), ledger);
      try { localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify(nextLedger)); } catch { /* storage optional */ }
      setPlan({ ...next, yellow: next.yellow.filter(p => (ages.get(p.proposalId) ?? 0) <= GARDENING_PROPOSAL_TTL_MS) });
    } catch {
      if (!signal.aborted) setFailed(true);
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, []);

  const previous = useRef<{ key: number | undefined } | null>(null);
  useEffect(() => {
    if (silent) {
      request.current?.abort();
      previous.current = null;
      setPlan(null);
      return;
    }
    if (open || !previous.current || previous.current.key !== refreshKey || request.current?.signal.aborted) void load();
    previous.current = { key: refreshKey };
  }, [load, open, silent, refreshKey]);
  useEffect(() => () => request.current?.abort(), []);

  const status = silent ? 'silent' : loading ? 'loading' : failed || !plan ? 'failed' : plan.yellow.length;
  useEffect(() => { onStatus?.(status); }, [onStatus, status]);
  const disabled = busyId !== null || typeof status !== 'number';

  async function runAction(id: string, path: string, body: Record<string, unknown>, okMsg: string, errMsg: string) {
    if (disabled) return;
    setBusyId(id);
    setError('');
    setNotice('');
    try {
      const receipt = await api<ActionReceipt>(path, { method: 'POST', body: { requestId: submissionId(), ...body } });
      const confirmed = body.undo_token
        ? receipt.status === 'undone' && receipt.actionId === id
        : receipt.status === 'ok' && receipt.results?.some(r =>
          r.proposalId === id && r.outcome === (body.action === 'dismiss' ? 'kept' : 'executed'));
      if (!confirmed) {
        setFailed(true);
        setError('未能核实这次处理结果，请重新读取建议。');
        return;
      }
      setNotice(okMsg);
      await load();
      if (body.undo_token) onChanged?.();
    } catch (err) {
      setFailed(true);
      setError(err instanceof ApiError && [404, 409].includes(err.status) ? '这项建议已变化或过期，请重新读取。' : errMsg);
    } finally {
      setBusyId(null);
    }
  }

  const decide = (p: CalmGardeningYellowProposal, action: 'accept' | 'dismiss') => {
    let splitPayload: Record<string, unknown> = {};
    if (action === 'accept' && p.proposalKind === 'propose_split_coarse_concept') {
      const children = buildSplitConceptChildren(splitDrafts[p.proposalId]);
      if (children.length < 2 || children.length > 16) {
        setError('拆分概念需要提供 2–16 个子概念名称（用顿号或逗号分隔）。');
        return Promise.resolve();
      }
      splitPayload = { children };
    }
    return runAction(p.proposalId, '/kb/gardening/actions', {
      action,
      proposalId: p.proposalId,
      proposalKind: p.proposalKind,
      suggestedCommand: p.suggestedCommand,
      targetIds: p.targetIds,
      ...(p.targetRevisions ? { targetRevisions: p.targetRevisions } : {}),
      ...splitPayload,
    }, action === 'dismiss' ? '已记录你的决定，保留原样，不再提醒。' :
      p.detail?.referenceAction === 'withdraw' ? '已移除这条链接，原文保持不变。' : '已采纳这项建议。', '未能确认处理结果。');
  };

  const undoGreen = (item: CalmGardeningGreenAction) => {
    if (!item.undo_token) return;
    void runAction(item.actionId, '/kb/gardening/undo', { actionId: item.actionId, undo_token: item.undo_token },
      '已撤回这次自动整理。', '暂时无法确认撤回结果。');
  };

  if (silent || !open) return null;
  const yellow = plan?.yellow ?? [];
  const green = (plan?.green ?? []).filter(item => item.executed && item.undo_token);
  const countsByKind = new Map<CalmGardeningYellowKind, number>();
  for (const item of yellow) countsByKind.set(item.proposalKind, (countsByKind.get(item.proposalKind) ?? 0) + 1);
  const visibleKinds = (countsByKind.get('retire_playbook') ?? 0) > 0 ? [...CORE_KINDS, 'retire_playbook' as const] : CORE_KINDS;
  const expandedId = activeId && yellow.some(p => p.proposalId === activeId) ? activeId : yellow[0]?.proposalId ?? null;
  const expanded = yellow.find(p => p.proposalId === expandedId) ?? null;
  const reference = expanded?.proposalKind === 'cleanup_dangling_reference';
  const withdraw = expanded?.detail?.referenceAction === 'withdraw';

  return (
    <SurfaceCard as="section" tone="low" pad="compact" className="calm-gardening-panel" aria-label="知识库整理建议">
      <div className="calm-gardening-head">
        <div>
          <h3>知识库整理建议{typeof status === 'number' ? ` · ${status}` : ''}</h3>
          <p className="field-help">所有整理建议均需你主动确认，不会打扰学习节奏或自动删除你的原创内容。</p>
        </div>
        <Button variant="text" size="sm" disabled={loading || busyId !== null} onClick={() => void load()}>
          {failed ? '重新读取' : '刷新'}
        </Button>
      </div>
      {typeof status === 'number' && <div className="calm-gardening-kinds" role="list" aria-label="整理建议分类">
        {visibleKinds.map(kind => {
          const count = countsByKind.get(kind) ?? 0;
          return <Chip key={kind} tone={count > 0 ? 'amber' : 'sage'}>{YELLOW_LABELS[kind]} · {count > 0 ? `${count} 项待确认` : '已清爽'}</Chip>;
        })}
      </div>}
      {notice && <Banner tone="sage">{notice}</Banner>}
      {error && <Banner tone="danger">{error}</Banner>}
      {failed && <Banner tone="danger">
        {plan ? '当前列表尚未复核，旧结果已暂停操作。请重新读取。' : '暂时无法读取整理建议，请稍后重试。'}
      </Banner>}
      {loading && <p className="field-help" role="status">正在读取整理建议…</p>}
      {status === 0 && <p className="field-help">目前没有需要你确认的整理建议。</p>}
      {expanded && <>
        <div className="calm-gardening-item calm-gardening-item-expanded" key={expanded.proposalId}>
          <div className="calm-gardening-item-copy" style={{ minWidth: 0, overflowWrap: 'anywhere', overflowX: 'auto' }}>
            <div className="calm-gardening-item-head">
              <Chip tone="amber">{YELLOW_LABELS[expanded.proposalKind] ?? '整理建议'}</Chip>
              <strong><MathLabel text={expanded.title} /></strong>
            </div>
            <p><MathLabel text={expanded.summary} /></p>
            {expanded.proposalKind === 'propose_split_coarse_concept' && <input
              type="text" className="calm-gardening-split-input" aria-label="拆分后的子概念名称"
              placeholder="用顿号或逗号分隔 2–16 个子概念"
              disabled={disabled} value={splitDrafts[expanded.proposalId] ?? ''}
              onChange={e => setSplitDrafts(prev => ({ ...prev, [expanded.proposalId]: e.target.value }))} />}
          </div>
          <div className="calm-gardening-item-actions">
            {(!reference || withdraw) && <Button variant="tonal" size="sm" disabled={disabled} loading={busyId === expanded.proposalId}
              onClick={() => void decide(expanded, 'accept')}>{withdraw ? '移除这条链接' : '采纳这一处'}</Button>}
            <Button variant="text" size="sm" disabled={disabled} onClick={() => void decide(expanded, 'dismiss')}>
              {reference && !withdraw ? '保留原文，不再提醒' : '保留我的原样'}
            </Button>
          </div>
        </div>
        {yellow.length > 1 && <div className="calm-gardening-dots" style={{ flexWrap: 'wrap' }} role="tablist" aria-label="其余整理建议">
          {yellow.map((p, index) => <button key={p.proposalId} type="button" role="tab" aria-selected={p.proposalId === expandedId}
            className={'calm-gardening-dot' + (p.proposalId === expandedId ? ' calm-gardening-dot-active' : '')}
            aria-label={`第 ${index + 1} 条整理建议`} onClick={() => setActiveId(p.proposalId)} />)}
        </div>}
      </>}
      {green.length > 0 && <div className="calm-gardening-green">
        <h4>近期可撤回的自动整理</h4>
        <ul>
          {green.slice(0, 6).map((item, index) => <li key={item.actionId} className="calm-gardening-green-item"
            style={{ overflowWrap: 'anywhere', overflowX: 'auto' }}>
            <span><MathLabel text={item.title} /> · <MathLabel text={item.reason} /></span>
            <Button variant="text" size="sm" disabled={disabled} aria-label={`撤回第 ${index + 1} 项自动整理`}
              onClick={() => undoGreen(item)}>撤回</Button>
          </li>)}
        </ul>
      </div>}
    </SurfaceCard>
  );
}
