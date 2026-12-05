import { useState, type MouseEvent } from 'react';
import { api } from '../api';
import './reading-orbit.css';

export interface TocHeading { readonly id: string; readonly title: string; readonly depth?: number; readonly retention?: number }
export interface OrbitPrompt { readonly id: string; readonly prompt: string; readonly source?: string }
const pulseTone = (r?: number) => (r === undefined ? 'steady' : r >= 0.75 ? 'high' : r >= 0.45 ? 'mid' : 'low');

export function ReadingTocRail({ items, activeId, fontSize = 'md', narrow = false, onFontSize, onNarrowChange, onSelect }: {
  items: readonly TocHeading[]; activeId?: string; fontSize?: 'sm' | 'md' | 'lg'; narrow?: boolean;
  onFontSize?: (size: 'sm' | 'md' | 'lg') => void; onNarrowChange?: (narrow: boolean) => void; onSelect?: (id: string) => void;
}) {
  return (
    <aside className="ro-rail" aria-label="章节目录与排版控制">
      {(onFontSize || onNarrowChange) && <div className="ro-typo-bar" role="toolbar" aria-label="阅读排版">{onFontSize && (['sm', 'md', 'lg'] as const).map(sz => <button key={sz} type="button" aria-pressed={fontSize === sz} onClick={() => onFontSize(sz)}>{sz === 'sm' ? '小' : sz === 'md' ? '中' : '大'}</button>)}{onNarrowChange && <button type="button" aria-pressed={narrow} onClick={() => onNarrowChange(!narrow)}>{narrow ? '标准栏' : '专注窄栏'}</button>}</div>}
      <ol className="ro-toc-list">{items.map(item => <li key={item.id} data-depth={Math.min(2, item.depth ?? 0)}><a href={`#${encodeURIComponent(item.id)}`} aria-current={activeId === item.id ? 'location' : undefined} onClick={() => onSelect?.(item.id)}><i className={`ro-dot is-${pulseTone(item.retention)}`} aria-hidden="true" /><span>{item.title}</span></a></li>)}</ol>
    </aside>
  );
}

export function OrbitSalienceStrip({ blockId, marginalExpectedForgetting, prompts, onSubmit }: {
  blockId: string; marginalExpectedForgetting: number; prompts: readonly OrbitPrompt[];
  onSubmit?: (promptId: string, outcome: 'recalled' | 'shaky' | 'skipped') => void;
}) {
  const [dismissed, setDismissed] = useState(false);
  const [done, setDone] = useState<Record<string, string>>({});
  if (dismissed || marginalExpectedForgetting < 2 || !prompts.length) return null;
  const answer = (promptId: string, outcome: 'recalled' | 'shaky' | 'skipped') => {
    setDone(prev => ({ ...prev, [promptId]: outcome }));
    onSubmit?.(promptId, outcome);
    void api('/bus/orbit-salience', { method: 'POST', body: { blockId, promptId, outcome } }).catch(() => null);
  };
  const skip = (e: MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    setDismissed(true);
  };
  return (
    <details className="ro-orbit" open>
      <summary className="ro-orbit-summary"><span>节末自检 · 回顾本节要点</span><button type="button" className="ro-skip" onClick={skip}>先跳过</button></summary>
      <div className="ro-orbit-body">{prompts.map(p => <div key={p.id} className="ro-orbit-item"><p>{p.prompt}{p.source && <small> · {p.source}</small>}</p>{done[p.id] ? <span className="ro-orbit-done">已记入掌握曲线</span> : <div className="ro-orbit-actions"><button type="button" onClick={() => answer(p.id, 'recalled')}>想起来了</button><button type="button" onClick={() => answer(p.id, 'shaky')}>有点模糊</button><button type="button" onClick={() => answer(p.id, 'skipped')}>跳过</button></div>}</div>)}</div>
    </details>
  );
}
