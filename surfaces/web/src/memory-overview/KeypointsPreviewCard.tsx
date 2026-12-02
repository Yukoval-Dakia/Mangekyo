import { useState } from 'react';
import { Icon } from '../icons';
import { handleInternalLinkClick } from '../shared/safe-navigation';
import { Button, SurfaceCard } from '../ui';
import type { MemoryActionSpec, MemoryItemActions, NetworkKeypoint } from './types';

export type KeypointHandlers = {
  heldIds: ReadonlySet<string>;
  sourceLinks?: ReadonlyMap<string, { href: string; label: string }> | undefined;
  hypothesisActions: ReadonlyMap<string, MemoryItemActions>;
  onNavigate?: ((href: string) => void) | undefined;
  onToggleHold: (id: string, held: boolean) => Promise<void>;
  onCorrect: (spec: MemoryActionSpec, text?: string) => Promise<void>;
  onForget: (spec: MemoryActionSpec, id: string) => Promise<void>;
};

export function KeypointRow({ point, handlers }: { point: NetworkKeypoint; handlers: KeypointHandlers }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(point.text);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const fact = point.factRef;
  const actions = fact ? handlers.hypothesisActions.get(fact.id) : undefined;
  const held = fact ? handlers.heldIds.has(fact.id) : false;

  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await task(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : '操作未完成。'); }
    finally { setBusy(false); }
  }

  return (
    <li className={`mn-keypoint ${held ? 'is-held' : ''}`}>
      <div className="mn-keypoint-main">
        {editing && fact && actions?.correct ? (
          <form
            className="mn-inline-edit"
            onSubmit={event => {
              event.preventDefault();
              void run(async () => {
                await handlers.onCorrect(actions.correct!, text);
                setEditing(false);
              });
            }}
          >
            <input aria-label="更正记忆" value={text} onChange={event => setText(event.target.value)} maxLength={120} />
            <Button type="submit" variant="filled" size="sm" disabled={busy}>保存</Button>
            <Button type="button" variant="text" size="sm" onClick={() => setEditing(false)}>取消</Button>
          </form>
        ) : (
          <span className="mn-keypoint-text">{point.text}</span>
        )}
        {point.path && point.path.length > 1 && (
          <span className="mn-keypoint-path">{point.path.join(' → ')}</span>
        )}
        <span className="mn-keypoint-why" title={point.why}>
          {point.sourceRefs.flatMap(ref => {
            const source = handlers.sourceLinks?.get(ref.id);
            return source ? [{ ...source, id: ref.id }] : [];
          }).slice(0, 2).map(source => (
            <a
              key={source.id}
              className="mn-source-chip"
              href={source.href}
              onClick={e => {
                if (!source.href.startsWith('#') && handlers.onNavigate) {
                  handleInternalLinkClick(e, source.href, handlers.onNavigate, false);
                }
              }}
            >
              {source.label}
            </a>
          ))}
          {point.why}
        </span>
      </div>
      {fact && actions && (
        <div className="mn-keypoint-actions">
          <Button
            variant="text"
            size="sm"
            disabled={busy}
            aria-pressed={held}
            onClick={() => void run(() => handlers.onToggleHold(fact.id, !held))}
          >
            {held ? '恢复带入' : '暂不带入'}
          </Button>
          {actions?.correct && (
            <Button
              variant="text"
              size="sm"
              disabled={busy}
              onClick={() => { setText(point.text); setError(''); setEditing(true); }}
            >
              更正
            </Button>
          )}
          {actions?.forget && (
            <Button
              variant="text"
              size="sm"
              className="mn-danger-link"
              disabled={busy}
              onClick={() => void run(() => handlers.onForget(actions.forget!, fact.id))}
            >
              遗忘
            </Button>
          )}
        </div>
      )}
      {error && <p className="mn-error-line" role="alert">{error}</p>}
    </li>
  );
}

export function KeypointsPreviewCard({
  keypoints,
  expanded,
  onExpand,
  ...handlers
}: {
  keypoints: readonly NetworkKeypoint[];
  expanded: boolean;
  onExpand: () => void;
} & KeypointHandlers) {
  const hard = keypoints.filter(point => point.lane === 'hard');
  const soft = keypoints.filter(point => point.lane === 'soft');
  const visible = [...hard, ...soft].slice(0, 2);

  const lane = (title: string, points: readonly NetworkKeypoint[], empty: string) => {
    const lead = points.filter(point => visible.includes(point));
    const rest = points.filter(point => !visible.includes(point));
    if (!expanded && points.length > 0 && lead.length === 0) return null;
    return (
      <div className="mn-lane">
        <h3>{title}</h3>
        <ul className="mn-keypoint-list">
          {lead.map(point => (
            <KeypointRow key={`${point.factRef?.id ?? point.text}:${point.topic}`} point={point} handlers={handlers} />
          ))}
          {!points.length && <li className="mn-empty">{empty}</li>}
        </ul>
        {rest.length > 0 && (
          <div className="m3e-collapse mn-preview-more" data-open={expanded}>
            <div className="m3e-collapse-inner">
              <ul className="mn-keypoint-list">
                {rest.map(point => (
                  <KeypointRow key={`${point.factRef?.id ?? point.text}:${point.topic}`} point={point} handlers={handlers} />
                ))}
              </ul>
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <SurfaceCard as="section" className="mn-preview" aria-labelledby="mn-preview-title">
      <div className="mn-preview-head">
        <h2 id="mn-preview-title">同伴记住的要点</h2>
      </div>
      {lane('必守规则', hard, '还没有设定固定规则。')}
      {lane('按主题参考', soft, '还没有可参考的线索。')}
      {keypoints.length > 2 && (
        <button
          type="button"
          className="mn-collapse-toggle mn-preview-toggle"
          aria-expanded={expanded}
          onClick={onExpand}
        >
          <span>{expanded ? '收起' : `展开全部 ${keypoints.length} 条`}</span>
          <span className={`mn-chevron ${expanded ? 'is-open' : ''}`}><Icon name="chevron" /></span>
        </button>
      )}
    </SurfaceCard>
  );
}
