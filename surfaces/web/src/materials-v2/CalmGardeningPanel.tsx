import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, requestId } from '../api';
import { Banner, Button, Chip, SurfaceCard } from '../ui';
import { formatCalmBadgeCount, TriageFlow, type TriageAction, type TriageItem } from '../ui/DeepWorkKit';

export type CalmGardeningYellowKind =
  | 'merge_duplicate_concepts'
  | 'propose_emergency_card'
  | 'cleanup_dangling_reference'
  | 'propose_split_coarse_concept'
  | 'retire_playbook';

export type CalmGardeningYellowProposal = {
  readonly proposalId: string;
  readonly tier?: 'yellow';
  readonly proposalKind: CalmGardeningYellowKind;
  readonly title: string;
  readonly summary: string;
  readonly suggestedCommand: string;
  readonly targetIds: readonly string[];
  readonly targetRevisions?: readonly number[];
  readonly detail?: {
    readonly keepEntityName?: string;
    readonly mergeEntityName?: string;
    readonly noteCount?: number;
    readonly linkedQuestionCount?: number;
    readonly danglingReason?: string;
    readonly recommendedArtifact?: string;
  };
};

export type CalmGardeningGreenAction = {
  readonly actionId: string;
  readonly title: string;
  readonly reason: string;
  readonly undo_token?: string;
  readonly reversible?: boolean;
};

type GardeningPlanResponse = {
  readonly yellow?: readonly CalmGardeningYellowProposal[];
  readonly green?: readonly CalmGardeningGreenAction[];
};

const YELLOW_LABELS: Record<CalmGardeningYellowKind, string> = {
  merge_duplicate_concepts: '重复概念合并',
  propose_emergency_card: '应急速查卡',
  cleanup_dangling_reference: '失效引用清理',
  propose_split_coarse_concept: '粗粒度概念拆分',
  retire_playbook: '策略卡退场',
};

const CORE_KINDS: readonly CalmGardeningYellowKind[] = [
  'merge_duplicate_concepts',
  'propose_emergency_card',
  'cleanup_dangling_reference',
  'propose_split_coarse_concept',
];

function uniqueNames(parts: readonly string[]): string[] {
  return [...new Set(parts.map(s => s.trim()).filter(Boolean))].slice(0, 16);
}

export function defaultSplitChildren(
  proposal: Pick<CalmGardeningYellowProposal, 'title' | 'detail'>,
): readonly { readonly name: string }[] {
  const base = proposal.title.replace(/^拆分粗粒度概念[:：]\s*/, '').trim() || proposal.detail?.keepEntityName?.trim() || '核心概念';
  const natural = uniqueNames(base.split(/[与和及/／·、]+/));
  return natural.length >= 2 ? natural.map(name => ({ name })) : [{ name: `${base}·基础概念` }, { name: `${base}·综合应用` }];
}

export function buildSplitConceptChildren(
  proposal: Pick<CalmGardeningYellowProposal, 'title' | 'detail'>,
  rawInput?: string,
): readonly { readonly name: string }[] {
  return rawInput === undefined ? defaultSplitChildren(proposal) : uniqueNames(rawInput.split(/[\n,，、;；]+/)).map(name => ({ name }));
}

