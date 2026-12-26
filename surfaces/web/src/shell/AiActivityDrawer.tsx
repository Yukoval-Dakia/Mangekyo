import { mapDollarMath, splitMathExcerpt } from '@mangekyo/presentation-runtime/mkx';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import '../companion.css';
import { ApiError, apiPost, runResearchMaintenance } from '../api';
import { Icon } from '../icons';
import { maintenanceError, maintenanceResult } from '../maintenance-result';
import { foldTexEscapes, normalizeMathDelimiters } from '../math-blocks';
import { MathLabel } from '../math-text';
import { proposalChanged, subscribeProposals } from '../proposal-events';
import { formatUsdMicros } from '../shared/format-time';
import { isSafeInternalHref } from '../shared/safe-navigation';
import {
  Banner,
  Button,
  CalmEmptyCard,
  Chip,
  DialogHost,
  Disclosure,
  IconButton,
  LoadingIndicator,
  SegmentedItem,
  SegmentedList,
  SurfaceCard,
} from '../ui';
import { OrchestratorSessionPanel } from './OrchestratorSessionPanel';
import {
  callModelName,
  callRoutingDetails,
  callTokenText,
  summarizeUsageTokens,
  useAiActivity,
  type AiActivity,
  type AiHandoffItem,
  type AiPendingProposalItem,
  type AiRecentToolItem,
  type AiRunningItem,
  type AiUsageCallItem,
} from './aiActivity';

const ULID_SUFFIX = /\s*[·•-]?\s*(?:garden:)?[0-9A-HJKMNP-TV-Z]{26}\b/g;
const CMD_SUFFIX = /\s*[·•-]\s*[a-z][a-z0-9_]*\.[A-Za-z0-9_]+$/;
const RAW_SLUG = /^[a-z0-9]+(?:[-_.:][a-z0-9]+)+$/i;

const KIND_LABELS: Readonly<Record<string, string>> = {
  teaching: '同伴对话',
  research: '后台教研',
  retention: '记忆保持',
  intake: '文档提取',
  assessment: '自动评阅',
  verification: '题库核验',
};
const STATE_LABELS: Readonly<Record<string, string>> = { running: '进行中', queued: '排队中', waiting: '等待中', blocked: '已暂停' };
const HANDOFF_CHANNELS: Readonly<Record<string, string>> = {
  night_chain: '后台学习整理',
  research: '后台学习整理',
  retention: '记忆保持',
  external_source: '外部来源同步',
  notion: '外部来源同步',
};
const HANDOFF_STATUS: Readonly<Record<string, string>> = {
  completed: '已完成',
  ready: '已就绪',
  synced: '已同步',
  observed: '已核对',
  confirmed: '已确认',
  missed: '未命中',
  failed: '未完成',
};
const PROPOSAL_KINDS: Readonly<Record<string, string>> = {
  knowledge_edge: '图谱关联',
  graph_evolution: '图谱整理',
  knowledge_entity: '知识概念',
  textbook_patch: '教材修订',
  question_draft: '题库草稿',
  question_meta: '题目补充',
};
const USAGE_CALL_LABELS: Readonly<Record<string, string>> = {
  'vision-ocr': '试卷视觉识题',
  'workbook-rubric': '作业评阅',
  'teaching-model': '同伴对话',
  'intake-mineru': '云端文档提取',
  'research-worker-v1': '后台教研执行',
  'background-research-scout-v1': '后台教研探查',
  'question-independent-solve': '题库独立解答',
  'question-contract-validation': '题库格式校验',
  'question-meta-gardening': '题库信息整理',
  'external-source-denial': '外部来源访问拦截',
  'external-source-request': '外部来源同步',
  'notion-access-denial': '外部来源访问拦截',
  'notion-request': '外部来源同步',
  'onboarding-setup': '学习画像初始化',
  'knowledge-maintenance-v1': '知识库巡检维护',
  'knowledge-maintenance-call-v1': '知识库巡检维护',
};

