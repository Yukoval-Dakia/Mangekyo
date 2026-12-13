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

type LiveContextPreview = {
  surface: string;
  totalEstimatedTokens: number;
  staleFallbackUsed?: boolean;
  blocks: readonly { id: string }[];
  omissions: readonly { cause: string; blockId: string; count: number; reason?: string }[];
};

const OMISSION_CAUSE_LABELS: Record<string, string> = {
  held: '已暂不带入', turn_only: '仅本轮隐私隔离', save_only: '仅保存未授权教学',
  purpose_denied: '用途或写隔离拦截', budget: '超出预算裁剪', stale_fallback: '巩固未追平直读原件', surface_masked: '当前学习面屏蔽',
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
          <h2 id="mn-preview-title">当前生效画像预览（玻璃盒透视）</h2>
          <p className="mn-sub">所见即模型所见：切换 5 个学习表面查看实际带入区块与省略说明。</p>
        </div>
        <ConnectedGroup role="radiogroup" size="sm" ariaLabel="5 表面生效透视" value={surface} onChange={setSurface} options={PREVIEW_SURFACES} />
      </div>

      {livePreview && (
        <div className="mn-surface-matrix">
          <div className="mn-surface-meta">
            <Chip tone="sage">{livePreview.blocks.length} 个带入区块</Chip>
            <Chip tone="neutral">约 {livePreview.totalEstimatedTokens} tokens</Chip>
            {livePreview.staleFallbackUsed && <Chip tone="amber">已触发新鲜原件直读</Chip>}
            {livePreview.omissions.length > 0 && (
              <button type="button" className="mn-collapse-toggle" aria-expanded={omissionsOpen} onClick={() => setOmissionsOpen(v => !v)}>
                <span>本次未带入说明（{livePreview.omissions.reduce((s, o) => s + o.count, 0)} 项）</span>
                <span className={`mn-chevron ${omissionsOpen ? 'is-open' : ''}`}><Icon name="chevron" /></span>
              </button>
            )}
          </div>
          {omissionsOpen && livePreview.omissions.length > 0 && (
            <ul className="mn-omission-ledger" aria-label="本次未带入说明">
              {livePreview.omissions.map((o, idx) => (
                <li key={`${o.blockId}-${o.cause}-${idx}`}>
                  <strong>{o.blockId}</strong> · {OMISSION_CAUSE_LABELS[o.cause] ?? o.cause}（{o.count} 项）{o.reason ? ` — ${o.reason}` : ''}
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
