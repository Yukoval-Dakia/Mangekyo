import { useEffect, useRef, useState } from 'react';
import { requestId } from '../api';
import { citeToCompanionDrawer } from '../shell/AppShell';
import { openDeskLens, setPendingCompanionDraft } from '../shell/desk-lens-events';
import { Button, SurfaceCard } from '../ui';
import { useMemoryTask } from './KeypointsPreviewCard';
import { postMemoryPreference } from './memory-overview-data';
import type { MemoryActionSpec, MemoryNetworkView, NetworkDirective } from './types';

const entryNames: Record<string, string> = {
  today: '今天', classroom: '课堂', companion: '同伴', materials: '材料', me: '我',
};

function DirectiveSummary({ item, occurrence }: { item: NetworkDirective; occurrence?: number | undefined }) {
  const { feedback, origin, reopenAt } = item;
  const source = origin === 'onboarding' ? '建档生成建议' : origin === 'turn' ? '对话确认'
    : origin === 'learner' ? '本人设置' : '既有记录';
  return (
    <span className="mn-directive-text">
      <span className="mn-source-chip">{source}</span>{' '}
      {origin === 'onboarding' && <>{item.generatedOn ?? '建档时'} · 当时的建议，日期仅供回顾。<br /></>}
      {feedback && <>
        {feedback.title ?? '原推荐内容暂不可核对'}{occurrence && `（同名推荐 ${occurrence}）`}
        {' · '}{entryNames[feedback.surface]} · {new Date(feedback.at).toLocaleString()}
        <br />
      </>}
      {feedback && reopenAt ? '这项推荐' : item.text}
      {reopenAt && <> · {item.expired ? '暂缓已结束' : '暂缓至'} {new Date(reopenAt).toLocaleString()}</>}
    </span>
  );
}