const isSpaHref = (href: string | null | undefined): href is string => typeof href === 'string' && isSafeInternalHref(href);
const cleanTitle = (text: string) => text.replace(ULID_SUFFIX, '').replace(CMD_SUFFIX, '').trim() || text;
const runningKind = (item: AiRunningItem) => (item.slotType?.includes('Feedback') ? 'teaching' : item.kind);
const isBlocked = (item: AiRunningItem) => (item.state ?? item.status ?? '') === 'blocked';
const runningHref = (item: AiRunningItem) => {
  if (isSpaHref(item.href)) return item.href;
  const k = runningKind(item);
  return k === 'teaching'
    ? '/companion'
    : k === 'intake'
      ? '/materials'
      : k === 'research' || k === 'retention'
        ? '/today'
        : '/me?section=models';
};
const runningTitle = (item: AiRunningItem) => {
  const t = cleanTitle(item.title ?? '');
  return !t || /^[a-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(t) ? (KIND_LABELS[runningKind(item)] ?? '后台整理') : t;
};

type DrawerRowItem = {
  key: string;
  title: string;
  titleNode?: ReactNode;
  accessibleLabel?: string;
  href?: string | null | undefined;
  chip?: ReactNode;
  meta?: ReactNode;
  extra?: ReactNode;
};

type HandoffGroup = {
  readonly key: string;
  readonly label: string;
  readonly items: readonly DrawerRowItem[];
};

function splitMathChunks(text: string, splitArrow: boolean, splitMeta: boolean): string[] {
  const parts = splitArrow ? text.split(/( → )/) : splitMeta ? text.split(/( · )/) : [text];
  return parts.flatMap(part =>
    (splitArrow && part === ' → ') || (splitMeta && part === ' · ') ? [part] : splitMathExcerpt(part),
  );
}

function InlineMathText({
  text,
  splitArrow = false,
  splitMeta = false,
}: {
  text: string;
  splitArrow?: boolean;
  splitMeta?: boolean;
}) {
  const runs = splitMathChunks(text, splitArrow, splitMeta);
  return <>{runs.map((part, i) => <MathLabel key={i} text={part} />)}</>;
}

function accessibleMathLabel(text: string, splitArrow = false): string {
  const runs = splitMathChunks(text, splitArrow, false);
  return runs
    .map(part => {
      const normalized = part.includes('\\') ? normalizeMathDelimiters(foldTexEscapes(part)) : part;
      return mapDollarMath(
        normalized,
        plain => plain.replace(/\\\$/g, '$'),
        span => {
          const width = span.startsWith('$$') ? 2 : 1;
          return span.slice(width, -width).trim();
        },
      ).join('');
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}

function DrawerRow({ row, onNavigate }: { row: DrawerRowItem; onNavigate: (href: string) => void }) {
  const ariaLabel = row.accessibleLabel && row.accessibleLabel !== row.title ? row.accessibleLabel : undefined;
  return (
    <SegmentedItem>
      <div className="ai-drawer-row">
        <div className="ai-drawer-row-head">
          {isSpaHref(row.href) ? (
            <a
              href={row.href}
              aria-label={ariaLabel}
              onClick={e => {
                e.preventDefault();
                onNavigate(row.href!);
              }}
            >
              {row.titleNode ?? row.title}
            </a>
          ) : (
            <strong>{row.titleNode ?? row.title}</strong>
          )}
          {row.chip}
        </div>
        {row.meta && <span className="ai-drawer-meta">{row.meta}</span>}
        {row.extra}
      </div>
    </SegmentedItem>
  );
}

function DrawerListSection({
  title,
  count,
  label,
  items,
  notice,
  footer,
  onNavigate,
}: {
  title: string;
  count?: number;
  label?: string;
  items: readonly DrawerRowItem[];
  notice?: ReactNode;
  footer?: ReactNode;
  onNavigate: (href: string) => void;
}) {
  if (!items.length) return null;
  return (
    <section className="ai-drawer-section">
      <div className="ai-drawer-section-head">
        <h3>{title}</h3>
        {count !== undefined && <span className="ai-drawer-meta tnum">{count} 项</span>}
      </div>
      {notice}
      <SegmentedList ariaLabel={label ?? title}>
        {items.map(row => (
          <DrawerRow key={row.key} row={row} onNavigate={onNavigate} />
        ))}
      </SegmentedList>
      {footer}
    </section>
  );
}

function handoffGroupOf(item: AiHandoffItem): { key: string; label: string } {
  const title = cleanTitle(item.title || '');
  if (title === '前台学习交班') return { key: 'foreground', label: '前台学习交班' };
  const channel = item.channel ?? item.kind ?? '';
  if (channel === 'retention') return { key: 'retention', label: '记忆保持' };
  if (channel === 'external_source' || channel === 'notion') {
    return { key: 'external_source', label: '外部来源同步' };
  }
  return { key: 'research', label: '后台学习整理' };
}

function groupHandoffs(items: readonly AiHandoffItem[]): HandoffGroup[] {
  const map = new Map<string, { key: string; label: string; items: DrawerRowItem[] }>();
  for (const item of items) {
    const group = handoffGroupOf(item);
    const title = cleanTitle(item.title || item.summary);
    const metaText = [
      item.title && item.summary && item.summary !== item.title ? item.summary : null,
      HANDOFF_CHANNELS[item.channel ?? item.kind ?? ''] ?? '后台整理',
      HANDOFF_STATUS[item.status] ?? '已记录',
      typeof item.basisCount === 'number' && item.basisCount > 0 ? `依据 ${item.basisCount} 条` : null,
    ]
      .filter(Boolean)
      .join(' · ');
    const row: DrawerRowItem = {
      key: item.id,
      title,
      titleNode: <InlineMathText text={title} />,
      accessibleLabel: accessibleMathLabel(title),
      href: item.href,
      meta: metaText ? <InlineMathText text={metaText} splitMeta /> : undefined,
    };
    const prev = map.get(group.key);
    if (prev) prev.items.push(row);
    else map.set(group.key, { key: group.key, label: group.label, items: [row] });
  }
  return Array.from(map.values());
}

function HandoffSection({
  total,
  groups,
  onNavigate,
}: {
  total: number;
  groups: readonly HandoffGroup[];
  onNavigate: (href: string) => void;
}) {
  if (!total) return null;
  return (
    <section className="ai-drawer-section">
      <div className="ai-drawer-section-head">
        <h3>后台学习整理</h3>
        <span className="ai-drawer-meta tnum">{total} 项</span>
      </div>
      <div className="ai-drawer-group-list">
        {groups.map(group => (
          <Disclosure
            key={group.key}
            variant="card"
            summary={
              <span className="ai-drawer-group-summary">
                <span>{group.label}</span>
                <span className="ai-drawer-meta tnum">{group.items.length} 项</span>
              </span>
            }
          >
            <SegmentedList ariaLabel={`${group.label}明细`}>
              {group.items.map(row => (
                <DrawerRow key={row.key} row={row} onNavigate={onNavigate} />
              ))}
            </SegmentedList>
          </Disclosure>
        ))}
      </div>
    </section>
  );
}

function groupRunning(items: readonly AiRunningItem[], keyOf: (item: AiRunningItem) => string) {
  const map = new Map<string, { key: string; item: AiRunningItem; count: number }>();
  for (const item of items) {
    const key = keyOf(item);
    const prev = map.get(key);
    if (prev) prev.count += 1;
    else map.set(key, { key, item, count: 1 });
  }
  return Array.from(map.values());
}

const usageCallLabel = (call: AiUsageCallItem) => {
  const raw = (call.label ?? call.purpose ?? '').trim();
  return !raw ? '模型调用' : (USAGE_CALL_LABELS[raw] ?? (raw.startsWith('model:') || RAW_SLUG.test(raw) ? '教研模型调用' : raw));
};

function usageCallMeta(call: AiUsageCallItem) {
  const st = call.state ?? call.status;
  const tokens = callTokenText(call);
  return [
    callModelName(call),
    ...callRoutingDetails(call),
    st === 'done' ? '已完成' : st === 'started' ? '进行中' : st === 'unknown' ? '状态待确认' : null,
    tokens ? (/\btokens$/i.test(tokens) ? tokens : `${tokens} tokens`) : null,
    formatUsdMicros(call.actualMicros ?? call.costMicros),
  ]
    .filter(Boolean)
    .join(' · ');
}

function usageHeadline(activity: AiActivity) {
  const spent = activity.usage.spentMicros;
  const summary = summarizeUsageTokens(activity.usage.recentCalls);
  if (spent === 0 && summary) {
    return {
      metric: summary.countedCalls ? `已记录 ${summary.total.toLocaleString('zh-CN')} tokens` : '用量明细待记录',
      hint: summary.modelNames.join('、') || null,
      summary,
    };
  }
  return { metric: spent ? `已结算 ${formatUsdMicros(spent)}` : '暂无费用记录', hint: null, summary };
}

function recentToolHeadline(item: AiRecentToolItem) {
  if (Array.isArray(item.tools) && item.tools.length > 0) {
    const total = item.toolCount ?? item.tools.length;
    return total > 3 ? `${item.tools.slice(0, 3).join('、')} 等 ${total} 项` : item.tools.slice(0, 3).join('、');
  }
  if (item.summary) return item.summary;
  if (item.tool && !RAW_SLUG.test(item.tool)) return item.tool;
  return typeof item.toolCount === 'number' && item.toolCount > 0 ? `使用 ${item.toolCount} 项学习工具` : '本轮对话记录';
}

function resolveProposalHref(item: AiPendingProposalItem) {
  if (isSpaHref(item.actionPath)) return item.actionPath;
  if (isSpaHref(item.actions?.inspect?.path)) return item.actions.inspect.path;
  if (item.kind === 'textbook_patch') return '/textbooks';
  if (item.kind === 'question_draft' || item.kind === 'question_meta') return '/materials?tab=bank';
  return item.kind === 'knowledge_edge' || item.kind === 'graph_evolution' || item.kind === 'knowledge_entity' ? '/materials?tab=graph' : null;
}

type Decision = 'accept' | 'reject';

function mergeConfirmation(item: AiPendingProposalItem) {
  if (item.kind !== 'graph_evolution' && item.kind !== 'knowledge_entity') return;
  if (item.diff?.op !== 'merge' || !item.targetRef) return;
  const { targetIds, targetRevisions } = item.diff;
  if (!Array.isArray(targetIds) || targetIds.length !== 2 || targetIds[0] === targetIds[1] ||
      !targetIds.every(id => typeof id === 'string' && id.length > 0) || targetIds[0] !== item.targetRef.id ||
      !Array.isArray(targetRevisions) || targetRevisions.length !== 2 || targetRevisions[0] !== item.targetRef.rev ||
      !targetRevisions.every(rev => Number.isSafeInteger(rev) && rev > 0)) return;
  return { targetIds, targetRevisions };
}

function canDecideProposal(item: AiPendingProposalItem): boolean {
  if (item.kind !== 'knowledge_edge' && item.kind !== 'question_meta' && !mergeConfirmation(item)) return false;
  const encoded = encodeURIComponent(item.id);
  return (
    item.actions?.accept?.method === 'POST' &&
    item.actions.accept.path === `/api/proposals/${encoded}/accept` &&
    item.actions?.reject?.method === 'POST' &&
    item.actions.reject.path === `/api/proposals/${encoded}/reject`
  );
}

function ProposalActions({
  disabled,
  itemLabel,
  merge,
  onDecision,
}: {
  merge: boolean;
  disabled: boolean;
  itemLabel: string;
  onDecision: (choice: Decision) => void;
}) {
  const [choice, choose] = useState<Decision>();
  const groupRef = useRef<HTMLDivElement>(null);
  const prevChoice = useRef<Decision | undefined>(undefined);
  const focusOnCancel = useRef(false);

  useEffect(() => {
    if (choice && !prevChoice.current) {
      groupRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    } else if (!choice && focusOnCancel.current) {
      focusOnCancel.current = false;
      groupRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    }
    prevChoice.current = choice;
  }, [choice]);

  return (
    <div ref={groupRef} className="ai-drawer-actions" role="group" aria-label={`处理建议：${itemLabel}`}>
      {choice ? (
        <>
          <Button
            size="sm"
            variant="filled"
            disabled={disabled}
            onClick={() => {
              const selected = choice;
              focusOnCancel.current = false;
              choose(undefined);
              onDecision(selected);
            }}
          >
            {choice === 'accept' ? (merge ? '确认合并' : '确认采纳') : '确认拒绝'}
          </Button>
          <Button
            size="sm"
            variant="text"
            disabled={disabled}
            onClick={() => {
              focusOnCancel.current = true;
              choose(undefined);
            }}
          >
            取消
          </Button>
        </>
      ) : (
        <>
          <Button size="sm" variant="tonal" disabled={disabled} onClick={() => choose('accept')}>
            {merge ? '合并概念' : '采纳'}
          </Button>
          <Button size="sm" variant="text" disabled={disabled} onClick={() => choose('reject')}>拒绝</Button>
        </>
      )}
    </div>
  );
}

export function AiActivityDrawer({
  open,
  onClose,
  onNavigate,
}: {
  open: boolean;
  onClose: () => void;
  onNavigate: (href: string) => void;
}) {
  const [maintenanceBusy, setMaintenanceBusy] = useState(false);
  const [maintenanceNote, setMaintenanceNote] = useState('');
  const resource = useAiActivity({
    enabled: open,
    pollIntervalMs: 30_000,
    requireFreshAccess: true,
    subscribe: subscribeProposals,
  });
  const [visibleCount, setVisibleCount] = useState(8);
  const [reviewNote, setReviewNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [settledIds, setSettledIds] = useState<ReadonlySet<string>>(() => new Set());
  const sending = useRef(false);
  const settledRef = useRef(new Set<string>());

  useEffect(() => {
    const liveIds = new Set((resource.activity?.pendingProposals ?? []).map(item => item.id));
    let changed = false;
    for (const id of settledRef.current) {
      if (!liveIds.has(id)) {
        settledRef.current.delete(id);
        changed = true;
      }
    }
    if (changed) setSettledIds(new Set(settledRef.current));
  }, [resource.activity]);

  async function decide(item: AiPendingProposalItem, decision: Decision) {
    const path = `/proposals/${encodeURIComponent(item.id)}/${decision}`;
    if (sending.current || settledRef.current.has(item.id) || !canDecideProposal(item)) return;
    sending.current = true;
    setBusy(true);
    setReviewNote('');
    try {
      const body = decision === 'accept' ? mergeConfirmation(item) : undefined;
      const result = await apiPost<{ status: string }>(path, body ?? {});
      const createEdge = item.kind === 'knowledge_edge' && item.commandType !== 'content.withdrawKnowledgeEdge';
      const expected = decision === 'reject' ? 'rejected' : createEdge ? 'saved' : 'confirmed';
      settledRef.current.add(item.id);
      setSettledIds(new Set(settledRef.current));
      setReviewNote(
        result.status !== expected
          ? '建议已失效，请查看最新列表。'
          : decision === 'accept'
            ? '已采纳这条建议。'
            : '已拒绝这条建议。',
      );
    } catch (error) {
      setReviewNote(
        error instanceof ApiError && error.status === 409
          ? '建议或来源已变化，请重新核对。'
          : '暂时无法确认处理结果，请核对最新列表。',
      );
    } finally {
      sending.current = false;
      setBusy(false);
      proposalChanged.dispatch();
    }
  }

  async function runMaintenance() {
    if (maintenanceBusy) return;
    setMaintenanceBusy(true);
    setMaintenanceNote('');
    try {
      const r = await runResearchMaintenance();
      setMaintenanceNote(maintenanceResult(r));
      resource.reload(true, true);
    } catch (error) {
      setMaintenanceNote(maintenanceError(error));
    } finally {
      setMaintenanceBusy(false);
    }
  }

  const ready = resource.data;
  const fallback = resource.fallback;
  const activity = resource.activity;
  const activeRunning = activity ? activity.running.filter(item => !isBlocked(item)) : [];
  const pausedTasks = activity ? activity.running.filter(item => isBlocked(item) && runningKind(item) !== 'teaching') : [];
  const quiet = Boolean(
    activity &&
      activeRunning.length +
        pausedTasks.length +
        activity.handoffs.length +
        activity.recentTools.length +
        activity.pendingProposals.length ===
        0 &&
      !activity.orchestratorSession,
  );
  const headline = activity ? usageHeadline(activity) : null;

  const activeRows: DrawerRowItem[] = groupRunning(activeRunning, i =>
    [runningKind(i), runningTitle(i), runningHref(i), STATE_LABELS[i.state ?? i.status ?? ''] ?? '处理中'].join('\0'),
  ).map(({ key, item, count }) => {
    const title = runningTitle(item);
    const kindLabel = KIND_LABELS[runningKind(item)] ?? '后台整理';
    const st = STATE_LABELS[item.state ?? item.status ?? ''] ?? '处理中';
    return {
      key,
      title,
      href: runningHref(item),
      chip: (
        <Chip tone="sage" icon={<span className="m3-breathe" aria-hidden="true" />}>
          {count > 1 ? `${st} ×${count}` : st}
        </Chip>
      ),
      meta: title !== kindLabel ? kindLabel : undefined,
    };
  });

  const pausedRows: DrawerRowItem[] = groupRunning(pausedTasks, i => [runningKind(i), runningTitle(i), runningHref(i)].join('\0')).map(
    ({ key, item, count }) => {
      const href = runningHref(item);
      const st = STATE_LABELS[item.state ?? item.status ?? ''] ?? '已暂停';
      return {
        key,
        title: runningTitle(item),
        chip: <Chip tone="amber">{count > 1 ? `${st} ×${count}` : st}</Chip>,
        meta: href.startsWith('/papers/') ? '请打开原题，核对作答与批改状态。'
          : href.startsWith('/me') ? '请先核对模型连接与授权。' : '可前往对应页面核对状态。',
        extra: isSpaHref(href) ? (
          <Button variant="text" size="sm" href={href} onNavigate={onNavigate}>
            {href.startsWith('/me') ? '查看设置' : '前往查看'}
          </Button>
        ) : undefined,
      };
    },
  );

  const handoffGroups = groupHandoffs(activity?.handoffs ?? []);

  const proposals = activity?.pendingProposals ?? [];
  const proposalRows: DrawerRowItem[] = proposals.slice(0, visibleCount).map(item => {
    const titleText = cleanTitle(item.title);
    const isEdge = item.kind === 'knowledge_edge';
    const accessibleLabel = accessibleMathLabel(titleText, isEdge);
    return {
      key: item.id,
      title: titleText,
      titleNode: <InlineMathText text={titleText} splitArrow={isEdge} />,
      accessibleLabel,
      href: resolveProposalHref(item),
      chip: <Chip tone="info">{PROPOSAL_KINDS[item.kind] ?? '待确认'}</Chip>,
      meta: item.summary ? <InlineMathText text={item.summary} splitMeta /> : undefined,
      extra: canDecideProposal(item) ? (
        <ProposalActions
          key={JSON.stringify(mergeConfirmation(item))}
          merge={Boolean(mergeConfirmation(item))}
          disabled={busy || settledIds.has(item.id)}
          itemLabel={accessibleLabel}
          onDecision={choice => void decide(item, choice)}
        />
      ) : null,
    };
  });

  const toolRows: DrawerRowItem[] = (activity?.recentTools ?? []).map((item, i) => {
    const src =
      item.caseId === 'companion'
        ? '同伴对话'
        : item.caseId === 'diagnostic'
          ? '诊断课堂'
          : item.caseId === 'classroom'
            ? '课堂'
            : null;
    return {
      key: `${item.turnId}-${item.step ?? i}`,
      title: recentToolHeadline(item),
      href: item.href,
      meta: [
        src,
        `依据 ${item.basisCount ?? 0} 条`,
        item.writeCount && item.writeCount > 0 ? `更新 ${item.writeCount} 条` : null,
        item.model && item.model !== 'unknown' ? item.model : null,
      ]
        .filter(Boolean)
        .join(' · '),
    };
  });

  const fallbackRows: DrawerRowItem[] = fallback
    ? [
        {
          key: 'research',
          title: '后台学习整理',
          chip: <strong>{fallback.research.status === 'ready' ? (fallback.research.enabled ? '已开启' : '未开启') : '暂时不可用'}</strong>,
        },
        {
          key: 'today',
          title: '今日学习安排',
          chip: (
            <strong>
              {fallback.today.status === 'ready'
                ? fallback.today.resting
                  ? '今日休息'
                  : `${fallback.today.itemCount} 项（约 ${fallback.today.totalMinutes} 分钟）`
                : '暂时不可用'}
            </strong>
          ),
        },
        {
          key: 'workspace',
          title: '学习记录与授权',
          chip: (
            <strong>
              {fallback.workspace.status === 'ready'
                ? `${fallback.workspace.recordCount} 条记录 · 已授权 ${fallback.workspace.authorizedProviders} 个模型`
                : '暂时不可用'}
            </strong>
          ),
        },
        {
          key: 'chats',
          title: '近期同伴会话',
          chip: <strong>{fallback.conversations.status === 'ready' ? `${fallback.conversations.count} 段对话` : '暂时不可用'}</strong>,
        },
      ]
    : [];

  return (
    <DialogHost
      open={open}
      variant="side"
      onClose={onClose}
      showScrim={false}
      title="AI 运作"
      ariaLabel="AI 运作"
      subtitle={resource.refreshing ? '正在更新进度…' : '后台整理、工具记录与模型用量'}
      headerActions={
        <IconButton
          label="刷新状态"
          onClick={() => {
            setReviewNote('');
            settledRef.current.clear();
            setSettledIds(new Set());
            resource.reload(true, true);
          }}
          disabled={resource.refreshing}
        >
          <Icon name="history" />
        </IconButton>
      }
      footer={
        <div className="ai-drawer-footer">
          <span className="ai-drawer-meta">{maintenanceNote || '手动触发一次后台知识库整理'}</span>
          <Button variant="tonal" size="sm" loading={maintenanceBusy} onClick={() => void runMaintenance()}>
            {maintenanceBusy ? '正在巡检…' : '巡检知识库'}
          </Button>
        </div>
      }
    >
      {resource.loading && !ready && <LoadingIndicator label="正在读取教研团状态…" />}
      {resource.error && !ready && (
        <Banner
          tone="danger"
          action={
            <Button variant="text" size="sm" onClick={() => resource.reload(true, false)}>
              重试
            </Button>
          }
        >
          {resource.error.message || '暂时无法读取 AI 运作状态。'}
        </Banner>
      )}
      {fallback && (
        <>
          <Banner tone="info">正在展示各模块实时概览（更新时间 {fallback.asOf}），其余明细稍后自动补齐。</Banner>
          <DrawerListSection title="教研团实时读数" items={fallbackRows} onNavigate={onNavigate} />
        </>
      )}
      {activity && headline && (
        <>
          {quiet && <CalmEmptyCard compact title="当前很安静" description="没有正在进行的后台整理或待你确认的事项，可以安心继续学习。" />}
          <DrawerListSection
            title="正在进行"
            count={activeRunning.length}
            label="正在进行的后台任务"
            items={activeRows}
            onNavigate={onNavigate}
          />
          {proposals.length === 0 && reviewNote && (
            <div role="status" className="ai-drawer-meta">{reviewNote}</div>
          )}
          <DrawerListSection
            title="待确认建议"
            count={proposals.length}
            items={proposalRows}
            onNavigate={onNavigate}
            notice={reviewNote ? <div role="status" className="ai-drawer-meta">{reviewNote}</div> : undefined}
            footer={
              visibleCount < proposals.length ? (
                <Button variant="text" size="sm" onClick={() => setVisibleCount(count => count + 8)}>
                  查看更多建议（还有 {proposals.length - visibleCount} 项）
                </Button>
              ) : undefined
            }
          />
          <DrawerListSection
            title="已暂停任务"
            count={pausedTasks.length}
            label="已暂停的后台任务"
            items={pausedRows}
            onNavigate={onNavigate}
          />
          {activity.orchestratorSession && (
            <OrchestratorSessionPanel session={activity.orchestratorSession} asOf={activity.asOf} />
          )}
          <HandoffSection total={activity.handoffs.length} groups={handoffGroups} onNavigate={onNavigate} />
          <DrawerListSection title="近期使用工具" count={activity.recentTools.length} items={toolRows} onNavigate={onNavigate} />
          <section className="ai-drawer-section">
            <div className="ai-drawer-section-head">
              <h3>模型用量</h3>
            </div>
            <SurfaceCard tone="low" pad="compact">
              <p className="ai-drawer-metric">{headline.metric}</p>
              {headline.hint && <p className="ai-drawer-meta">{headline.hint}</p>}
              {headline.summary && headline.summary.countedCalls > 0 && activity.usage.spentMicros !== 0 && (
                <p className="ai-drawer-meta">
                  共 {headline.summary.total.toLocaleString('zh-CN')} tokens（输入 {headline.summary.prompt.toLocaleString('zh-CN')} / 输出{' '}
                  {headline.summary.completion.toLocaleString('zh-CN')}）
                </p>
              )}
              {activity.usage.recentCalls.length > 0 && (
                <Disclosure variant="inline" summary={`查看近期调用明细（${activity.usage.recentCalls.length}）`}>
                  <SegmentedList ariaLabel="近期模型调用明细">
                    {activity.usage.recentCalls.map(call => (
                      <SegmentedItem key={call.id}>
                        <div className="ai-drawer-row">
                          <strong>{usageCallLabel(call)}</strong>
                          <span className="ai-drawer-meta">{usageCallMeta(call) || '已记录'}</span>
                        </div>
                      </SegmentedItem>
                    ))}
                  </SegmentedList>
                </Disclosure>
              )}
            </SurfaceCard>
          </section>
        </>
      )}
    </DialogHost>
  );
}
