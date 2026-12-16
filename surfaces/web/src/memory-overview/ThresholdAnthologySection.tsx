import { scanDollar } from '@mangekyo/presentation-runtime/mkx';
import { useState } from 'react';
import { formatLearnerError } from '../api';
import { MathLabel } from '../math-text';
import { handleInternalLinkClick } from '../shared/safe-navigation';
import { Button, SurfaceCard, runOptimisticUndoAction } from '../ui';
import {
  dismissAnthologyEntry, postAnthologyNote, readDismissedAnthologyIds, retractAnthologyNote,
} from './memory-overview-data';
import { memoryReturnHref } from './ThreadCardsSection';
import type { GlassBoxPlaybookItem, ThresholdAnthologyEntryView, ThresholdAnthologyView } from './types';

const NOTE_LIMIT = 120;
const BREAKTHROUGH_LABEL = {
  independent: '独立走通',
  inhibited_under_load: '高负荷下也稳住了',
} as const;

// 从有争议的 $ 向后核对整串定界符。只看相邻一对会把公式间的正文误当成公式。
// 句读、空白段或无法继续配对处结束。缓存同一段的后缀，避免重复扫描。
function pairsToEnd(text: string, start: number, paired: Map<number, boolean>) {
  const positions: number[] = [];
  let at = start;
  while (!paired.has(at)) {
    const span = scanDollar(text, at);
    if (!span.math || text[at + 1] === '$' || /^\s*(?:[，。；：！？、]|$)/.test(text.slice(at + 1, span.end - 1))) break;
    positions.push(at);
    at = span.end - 1;
  }
  let complete = paired.get(at) ?? false;
  for (const pos of positions.reverse()) {
    complete = !complete;
    paired.set(pos, complete);
  }
  return complete;
}

// 只在疑似残片抢占后文的起始符且后文能完整配对时隔开残片。
function excerptRuns(text: string) {
  const cuts = [0];
  const paired = new Map<number, boolean>();
  let cursor = 0;
  while ((cursor = text.indexOf('$', cursor)) >= 0) {
    const at = cursor;
    const span = scanDollar(text, at);
    cursor = span.end;
    if (!span.math || text[at + 1] === '$') continue;
    const close = span.end - 1;
    if (!/[\s，。；：！？、]/.test(text.charAt(close - 1))) continue;
    const orphan = text[at - 1] === '}' && /\s/.test(text.charAt(at + 1));
    if (!orphan && !/[_^]\s+\p{L}{2,}/u.test(text.slice(at, close))) continue;
    if (!pairsToEnd(text, close, paired)) continue;
    cuts.push(close);
    cursor = close;
  }
  return cuts.map((start, i) => text.slice(start, cuts[i + 1]));
}

export function WitnessExcerpt({ text }: { text: string }) {
  const runs = text.split(/(?= · 我的作答：)/).flatMap(excerptRuns);
  return <p>{runs.map((part, i) => <MathLabel key={i} text={part} />)}</p>;
}

function AnthologyTraceLink({ href, onNavigate, children }: {
  href: string | undefined; onNavigate: ((href: string) => void) | undefined; children: string;
}) {
  if (!href) return null;
  const target = memoryReturnHref(href);
  return (
    <a href={target} onClick={e => { if (onNavigate) handleInternalLinkClick(e, target, onNavigate, false); }}>{children}</a>
  );
}