export function CalmGardeningPanel({ onChanged }: { readonly onChanged?: (() => void) | undefined }) {
  const [plan, setPlan] = useState<GardeningPlanResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [splitDrafts, setSplitDrafts] = useState<Record<string, string>>({});

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError('');
    try {
      const next = await api<GardeningPlanResponse>('/kb/gardening', signal ? { signal, cache: 'no-store' } : { cache: 'no-store' });
      if (!signal?.aborted) setPlan(next);
    } catch (err) {
      if (!signal?.aborted) setError(err instanceof ApiError ? err.message : '暂时无法读取知识库整理建议。');
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function runAction(id: string, path: string, body: Record<string, unknown>, okMsg: string, errMsg: string) {
    if (busyId) return;
    setBusyId(id);
    setError('');
    setNotice('');
    try {
      await api(path, { method: 'POST', body: { requestId: requestId(), ...body } });
      setNotice(okMsg);
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : errMsg);
    } finally {
      setBusyId(null);
    }
  }

  const decide = (p: CalmGardeningYellowProposal, action: 'accept' | 'dismiss') => {
    let splitPayload: Record<string, unknown> = {};
    if (action === 'accept' && p.proposalKind === 'propose_split_coarse_concept') {
      const children = buildSplitConceptChildren(p, splitDrafts[p.proposalId]);
      if (children.length < 2 || children.length > 16) {
        setError('拆分概念需要提供 2–16 个子概念名称（用顿号或逗号分隔）。');
        return Promise.resolve();
      }
      splitPayload = { children };
    }
    return runAction(
      p.proposalId,
      '/kb/gardening/actions',
      {
        action,
        proposalId: p.proposalId,
        proposalKind: p.proposalKind,
        suggestedCommand: p.suggestedCommand,
        targetIds: p.targetIds,
        ...(p.targetRevisions ? { targetRevisions: p.targetRevisions } : {}),
        ...splitPayload,
      },
      action === 'accept' ? `已确认执行「${p.title}」。` : `已暂不处理「${p.title}」。`,
      '整理建议操作未能完成，请重试。',
    );
  };

  const undoGreen = (item: CalmGardeningGreenAction) => {
    if (!item.undo_token) return;
    void runAction(
      item.actionId,
      '/kb/gardening/undo',
      { actionId: item.actionId, undo_token: item.undo_token },
      `已撤回自动整理「${item.title}」。`,
      '暂时无法撤回该整理操作。',
    );
  };

  const yellow = plan?.yellow ?? [];
  const green = (plan?.green ?? []).filter(item => Boolean(item.undo_token));
  const calmBadge = formatCalmBadgeCount(yellow.length);
  const triageItems: readonly TriageItem[] = yellow.map(p => ({ id: p.proposalId, title: p.title, detail: p.summary }));
  const countsByKind = new Map<CalmGardeningYellowKind, number>();
  for (const item of yellow) countsByKind.set(item.proposalKind, (countsByKind.get(item.proposalKind) ?? 0) + 1);
  const visibleKinds = (countsByKind.get('retire_playbook') ?? 0) > 0 ? [...CORE_KINDS, 'retire_playbook' as const] : CORE_KINDS;

  return (
    <SurfaceCard as="section" tone="low" pad="compact" className="calm-gardening-panel" aria-label="知识库整理建议">
      <div className="calm-gardening-head">
        <div>
          <h3>知识库整理建议{calmBadge > 0 ? ` · ${calmBadge}` : ''}</h3>
          <p className="field-help">所有整理建议均需你主动确认，不会打扰学习节奏或自动删除你的原创内容。</p>
        </div>
        <Button variant="text" size="sm" disabled={loading} onClick={() => void load()}>刷新</Button>
      </div>

      <div className="calm-gardening-kinds" role="list" aria-label="四类整理建议状态">
        {visibleKinds.map(kind => {
          const count = countsByKind.get(kind) ?? 0;
          return <Chip key={kind} tone={count > 0 ? 'amber' : 'sage'}>{YELLOW_LABELS[kind]} · {count > 0 ? `${count} 项待确认` : '已清爽'}</Chip>;
        })}
      </div>

      {notice && <Banner tone="sage">{notice}</Banner>}
      {error && <Banner tone="danger">{error}</Banner>}
      {loading && !plan && <p className="field-help" role="status">正在整理知识库建议…</p>}
      {!loading && yellow.length === 0 && (
        <p className="field-help">当前没有需要确认的整理建议，重复概念、速查卡、失效引用与概念拆分均处于清爽状态。</p>
      )}

      {yellow.length > 0 && (
        <>
          <TriageFlow
            items={triageItems}
            onDecision={(item: TriageItem, action: TriageAction) => {
              const target = yellow.find(p => p.proposalId === item.id);
              if (target && action !== 'defer') void decide(target, action === 'keep' ? 'accept' : 'dismiss');
            }}
          />
          <ul className="calm-gardening-list">
            {yellow.map(proposal => (
              <li key={proposal.proposalId} className="calm-gardening-item">
                <div className="calm-gardening-item-copy">
                  <div className="calm-gardening-item-head">
                    <Chip tone="amber">{YELLOW_LABELS[proposal.proposalKind] ?? '整理建议'}</Chip>
                    <strong>{proposal.title}</strong>
                  </div>
                  <p>{proposal.summary}</p>
                  {proposal.proposalKind === 'propose_split_coarse_concept' && (
                    <input
                      type="text" className="calm-gardening-split-input" aria-label="拆分后的子概念名称"
                      placeholder="用顿号或逗号分隔 2–16 个子概念"
                      value={splitDrafts[proposal.proposalId] ?? defaultSplitChildren(proposal).map(c => c.name).join('、')}
                      onChange={e => setSplitDrafts(prev => ({ ...prev, [proposal.proposalId]: e.target.value }))}
                    />
                  )}
                </div>
                <div className="calm-gardening-item-actions">
                  <Button
                    variant="tonal" size="sm" disabled={busyId !== null} loading={busyId === proposal.proposalId}
                    onClick={() => void decide(proposal, 'accept')}
                  >确认整理</Button>
                  <Button variant="text" size="sm" disabled={busyId !== null} onClick={() => void decide(proposal, 'dismiss')}>暂不处理</Button>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}

      {green.length > 0 && (
        <div className="calm-gardening-green">
          <h4>近期可撤回的自动整理</h4>
          <ul>
            {green.slice(0, 6).map(item => (
              <li key={item.actionId} className="calm-gardening-green-item">
                <span>{item.title} · {item.reason}</span>
                <Button variant="text" size="sm" disabled={busyId !== null} onClick={() => undoGreen(item)}>撤回</Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </SurfaceCard>
  );
}