function DirectiveRow({ directive, onCorrect, onForget, onChanged, onToggleHold, occurrences }: {
  directive: NetworkDirective;
  occurrences: ReadonlyMap<string, number>;
  onCorrect: (spec: MemoryActionSpec, text?: string) => Promise<void>;
  onForget: (spec: MemoryActionSpec, id: string) => Promise<void>;
  onChanged: () => void;
  onToggleHold: (id: string, held: boolean) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(directive.text);
  const { busy, error, setError, run } = useMemoryTask();

  function save() {
    if (!text.trim()) return;
    void run(async () => {
      if (directive.correct) await onCorrect(directive.correct, text);
      else {
        await postMemoryPreference({ requestId: requestId(), text, expectedRev: directive.rev }, directive.id);
        onChanged();
      }
      setEditing(false);
    });
  }

  return (
    <li className="mn-directive" id={`mn-node-${directive.id}`}>
      {editing ? (
        <form className="mn-inline-edit" onSubmit={e => {
          e.preventDefault();
          save();
        }}>
          <input value={text} onChange={e => setText(e.target.value)} maxLength={120} />
          <Button type="submit" variant="filled" size="sm" disabled={busy}>保存</Button>
          <Button type="button" variant="text" size="sm" onClick={() => setEditing(false)}>取消</Button>
        </form>
      ) : (
        <DirectiveSummary item={directive} occurrence={occurrences.get(directive.id)} />
      )}
      <div className="mn-keypoint-actions">
        {!directive.expired && directive.origin !== 'onboarding' && <Button variant="text" size="sm" disabled={busy}
          aria-pressed={directive.held} onClick={() => void run(() => onToggleHold(directive.id, !directive.held))}>
          {directive.held ? '恢复带入' : '暂不带入'}
        </Button>}
        {!directive.expired && <Button variant="text" size="sm" disabled={busy} onClick={() => {
          setText(directive.text);
          setError('');
          setEditing(true);
        }}>{directive.origin === 'onboarding' ? '编辑为本人偏好' : '更正'}</Button>}
        <Button
          variant="text" size="sm" className="mn-danger-link" disabled={busy}
          onClick={() => void run(async () => {
            if (directive.forget) await onForget(directive.forget, directive.id);
            else {
              await postMemoryPreference({ requestId: requestId(), action: 'retract', expectedRev: directive.rev }, directive.id);
              onChanged();
            }
          })}
        >移除</Button>
      </div>
      {error && <p className="mn-error-line" role="alert">{error}</p>}
    </li>
  );
}

export function GoalsPrefsSection({ directives, composeDirectiveSignal = 0, onCorrect, onForget, onChanged, onToggleHold, onNavigate }: {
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
  const { busy, error: addError, setError: setAddError, run } = useMemoryTask();
  const addInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { if (composeDirectiveSignal > 0) setAdding(true); }, [composeDirectiveSignal]);
  useEffect(() => {
    if (!adding || composeDirectiveSignal <= 0) return;
    addInputRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    addInputRef.current?.focus();
  }, [adding, composeDirectiveSignal]);

  const preferences = directives.items.filter(item => item.kind === 'preference' && item.origin !== 'onboarding');
  const refusals = directives.items.filter(item => item.kind === 'refusal' && !item.expired);
  const history = directives.items.filter(item => item.origin === 'onboarding' || item.expired);
  const occurrences = new Map<string, number>();
  const byTitle = Map.groupBy(directives.items, item => item.feedback?.title);
  for (const [title, group] of byTitle) {
    if (!title || group.length < 2) continue;
    group.sort((a, b) => a.feedback!.at - b.feedback!.at).forEach((item, i) => occurrences.set(item.id, i + 1));
  }
  const rowHandlers = { onCorrect, onForget, onChanged, onToggleHold, occurrences };

  function handoffToCopilot() {
    const title = '调整目标与学习偏好';
    const topic = '我的目标与偏好';
    const activePreferences = preferences
      .filter(item => !item.held && item.mayTeach)
      .slice(0, 5);
    const summaryParts = [
      directives.goal?.text ? `当前目标：${directives.goal.text}` : '当前尚未设定目标',
      activePreferences.length
        ? `学习偏好：${activePreferences.map(item => item.text).join('；')}`
        : '',
    ].filter(Boolean);
    const draftBody = '我想调整一下目前的学习目标或学习偏好，请先结合我已保存的条目和我确认要改或删的内容。';
    setPendingCompanionDraft({ title, topic, draft: draftBody });
    citeToCompanionDrawer({ title, topic, text: summaryParts.join('\n') });
    openDeskLens('companion');
  }

  return (
    <section className="mn-goals" aria-labelledby="mn-goals-title">
      <div className="mn-section-head">
        <h2 id="mn-goals-title">我的目标与偏好</h2>
        <Button type="button" variant="tonal" size="sm" onClick={handoffToCopilot}>
          和 Copilot 说一句来调整
        </Button>
      </div>
      <div className="mn-goals-grid">
        <SurfaceCard className="mn-goal-cell" id={directives.goal ? `mn-node-${directives.goal.witnessId}` : undefined}>
          <h3>当前目标</h3>
          <p>{directives.goal?.text ?? '还没有设定目标，可以在「目标与教研团」页写下。'}</p>
          <Button variant="text" size="sm" href="/me?section=goals" onNavigate={onNavigate}>管理目标</Button>
        </SurfaceCard>
        <SurfaceCard className="mn-goal-cell">
          <h3>我的学习偏好</h3>
          <ul>
            {preferences.map(item => <DirectiveRow key={`${item.id}:${item.rev}`} directive={item} {...rowHandlers} />)}
            {!preferences.length && <li className="mn-empty">还没有保存偏好。</li>}
          </ul>
          {adding ? (
            <form
              className="mn-inline-edit"
              onSubmit={e => {
                e.preventDefault();
                if (busy) return;
                if (!text.trim()) {
                  setAddError('请先写下一条学习偏好。');
                  return;
                }
                void run(async () => {
                  await postMemoryPreference({ requestId: requestId(), text });
                  setText('');
                  setAdding(false);
                  onChanged();
                });
              }}
            >
              <input ref={addInputRef} value={text} onChange={e => setText(e.target.value)} maxLength={120} placeholder="例如：先给提示，不要直接给答案" />
              <Button type="submit" variant="filled" size="sm" disabled={busy}>保存</Button>
              <Button type="button" variant="text" size="sm" disabled={busy} onClick={() => { setAdding(false); setAddError(''); }}>取消</Button>
              {addError && <p className="mn-error-line" role="alert">{addError}</p>}
            </form>
          ) : (
            <Button variant="tonal" size="sm" onClick={() => setAdding(true)}>+ 告诉同伴一条偏好</Button>
          )}
        </SurfaceCard>
        <SurfaceCard className="mn-goal-cell">
          <h3>我拒绝或暂缓的推荐与做法</h3>
          <ul>
            {refusals.map(item => <DirectiveRow key={`${item.id}:${item.rev}`} directive={item} {...rowHandlers} />)}
            {!refusals.length && <li className="mn-empty">还没有指定不想用的做法。</li>}
          </ul>
        </SurfaceCard>
      </div>
      {history.length > 0 && (
        <details>
          <summary>建档建议与已结束的暂缓</summary>
          <ul>{history.map(item => <DirectiveRow key={item.id} directive={item} {...rowHandlers} />)}</ul>
        </details>
      )}
    </section>
  );
}