function AnthologyEntryCard({ entry, playbooks, onNavigate, onDismiss, onChanged }: {
  entry: ThresholdAnthologyEntryView;
  playbooks: readonly GlassBoxPlaybookItem[];
  onNavigate: ((href: string) => void) | undefined;
  onDismiss: (id: string) => void;
  onChanged: () => void;
}) {
  const [composing, setComposing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const method = entry.playbook && playbooks.find(pb => !pb.held && pb.status === 'verified'
    && pb.id === entry.playbook?.id && pb.strategyId === entry.playbook.strategyId)?.steps[0];
  const saveNote = async () => {
    const text = draft.trim();
    if (!text || saving) return;
    setSaving(true);
    const outcome = await runOptimisticUndoAction({
      pendingMessage: '正在写下这句话…',
      successMessage: '已记下你自己的话。',
      errorMessage: err => formatLearnerError(err, '暂时没能记下这句话，请稍后再试。'),
      undoLabel: '撤回这句话',
      execute: () => postAnthologyNote(entry.id, text),
      getUndoToken: receipt => receipt.undo_token,
      onUndo: async (token, receipt) => {
        if (!token) return;
        await retractAnthologyNote(receipt.ref.id, receipt.ref.rev, token);
        onChanged();
      },
    });
    setSaving(false);
    if (!outcome.ok) return;
    onChanged();
    setDraft('');
    setComposing(false);
  };
  return (
    <SurfaceCard as="article" className="mn-mirror-card mn-anthology-entry" aria-labelledby={`mn-anth-${entry.id}`}>
      <div className="mn-section-head">
        <h3 id={`mn-anth-${entry.id}`}>{entry.conceptTitle}</h3>
        <span className="mn-tag">{BREAKTHROUGH_LABEL[entry.present.kind]}</span>
      </div>
      <div className="mn-mirror-pair">
        <div className="mn-mirror-side">
          <span className="mn-tag">那时候卡在这里（{entry.past.monthLabel}）</span>
          <WitnessExcerpt text={entry.past.stuckExcerpt} />
          <AnthologyTraceLink href={entry.past.href} onNavigate={onNavigate}>回看当时的原卷</AnthologyTraceLink>
        </div>
        <div className="mn-mirror-side is-now">
          <span className="mn-tag">后来在这里通了（{entry.present.monthLabel}）</span>
          <WitnessExcerpt text={entry.present.excerpt} />
          {entry.pin && <p className="mn-muted">我的批注：<MathLabel text={entry.pin.text} /></p>}
          {entry.playbook && <p className="mn-muted">已验证讲法{method && <> · <MathLabel text={method} /></>}</p>}
          {entry.note && <p className="mn-receipt">我自己的话：{entry.note}</p>}
          <AnthologyTraceLink href={entry.present.href} onNavigate={onNavigate}>查看这次作答</AnthologyTraceLink>
        </div>
      </div>
      {composing ? (
        <form className="mn-inline-edit" onSubmit={e => { e.preventDefault(); void saveNote(); }}>
          <input
            value={draft} maxLength={NOTE_LIMIT} disabled={saving} placeholder="用一句话记下这次跃迁"
            onChange={e => setDraft(e.target.value)} aria-label="留一句我自己的话"
          />
          <Button type="submit" variant="filled" size="sm" disabled={saving || !draft.trim()}>保存</Button>
          <Button
            type="button" variant="text" size="sm" disabled={saving} onClick={() => { setComposing(false); setDraft(''); }}
          >取消</Button>
        </form>
      ) : (
        <div className="mn-keypoint-actions">
          <Button variant="text" size="sm" onClick={() => setComposing(true)}>留一句我自己的话</Button>
          <Button variant="text" size="sm" onClick={() => onDismiss(entry.id)}>收起这条</Button>
        </div>
      )}
    </SurfaceCard>
  );
}

/** 门槛跃迁实证录：只在有可见跃迁对时出现；零数字总分、零 XP、零打卡、零感叹号。 */
export function ThresholdAnthologySection({ anthology, playbooks = [], onNavigate, onChanged }: {
  playbooks?: readonly GlassBoxPlaybookItem[] | undefined;
  onChanged: () => void;
  anthology: ThresholdAnthologyView | undefined;
  onNavigate: ((href: string) => void) | undefined;
}) {
  const [dismissed, setDismissed] = useState<readonly string[]>(() => readDismissedAnthologyIds());
  const visible = anthology?.quarters
    .map(q => ({ ...q, entries: q.entries.filter(e => !dismissed.includes(e.id)) }))
    .filter(q => q.entries.length > 0) ?? [];
  if (!visible.length) return null;
  return (
    <section className="mn-anthology" aria-labelledby="mn-anthology-title">
      <div className="mn-section-head">
        <h2 id="mn-anthology-title">门槛跃迁实证录</h2>
      </div>
      {visible.map(q => (
        <div key={q.key} className="mn-anthology-quarter" role="group" aria-label={q.label}>
          <h3 className="mn-anthology-quarter-label">{q.label}</h3>
          {q.entries.map(entry => (
            <AnthologyEntryCard
              key={entry.id} entry={entry} playbooks={playbooks} onNavigate={onNavigate} onChanged={onChanged}
              onDismiss={id => {
                setDismissed(dismissAnthologyEntry(id, dismissed));
                onChanged();
              }}
            />
          ))}
        </div>
      ))}
    </section>
  );
}
