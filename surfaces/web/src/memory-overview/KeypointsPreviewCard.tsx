import { useState } from 'react';
import { Icon } from '../icons';
import type {
  MemoryActionSpec,
  MemoryItemActions,
  NetworkKeypoint,
} from './types';

export type KeypointHandlers = {
  heldIds: ReadonlySet<string>;
  sourceLinks?: ReadonlyMap<string, { href: string; label: string }> | undefined;
  hypothesisActions: ReadonlyMap<string, MemoryItemActions>;
  onToggleHold: (id: string, held: boolean) => Promise<void>;
  onCorrect: (spec: MemoryActionSpec, text?: string) => Promise<void>;
  onForget: (spec: MemoryActionSpec, id: string) => Promise<void>;
};

export function KeypointRow({
  point,
  handlers,
}: {
  point: NetworkKeypoint;
  handlers: KeypointHandlers;
}) {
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
            <button type="submit" className="primary-button" disabled={busy}>保存</button>
            <button type="button" className="text-button" onClick={() => setEditing(false)}>取消</button>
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
            <a key={source.id} className="mn-source-chip" href={source.href}>{source.label}</a>
          ))}
          {point.why}
        </span>
      </div>
      {fact && actions && (
        <div className="mn-keypoint-actions">
          <button
            type="button"
            className="text-button"
            disabled={busy}
            aria-pressed={held}
            onClick={() => void run(() => handlers.onToggleHold(fact.id, !held))}
          >
            {held ? '恢复带入' : '暂不带入'}
          </button>
          {actions?.correct && (
            <button type="button" className="text-button" disabled={busy} onClick={() => setEditing(true)}>更正</button>
          )}
          {actions?.forget && (
            <button
              type="button"
              className="text-button danger"
              disabled={busy}
              onClick={() => void run(() => handlers.onForget(actions.forget!, fact.id))}
            >
              遗忘
            </button>
          )}
        </div>
      )}
      {error && <p role="alert">{error}</p>}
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
  const lane = (title: string, points: readonly NetworkKeypoint[], empty: string) => (
    <div className="mn-lane">
      <h3>{title}</h3>
      <ul className="mn-keypoint-list">
        {points.filter(point => visible.includes(point)).map(point => (
          <KeypointRow key={`${point.factRef?.id ?? point.text}:${point.topic}`} point={point} handlers={handlers} />
        ))}
        {!points.length && <li className="mn-empty">{empty}</li>}
      </ul>
      <div className="m3e-collapse mn-preview-more" data-open={expanded}>
        <div className="m3e-collapse-inner">
          <ul className="mn-keypoint-list">
            {points.filter(point => !visible.includes(point)).map(point => (
              <KeypointRow key={`${point.factRef?.id ?? point.text}:${point.topic}`} point={point} handlers={handlers} />
            ))}
          </ul>
        </div>
      </div>
    </div>
  );

  return (
    <section className="mn-preview" aria-labelledby="mn-preview-title">
      <div className="mn-preview-head">
        <h2 id="mn-preview-title">同伴现在记住的要点</h2>
      </div>
      {lane('硬约束', hard, '还没有硬约束要点。')}
      {lane('按主题召回', soft, '还没有可召回的线索。')}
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
    </section>
  );
}
