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

const YELLOW_KIND_META: Record<CalmGardeningYellowKind, { readonly label: string; readonly hint: string }> = {
  merge_duplicate_concepts: { label: '重复概念合并', hint: '将名称相近的重复概念收敛为同一条目' },
  propose_emergency_card: { label: '应急速查卡', hint: '将反复出现的错题笔记整理为考前速查卡' },
  cleanup_dangling_reference: { label: '断链引用清理', hint: '清理已失效或指向已删除内容的悬空引用' },
  propose_split_coarse_concept: { label: '粗粒度概念拆分', hint: '将关联题目过多的宽泛概念拆分为更清晰的子概念' },
  retire_playbook: { label: '策略卡退场', hint: '将不再适用的旧策略卡归档' },
};

const ALL_CORE_YELLOW_KINDS: readonly CalmGardeningYellowKind[] = [
  'merge_duplicate_concepts',
  'propose_emergency_card',
  'cleanup_dangling_reference',
  'propose_split_coarse_concept',
];

/**
 * Calm, zero-red-dot knowledge-base gardening panel displaying all 4 yellow-light proposal types
 * from GET /api/kb/gardening with explicit approve / dismiss / undo controls.
 */
export function CalmGardeningPanel({
  onChanged,
}: {
  readonly onChanged?: (() => void) | undefined;
}) {
  const [plan, setPlan] = useState<GardeningPlanResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError('');
    try {
      const next = await api<GardeningPlanResponse>('/kb/gardening', signal ? { signal, cache: 'no-store' } : { cache: 'no-store' });
      if (!signal?.aborted) setPlan(next);
    } catch (failure) {
      if (!signal?.aborted) {
        setError(failure instanceof ApiError ? failure.message : '暂时无法读取知识库整理建议。');
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function decide(proposal: CalmGardeningYellowProposal, action: 'accept' | 'dismiss') {
    if (busyId) return;
    setBusyId(proposal.proposalId);
    setError('');
    setNotice('');
    try {
      await api('/kb/gardening/actions', {
        method: 'POST',
        body: {
          requestId: requestId(),
          action,
          proposalId: proposal.proposalId,
          proposalKind: proposal.proposalKind,
          suggestedCommand: proposal.suggestedCommand,
          targetIds: proposal.targetIds,
          ...(proposal.targetRevisions ? { targetRevisions: proposal.targetRevisions } : {}),
        },
      });
      setNotice(action === 'accept' ? `已确认执行「${proposal.title}」。` : `已暂不处理「${proposal.title}」。`);
      await load();
      onChanged?.();
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : '整理建议操作未能完成，请重试。');
    } finally {
      setBusyId(null);
    }
  }

  async function undoGreen(actionItem: CalmGardeningGreenAction) {
    if (busyId || !actionItem.undo_token) return;
    setBusyId(actionItem.actionId);
    setError('');
    setNotice('');
    try {
      await api('/kb/gardening/undo', {
        method: 'POST',
        body: {
          requestId: requestId(),
          actionId: actionItem.actionId,
          undo_token: actionItem.undo_token,
        },
      });
      setNotice(`已撤回自动整理「${actionItem.title}」。`);
      await load();
      onChanged?.();
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : '暂时无法撤回该整理操作。');
    } finally {
      setBusyId(null);
    }
  }

  const yellow = plan?.yellow ?? [];
  const green = (plan?.green ?? []).filter((item) => Boolean(item.undo_token));
  const calmBadge = formatCalmBadgeCount(yellow.length);
  const triageItems: readonly TriageItem[] = yellow.map(p => ({ id: p.proposalId, title: p.title, detail: p.summary }));
  const onTriageDecision = (item: TriageItem, action: TriageAction) => {
    const target = yellow.find(p => p.proposalId === item.id);
    if (!target || action === 'defer') return;
    void decide(target, action === 'keep' ? 'accept' : 'dismiss');
  };
  const countsByKind = new Map<CalmGardeningYellowKind, number>();
  for (const item of yellow) {
    countsByKind.set(item.proposalKind, (countsByKind.get(item.proposalKind) ?? 0) + 1);
  }

  return (
    <SurfaceCard as="section" tone="low" pad="compact" className="calm-gardening-panel" aria-label="知识库整理建议">
      <div className="calm-gardening-head">
        <div>
          <h3>知识库整理建议{calmBadge > 0 ? ` · ${calmBadge}` : ''}</h3>
          <p className="field-help">所有黄灯整理均需你主动确认，不会打扰学习节奏或自动删除你的原创内容。</p>
        </div>
        <Button variant="text" size="sm" disabled={loading} onClick={() => void load()}>
          刷新
        </Button>
      </div>

      <div className="calm-gardening-kinds" role="list" aria-label="四类黄灯整理覆盖状态">
        {ALL_CORE_YELLOW_KINDS.map((kind) => {
          const meta = YELLOW_KIND_META[kind];
          const count = countsByKind.get(kind) ?? 0;
          return (
            <Chip key={kind} tone={count > 0 ? 'amber' : 'sage'}>
              {meta.label} · {count > 0 ? `${count} 项待确认` : '已清爽'}
            </Chip>
          );
        })}
        {(countsByKind.get('retire_playbook') ?? 0) > 0 && (
          <Chip tone="amber">
            {YELLOW_KIND_META.retire_playbook.label} · {countsByKind.get('retire_playbook')} 项待确认
          </Chip>
        )}
      </div>

      {notice && <Banner tone="sage">{notice}</Banner>}
      {error && <Banner tone="danger">{error}</Banner>}
      {loading && !plan && <p className="field-help" role="status">正在整理知识库建议…</p>}

      {!loading && yellow.length === 0 && (
        <p className="field-help">当前没有需要确认的整理建议，重复概念、速查卡、断链与概念拆分均处于清爽状态。</p>
      )}

      {yellow.length > 0 && (
        <>
          <TriageFlow items={triageItems} onDecision={onTriageDecision} />
          <ul className="calm-gardening-list">
          {yellow.map((proposal) => {
            const meta = YELLOW_KIND_META[proposal.proposalKind] ?? { label: '整理建议', hint: '' };
            const isBusy = busyId === proposal.proposalId;
            return (
              <li key={proposal.proposalId} className="calm-gardening-item">
                <div className="calm-gardening-item-copy">
                  <div className="calm-gardening-item-head">
                    <Chip tone="amber">{meta.label}</Chip>
                    <strong>{proposal.title}</strong>
                  </div>
                  <p>{proposal.summary}</p>
                </div>
                <div className="calm-gardening-item-actions">
                  <Button
                    variant="tonal"
                    size="sm"
                    disabled={busyId !== null}
                    loading={isBusy}
                    onClick={() => void decide(proposal, 'accept')}
                  >
                    确认整理
                  </Button>
                  <Button
                    variant="text"
                    size="sm"
                    disabled={busyId !== null}
                    onClick={() => void decide(proposal, 'dismiss')}
                  >
                    暂不处理
                  </Button>
                </div>
              </li>
            );
          })}
          </ul>
        </>
      )}

      {green.length > 0 && (
        <div className="calm-gardening-green">
          <h4>近期可撤回的自动整理</h4>
          <ul>
            {green.slice(0, 6).map((item) => (
              <li key={item.actionId} className="calm-gardening-green-item">
                <span>{item.title} · {item.reason}</span>
                <Button
                  variant="text"
                  size="sm"
                  disabled={busyId !== null}
                  onClick={() => void undoGreen(item)}
                >
                  撤回
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </SurfaceCard>
  );
}
