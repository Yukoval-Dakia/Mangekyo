import type { AssembledLearnerContext, ContextBlockId, OmissionCause } from '@mangekyo/contracts/learner-context';
import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { Icon } from '../icons';
import { handleInternalLinkClick } from '../shared/safe-navigation';
import { Button, Chip, ConnectedGroup, SurfaceCard } from '../ui';
import type { MemoryActionSpec, MemoryItemActions, NetworkKeypoint } from './types';

export type KeypointHandlers = {
  heldIds: ReadonlySet<string>;
  sourceLinks?: ReadonlyMap<string, { href: string; label: string }> | undefined;
  hypothesisActions: ReadonlyMap<string, MemoryItemActions>;
  onNavigate?: ((href: string) => void) | undefined;
  onToggleHold: (id: string, held: boolean) => Promise<void>;
  onMasteredMute?: ((id: string) => Promise<void>) | undefined;
  onToggleSticky?: ((spec: MemoryActionSpec) => Promise<void>) | undefined;
  onCorrect: (spec: MemoryActionSpec, text?: string) => Promise<void>;
  onForget: (spec: MemoryActionSpec, id: string) => Promise<void>;
};

export function useMemoryTask() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await task(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : '操作未完成。'); }
    finally { setBusy(false); }
  }
  return { busy, error, setError, run };
}

export function MemoryActionBar(p: {
  id: string;
  held: boolean;
  busy: boolean;
  actions?: MemoryItemActions | undefined;
  showMastered?: boolean;
  masteredVariant?: 'text' | 'tonal';
  editLabel?: string;
  onEdit?: (() => void) | undefined;
  onRun: (task: () => Promise<void>) => void;
  onToggleHold: (id: string, held: boolean) => Promise<void>;
  onMasteredMute?: ((id: string) => Promise<void>) | undefined;
  onToggleSticky?: ((spec: MemoryActionSpec) => Promise<void>) | undefined;
  onForget: (spec: MemoryActionSpec, id: string) => Promise<void>;
}) {
  return (
    <>
      {p.showMastered && p.onMasteredMute && !p.held && (
        <Button variant={p.masteredVariant ?? 'text'} size="sm" disabled={p.busy} onClick={() => p.onRun(() => p.onMasteredMute!(p.id))}>
          我已经会了
        </Button>
      )}
      {p.actions?.toggleSticky && p.onToggleSticky && (
        <Button variant="text" size="sm" disabled={p.busy} onClick={() => p.onRun(() => p.onToggleSticky!(p.actions!.toggleSticky!))}>
          {p.actions.toggleSticky.body.sticky ? '🔒 锁定' : '🔓 解锁'}
        </Button>
      )}
      <Button variant="text" size="sm" disabled={p.busy} aria-pressed={p.held} onClick={() => p.onRun(() => p.onToggleHold(p.id, !p.held))}>
        {p.held ? '恢复带入' : '🚫 暂不带入'}
      </Button>
      {p.onEdit && p.actions?.correct && (
        <Button variant="text" size="sm" disabled={p.busy} onClick={p.onEdit}>{p.editLabel ?? '修改'}</Button>
      )}
      {p.actions?.forget && (
        <Button variant="text" size="sm" className="mn-danger-link" disabled={p.busy}
          onClick={() => p.onRun(() => p.onForget(p.actions!.forget!, p.id))}>
          记错了
        </Button>
      )}
    </>
  );
}

type SurfaceId = 'copilot' | 'classroom' | 'textbook' | 'today' | 'faculty_orchestrator';
const PREVIEW_SURFACES: { value: SurfaceId; label: string }[] = [
  { value: 'copilot', label: '同伴' }, { value: 'classroom', label: '课堂' },
  { value: 'textbook', label: '活教材' }, { value: 'today', label: '今天' },
  { value: 'faculty_orchestrator', label: '后台教研' },
];

type LiveContextPreview = Pick<AssembledLearnerContext, 'surface' | 'blocks' | 'omissions' | 'totalEstimatedTokens'>;

