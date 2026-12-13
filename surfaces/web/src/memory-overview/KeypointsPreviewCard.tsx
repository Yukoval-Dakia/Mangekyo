import type { AssembledLearnerContext, ContextBlockId, OmissionCause } from '@mangekyo/contracts/learner-context';
import { useEffect, useState } from 'react';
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
  onEdit?: () => void;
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

function approximateLength({ blocks, totalEstimatedTokens }: LiveContextPreview) {
  // 优先数实际带入的中英文字符。只有用量估计时，按中英混排约一字一个词元粗估。
  const length = blocks.every(block => typeof block.renderedText === 'string')
    ? blocks.reduce((n, block) => n + Array.from(block.renderedText.replace(/\s/g, '')).length, 0)
    : totalEstimatedTokens;
  return length < 100 ? length : Math.round(length / 50) * 50;
}

const BACKGROUND_LABELS: Record<ContextBlockId, string> = {
  B0: '安全与边界', B1: '同伴的说话方式', B2: '我的偏好', B3: '学习目标', B4: '当前材料',
  B5: '学习方法', B6: '掌握情况', B7: '过往学习记录', B8: '参考资料', B9: '未带入说明',
};

const OMISSION_CAUSE_LABELS: Record<Exclude<OmissionCause, 'stale_fallback'>, string> = {
  held: '你选择了暂不带入', turn_only: '这次只聊一轮', save_only: '只保存在材料里', no_workspace_grant: '还没有授权使用工作区',
  purpose_denied: '未授权用于这个场景', budget: '这次能参考的内容有限', surface_masked: '这个场景用不到',
};

export function KeypointRow({ point, handlers }: { point: NetworkKeypoint; handlers: KeypointHandlers }) {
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
          <span className="mn-keypoint-text">{point.text}</span>
        )}
        {point.path && point.path.length > 1 && <span className="mn-keypoint-path">{point.path.join(' → ')}</span>}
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
            onEdit={() => {
              setText(point.text);
              setError('');
              setEditing(true);
            }}
            onRun={task => void run(task)} onToggleHold={handlers.onToggleHold}
            onMasteredMute={handlers.onMasteredMute} onToggleSticky={handlers.onToggleSticky} onForget={handlers.onForget}
          />
        </div>
      )}
      {error && <p className="mn-error-line" role="alert">{error}</p>}
    </li>
  );
}

export function KeypointsPreviewCard({ keypoints, expanded, onExpand, ...handlers }: {
  keypoints: readonly NetworkKeypoint[]; expanded: boolean; onExpand: () => void;
} & KeypointHandlers) {
  const [surface, setSurface] = useState<SurfaceId>('copilot');
  const [livePreview, setLivePreview] = useState<LiveContextPreview | null>(null);
  const [omissionsOpen, setOmissionsOpen] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    api<LiveContextPreview>(`/me/context-preview?surface=${surface}`, { signal: controller.signal, cache: 'no-store' })
      .then(data => { if (!controller.signal.aborted) setLivePreview(data); })
      .catch(() => {});
    return () => controller.abort();
  }, [surface, keypoints.length, handlers.heldIds.size]);

  // 使用最新原件是读取方式的变化，不代表少带入了一项背景。
  const omissions = livePreview?.omissions.flatMap(o => o.cause === 'stale_fallback' ? [] : [{
    ...o, label: OMISSION_CAUSE_LABELS[o.cause] ?? '本次未参考',
  }]) ?? [];
  const hard = keypoints.filter(p => p.lane === 'hard');
  const soft = keypoints.filter(p => p.lane === 'soft');
  const visible = [...hard, ...soft].slice(0, 2);

  const renderLane = (title: string, points: readonly NetworkKeypoint[], empty: string) => {
    const lead = points.filter(p => visible.includes(p));
    const rest = points.filter(p => !visible.includes(p));
    if (!expanded && points.length > 0 && lead.length === 0) return null;
    return (
      <div className="mn-lane">
        <h3>{title}</h3>
        <ul className="mn-keypoint-list">
          {lead.map(point => <KeypointRow key={`${point.factRef?.id ?? point.text}:${point.topic}`} point={point} handlers={handlers} />)}
          {!points.length && <li className="mn-empty">{empty}</li>}
        </ul>
        {rest.length > 0 && (
          <div className="m3e-collapse mn-preview-more" data-open={expanded}>
            <div className="m3e-collapse-inner">
              <ul className="mn-keypoint-list">
                {rest.map(point => <KeypointRow key={`${point.factRef?.id ?? point.text}:${point.topic}`}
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
          <h2 id="mn-preview-title">同伴当前看到的背景</h2>
          <p className="mn-sub">切换不同场景，看看 AI 本次会参考哪些内容。</p>
        </div>
        <ConnectedGroup role="radiogroup" size="sm" ariaLabel="切换学习场景" value={surface} onChange={setSurface} options={PREVIEW_SURFACES} />
      </div>

      {livePreview?.surface === surface && (
        <div className="mn-surface-matrix">
          <div className="mn-surface-meta">
            <Chip tone="sage">带入 {livePreview.blocks.length} 项背景 · 约 {approximateLength(livePreview)} 字</Chip>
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

      {renderLane('必守规则', hard, '还没有设定固定规则。')}
      {renderLane('按主题参考', soft, '还没有可参考的线索。')}
      {keypoints.length > 2 && (
        <button type="button" className="mn-collapse-toggle mn-preview-toggle" aria-expanded={expanded} onClick={onExpand}>
          <span>{expanded ? '收起' : `展开全部 ${keypoints.length} 条`}</span>
          <span className={`mn-chevron ${expanded ? 'is-open' : ''}`}><Icon name="chevron" /></span>
        </button>
      )}
    </SurfaceCard>
  );
}
