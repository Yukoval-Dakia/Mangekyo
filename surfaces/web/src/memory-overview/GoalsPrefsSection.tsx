import { useEffect, useRef, useState } from 'react';
import { Button, SurfaceCard } from '../ui';
import { postMemoryPreference } from './memory-overview-data';
import type { MemoryActionSpec, MemoryNetworkView, NetworkDirective } from './types';

function DirectiveRow({
  directive,
  onCorrect,
  onForget,
  onChanged,
  onToggleHold,
}: {
  directive: NetworkDirective;
  onCorrect: (spec: MemoryActionSpec, text?: string) => Promise<void>;
  onForget: (spec: MemoryActionSpec, id: string) => Promise<void>;
  onChanged: () => void;
  onToggleHold: (id: string, held: boolean) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(directive.text);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await task(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : '操作未完成。'); }
    finally { setBusy(false); }
  }

  function save() {
    if (!text.trim()) return;
    void run(async () => {
      if (directive.correct) {
        await onCorrect(directive.correct, text);
      } else {
        await postMemoryPreference({ requestId: crypto.randomUUID(), text, expectedRev: directive.rev }, directive.id);
        onChanged();
      }
      setEditing(false);
    });
  }

  return (
    <li className="mn-directive" id={`mn-node-${directive.id}`}>
      {editing ? (
        <form className="mn-inline-edit" onSubmit={event => { event.preventDefault(); save(); }}>
          <input value={text} onChange={event => setText(event.target.value)} maxLength={120} />
          <Button type="submit" variant="filled" size="sm" disabled={busy}>保存</Button>
          <Button type="button" variant="text" size="sm" onClick={() => setEditing(false)}>取消</Button>
        </form>
      ) : (
        <span className="mn-directive-text">
          <span className="mn-source-chip">{directive.correct ? '对话确认' : '本人声明'}</span>{' '}
          {directive.text}
        </span>
      )}
      <div className="mn-keypoint-actions">
        <Button
          variant="text"
          size="sm"
          disabled={busy}
          aria-pressed={directive.held}
          onClick={() => void run(() => onToggleHold(directive.id, !directive.held))}
        >
          {directive.held ? '恢复带入' : '暂不带入'}
        </Button>
        <Button
          variant="text"
          size="sm"
          disabled={busy}
          onClick={() => { setText(directive.text); setError(''); setEditing(true); }}
        >
          更正
        </Button>
        <Button
          variant="text"
          size="sm"
          className="mn-danger-link"
          disabled={busy}
          onClick={() => void run(async () => {
            if (directive.forget) await onForget(directive.forget, directive.id);
            else {
              await postMemoryPreference({ requestId: crypto.randomUUID(), action: 'retract', expectedRev: directive.rev }, directive.id);
              onChanged();
            }
          })}
        >
          移除
        </Button>
      </div>
      {error && <p className="mn-error-line" role="alert">{error}</p>}
    </li>
  );
}

export function GoalsPrefsSection({
  directives,
  composeDirectiveSignal = 0,
  onCorrect,
  onForget,
  onChanged,
  onToggleHold,
  onNavigate,
}: {
  directives: MemoryNetworkView['directives'];
  composeDirectiveSignal?: number;
  onCorrect: (spec: MemoryActionSpec, text?: string) => Promise<void>;
  onForget: (spec: MemoryActionSpec, id: string) => Promise<void>;
  onChanged: () => void;
  onToggleHold: (id: string, held: boolean) => Promise<void>;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const [adding, setAdding] = useState(() => composeDirectiveSignal > 0);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [addError, setAddError] = useState('');
  const addInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (composeDirectiveSignal > 0) setAdding(true);
  }, [composeDirectiveSignal]);
  useEffect(() => {
    if (!adding || composeDirectiveSignal <= 0) return;
    addInputRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    addInputRef.current?.focus();
  }, [adding, composeDirectiveSignal]);
  const preferences = directives.items.filter(item => item.kind === 'preference');
  const refusals = directives.items.filter(item => item.kind === 'refusal');

  return (
    <section className="mn-goals" aria-labelledby="mn-goals-title">
      <div className="mn-section-head">
        <h2 id="mn-goals-title">我的目标与偏好</h2>
      </div>
      <div className="mn-goals-grid">
        <SurfaceCard className="mn-goal-cell" id={directives.goal ? `mn-node-${directives.goal.witnessId}` : undefined}>
          <h3>当前目标</h3>
          <p>{directives.goal?.text ?? '还没有设定目标，可以在「目标与节奏」页写下。'}</p>
          <Button variant="text" size="sm" href="/me?section=goals" onNavigate={onNavigate}>
            管理目标
          </Button>
        </SurfaceCard>
        <SurfaceCard className="mn-goal-cell">
          <h3>我的学习偏好</h3>
          <ul>
            {preferences.map(item => (
              <DirectiveRow key={`${item.id}:${item.rev}`} directive={item} {...{ onCorrect, onForget, onChanged, onToggleHold }} />
            ))}
            {!preferences.length && <li className="mn-empty">还没有保存偏好。</li>}
          </ul>
          {adding ? (
            <form
              className="mn-inline-edit"
              onSubmit={event => {
                event.preventDefault();
                if (busy) return;
                if (!text.trim()) { setAddError('请先写下一条学习偏好。'); return; }
                void (async () => {
                  setBusy(true);
                  setAddError('');
                  try {
                    await postMemoryPreference({ requestId: crypto.randomUUID(), text });
                    setText('');
                    setAdding(false);
                    onChanged();
                  } catch (failure) {
                    setAddError(failure instanceof Error ? failure.message : '暂时无法保存偏好，请稍后再试。');
                  } finally {
                    setBusy(false);
                  }
                })();
              }}
            >
              <input ref={addInputRef} value={text} onChange={event => setText(event.target.value)} maxLength={120} placeholder="例如：先给提示，不要直接给答案" />
              <Button type="submit" variant="filled" size="sm" disabled={busy}>保存</Button>
              <Button type="button" variant="text" size="sm" disabled={busy} onClick={() => { setAdding(false); setAddError(''); }}>取消</Button>
              {addError && <p className="mn-error-line" role="alert">{addError}</p>}
            </form>
          ) : (
            <Button variant="tonal" size="sm" onClick={() => setAdding(true)}>+ 告诉同伴一条偏好</Button>
          )}
        </SurfaceCard>
        <SurfaceCard className="mn-goal-cell">
          <h3>我明确不想用的</h3>
          <ul>
            {refusals.map(item => (
              <DirectiveRow key={`${item.id}:${item.rev}`} directive={item} {...{ onCorrect, onForget, onChanged, onToggleHold }} />
            ))}
            {!refusals.length && <li className="mn-empty">没有拒绝边界。</li>}
          </ul>
        </SurfaceCard>
      </div>
    </section>
  );
}