const BACKGROUND_LABELS: Record<ContextBlockId, string> = {
  B0: '安全与边界', B1: '同伴的说话方式', B2: '我的偏好', B3: '学习目标', B4: '当前材料',
  B5: '学习方法', B6: '掌握情况', B7: '过往学习记录', B8: '参考资料', B9: '未带入说明',
};

const OMISSION_CAUSE_LABELS: Record<Exclude<OmissionCause, 'stale_fallback'>, string> = {
  held: '你选择了暂不带入', turn_only: '这次只聊一轮', save_only: '只保存在材料里', no_workspace_grant: '还没有授权使用工作区',
  purpose_denied: '未授权用于这个场景', budget: '这次能参考的内容有限', surface_masked: '这个场景用不到',
};

function validPreview(data: LiveContextPreview, surface: SurfaceId) {
  if (data.surface !== surface || !Array.isArray(data.blocks) || !Array.isArray(data.omissions)) return false;
  if (!Number.isSafeInteger(data.totalEstimatedTokens) || data.totalEstimatedTokens < 0) return false;
  for (const block of data.blocks) {
    if (!Object.hasOwn(BACKGROUND_LABELS, block.id) || !Array.isArray(block.items) || typeof block.renderedText !== 'string') return false;
    for (const item of block.items) {
      if (typeof item.text !== 'string' || typeof item.sourceLabel !== 'string' || !Array.isArray(item.surfacesVisible)) return false;
    }
  }
  return data.omissions.every(entry => Object.hasOwn(BACKGROUND_LABELS, entry.blockId) &&
    Number.isSafeInteger(entry.count) && entry.count >= 0 &&
    (entry.cause === 'stale_fallback' || Object.hasOwn(OMISSION_CAUSE_LABELS, entry.cause)));
}

type PreviewPoint = NetworkKeypoint & { previewText: string };

function projectPreview(preview: LiveContextPreview, points: readonly NetworkKeypoint[], held: ReadonlySet<string>) {
  // 只按入选条目的主事实与版本关联。共同依据不能证明某条推断也被选中。
  const byId = new Map<string, NetworkKeypoint>();
  for (const point of points) if (point.factRef) byId.set(point.factRef.id, point);
  const selected: PreviewPoint[] = [];
  const categories = new Set<string>();
  const included = new Set<ContextBlockId>();
  let length = 0;
  let hasText = preview.surface !== 'today';
  for (const block of preview.blocks) {
    if (block.id === 'B9') continue;
    for (const item of block.items) {
      const { factId, rev } = item;
      if (!item.surfacesVisible.includes(preview.surface) || (factId && held.has(factId)) || !item.text.trim()) continue;
      // Only unversioned background may omit both fields. A stale version
      // must not contribute a category, a character count or a label.
      if ((factId !== undefined || rev !== undefined) && (typeof factId !== 'string' || !factId.trim() ||
          !Number.isSafeInteger(rev) || !rev || rev < 1)) continue;
      const point = factId && byId.get(factId);
      if (point && (point.factRef?.rev !== rev || point.sourceRefs.some(ref => held.has(ref.id)))) continue;
      included.add(block.id);
      if (!block.renderedText.includes(item.text)) hasText = false;
      length += Array.from(item.text.replace(/\s/g, '')).length;
      if (!point) {
        categories.add(BACKGROUND_LABELS[block.id]);
        continue;
      }
      selected.push({
        ...point, previewText: item.text, why: item.sourceLabel,
        sourceRefs: point.sourceRefs.filter(ref => ref.id === factId && ref.rev === rev),
      });
    }
  }
  const approx = length < 100 ? length : Math.round(length / 50) * 50;
  return { selected, categories, count: included.size, length: hasText && approx > 0 ? approx : undefined };
}

function KeypointRow({ point, handlers }: { point: PreviewPoint; handlers: KeypointHandlers }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(point.text);
  const { busy, error, setError, run } = useMemoryTask();
  const fact = point.factRef;
  const actions = fact ? handlers.hypothesisActions.get(fact.id) : undefined;
  const held = fact ? handlers.heldIds.has(fact.id) : false;

  return (
    <li className={`mn-keypoint ${held ? 'is-held' : ''}`}>
      <div className="mn-keypoint-main">
        {editing && fact && actions?.correct ? (
          <form className="mn-inline-edit" onSubmit={e => {
            e.preventDefault();
            void run(async () => {
              await handlers.onCorrect(actions.correct!, text);
              setEditing(false);
            });
          }}>
            <input aria-label="更正记忆" value={text} onChange={e => setText(e.target.value)} maxLength={120} />
            <Button type="submit" variant="filled" size="sm" disabled={busy}>保存</Button>
            <Button type="button" variant="text" size="sm" onClick={() => setEditing(false)}>取消</Button>
          </form>
        ) : (
          <span className="mn-keypoint-text">{point.previewText}</span>
        )}
        <span className="mn-keypoint-why" title={point.why}>
          {point.sourceRefs.flatMap(ref => {
            const source = handlers.sourceLinks?.get(ref.id);
            return source ? [{ ...source, id: ref.id }] : [];
          }).slice(0, 2).map(source => (
            <a
              key={source.id} className="mn-source-chip" href={source.href}
              onClick={e => { if (!source.href.startsWith('#') &&
                handlers.onNavigate) handleInternalLinkClick(e, source.href, handlers.onNavigate, false); }}
            >{source.label}</a>
          ))}
          {point.why}
        </span>
      </div>
      {fact && actions && (
        <div className="mn-keypoint-actions">
          <MemoryActionBar
            id={fact.id} held={held} busy={busy} actions={actions}
            showMastered={point.topic === 'misconception'}
            onEdit={point.text === point.previewText ? () => {
              setText(point.text);
              setError('');
              setEditing(true);
            } : undefined}
            onRun={task => void run(task)} onToggleHold={handlers.onToggleHold}
            onMasteredMute={handlers.onMasteredMute} onToggleSticky={handlers.onToggleSticky} onForget={handlers.onForget}
          />
        </div>
      )}
      {error && <p className="mn-error-line" role="alert">{error}</p>}
    </li>
  );
}

export function KeypointsPreviewCard({ keypoints, expanded, onExpand, refreshKey, ...handlers }: {
  keypoints: readonly NetworkKeypoint[]; refreshKey: number; expanded: boolean; onExpand: () => void;
} & KeypointHandlers) {
  const [surface, setSurface] = useState<SurfaceId>('copilot');
  const [retry, setRetry] = useState(0);
  const [omissionsOpen, setOmissionsOpen] = useState(false);
  // 换场景或快照时立即隐藏上一份结果，即使条数相同或切回原场景。
  const request = useMemo(() => ({ surface, keypoints, held: handlers.heldIds, refreshKey, retry }),
    [surface, keypoints, handlers.heldIds, refreshKey, retry]);
  const [result, setResult] = useState<{ request: typeof request; data: LiveContextPreview | null }>();
  const livePreview = result?.request === request ? result.data : undefined;

  useEffect(() => {
    const controller = new AbortController();
    setOmissionsOpen(false);
    api<LiveContextPreview>(`/me/context-preview?surface=${request.surface}`, { signal: controller.signal, cache: 'no-store' })
      .then(data => {
        if (controller.signal.aborted) return;
        setResult({ request, data: validPreview(data, request.surface) ? data : null });
      })
      .catch(() => { if (!controller.signal.aborted) setResult({ request, data: null }); });
    return () => controller.abort();
  }, [request]);

  // 使用最新原件是读取方式的变化，不代表少带入了一项背景。
  const omissions = livePreview?.omissions.flatMap(o => o.cause === 'stale_fallback' ? [] : [{
    ...o, label: OMISSION_CAUSE_LABELS[o.cause] ?? '本次未参考',
  }]) ?? [];
  const { selected, categories, count, length } = livePreview ? projectPreview(livePreview, keypoints, handlers.heldIds)
    : { selected: [], categories: new Set<string>(), count: 0, length: undefined };
  const hard = selected.filter(p => p.lane === 'hard');
  const soft = selected.filter(p => p.lane === 'soft');
  const visible = [...hard, ...soft].slice(0, 2);

  const renderLane = (title: string, points: readonly PreviewPoint[]) => {
    if (!points.length) return null;
    const lead = points.filter(p => visible.includes(p));
    const rest = points.filter(p => !visible.includes(p));
    if (!expanded && !lead.length) return null;
    return (
      <div className="mn-lane">
        <h3>{title}</h3>
        <ul className="mn-keypoint-list">
          {lead.map(point => <KeypointRow key={`${point.factRef?.id}:${point.factRef?.rev}:${point.topic}`} point={point} handlers={handlers} />)}
        </ul>
        {rest.length > 0 && (
          <div className="m3e-collapse mn-preview-more" data-open={expanded}>
            <div className="m3e-collapse-inner">
              <ul className="mn-keypoint-list">
                {rest.map(point => <KeypointRow key={`${point.factRef?.id}:${point.factRef?.rev}:${point.topic}`}
                  point={point} handlers={handlers} />)}
              </ul>
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <SurfaceCard as="section" className="mn-preview" aria-labelledby="mn-preview-title">
      <div className="mn-preview-head mn-surface-head">
        <div>
          <h2 id="mn-preview-title">场景预览</h2>
          <p className="mn-sub">这里显示当前场景会参考的内容。下方可单独管理全部记忆。</p>
        </div>
        <ConnectedGroup role="radiogroup" size="sm" ariaLabel="切换学习场景" value={surface} onChange={setSurface} options={PREVIEW_SURFACES} />
      </div>

      {livePreview === undefined && <p role="status" className="mn-sub">正在核对本次会参考的内容…</p>}
      {livePreview === null && (
        <div className="mn-surface-meta">
          <p role="alert" className="mn-error-line">暂时无法核对当前场景会参考的内容。</p>
          <Button variant="tonal" size="sm" onClick={() => setRetry(n => n + 1)}>重试</Button>
        </div>
      )}
      {livePreview && (
        <div className="mn-surface-matrix">
          <div className="mn-surface-meta">
            <Chip tone="sage">带入 {count} 类背景{length !== undefined && ` · 约 ${length} 字`}</Chip>
            {omissions.length > 0 && (
              <button type="button" className="mn-collapse-toggle" aria-expanded={omissionsOpen} onClick={() => setOmissionsOpen(v => !v)}>
                <span>本次未带入说明（{omissions.reduce((s, o) => s + o.count, 0)} 项）</span>
                <span className={`mn-chevron ${omissionsOpen ? 'is-open' : ''}`}><Icon name="chevron" /></span>
              </button>
            )}
          </div>
          {omissionsOpen && omissions.length > 0 && (
            <ul className="mn-omission-ledger" aria-label="本次未带入说明">
              {omissions.map((o, idx) => (
                <li key={`${o.blockId}-${o.cause}-${idx}`}>
                  <strong>{BACKGROUND_LABELS[o.blockId] ?? '学习背景'}</strong> · {o.label}（{o.count} 项）
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {livePreview && !selected.length && !categories.size && <p className="mn-empty">本次没有带入学习背景。</p>}
      {categories.size > 0 && <p className="mn-sub">{[...categories].join('、')}（仅显示类别）</p>}
      {renderLane('必守规则', hard)}
      {renderLane('按主题参考', soft)}
      {selected.length > 2 && (
        <button type="button" className="mn-collapse-toggle mn-preview-toggle" aria-expanded={expanded} onClick={onExpand}>
          <span>{expanded ? '收起' : `展开全部 ${selected.length} 条`}</span>
          <span className={`mn-chevron ${expanded ? 'is-open' : ''}`}><Icon name="chevron" /></span>
        </button>
      )}
    </SurfaceCard>
  );
}
