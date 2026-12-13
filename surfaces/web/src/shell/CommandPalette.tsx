import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { api } from '../api';
import { recordKindLabel } from '../learning-labels';
import { isImeComposing } from '../ui/ime';
import './command-palette.css';

export interface CommandPaletteItem {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly subtitle: string;
  readonly href: string;
}
export const KIND_LABELS: Readonly<Record<string, string>> = {
  textbook: '教材', concept: '概念', classroom: '课堂', paper: '试卷',
  question: '题目', material: '材料', mistake: '错题', note: '笔记', action: '快捷',
};
const LATEX_SYMBOLS: Readonly<Record<string, string>> = {
  times: '×', cdot: '·', div: '÷', pm: '±', mp: '∓', le: '≤', leq: '≤', ge: '≥', geq: '≥',
  neq: '≠', ne: '≠', approx: '≈', infty: '∞', pi: 'π', alpha: 'α', beta: 'β', gamma: 'γ',
  delta: 'δ', Delta: 'Δ', theta: 'θ', lambda: 'λ', mu: 'μ', omega: 'ω', Omega: 'Ω',
  sum: '∑', int: '∫', to: '→', rightarrow: '→', leftarrow: '←', in: '∈', subset: '⊂',
};
const TEX_ESCAPE_RE = new RegExp('\\\\\\\\(?=[A-Za-z()\\[\\]])', 'g');

export function sanitizePaletteLatex(raw: string): string {
  if (!raw) return '';
  let text = raw.replace(TEX_ESCAPE_RE, '\\').replace(/\$\$([\s\S]*?)\$\$/g, ' $1 ')
    .replace(/\\\[([\s\S]*?)\\\]/g, ' $1 ').replace(/\\\(([\s\S]*?)\\\)/g, ' $1 ')
    .replace(/(?<!\\)\$([^$]+?)(?<!\\)\$/g, ' $1 ')
    .replace(/(?<!\\)(?:\$\$|\$|\\\(|\\\[)[^$\n]*$/, '');
  for (let i = 0; i < 3; i += 1) {
    text = text.replace(/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, '$1/$2')
      .replace(/\\sqrt\s*\{([^{}]*)\}/g, '√($1)')
      .replace(/\\(?:text|mathrm|mathbf|mathit|operatorname)\s*\{([^{}]*)\}/g, '$1');
  }
  return text.replace(/\\(?:left|right)\b/g, '')
    .replace(/\\([A-Za-z]+)\b/g, (_, name: string) => LATEX_SYMBOLS[name] ?? '')
    .replace(/\\[,;:! ]/g, ' ').replace(/\\([${}%&_#])/g, '$1').replace(/[{}]/g, '').replace(/\s+/g, ' ').trim();
}

export function dedupeCommandPaletteItems(items: readonly CommandPaletteItem[]): CommandPaletteItem[] {
  const seenIds = new Set<string>();
  const seenConcepts = new Set<string>();
  return items.filter(item => {
    if (seenIds.has(item.id)) return false;
    seenIds.add(item.id);
    if (item.kind === 'concept') {
      const key = sanitizePaletteLatex(item.title).toLowerCase();
      if (key && seenConcepts.has(key)) return false;
      if (key) seenConcepts.add(key);
    }
    return true;
  });
}
const OFFLINE_ITEMS: readonly CommandPaletteItem[] = (
  [
    ['action:listen-only', 'action', '今天只听不考', '切换到只听讲不测验模式', '/today?mode=roam'],
    ['action:capture', 'action', '发起拍照交入', '拍卷、讲义或笔记快速入库', '/intake'],
    ['action:directive', 'action', '新建长期嘱托', '给学习同伴写一条长期规则', '/me/memory?new=directive'],
    ['action:textbooks', 'textbook', '活教材书架', '打开个人活教材', '/textbooks'],
    ['action:classrooms', 'classroom', '近期课堂', '进入正式开课或回看旧课堂', '/classroom'],
    ['action:mistakes', 'mistake', '错题复盘', '按规律回看错题本', '/review'],
    ['action:graph', 'concept', '概念中心', '查看知识图谱、母题与方法网络', '/materials?tab=graph'],
  ] as const
).map(([id, kind, title, subtitle, href]) => ({ id, kind, title, subtitle, href }));

export function CommandPalette({ open, onClose, onNavigate, onAction, onHelp }: {
  onHelp?: (sheet: 'support' | 'shortcuts') => void;
  open: boolean; onClose: () => void; onNavigate: (href: string) => void; onAction?: (id: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<readonly CommandPaletteItem[]>(OFFLINE_ITEMS);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!open) return;
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setQuery('');
    inputRef.current?.focus();
    return () => {
      openerRef.current?.focus?.();
    };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    setActive(0);
    const ctrl = new AbortController();
    const needle = query.trim().toLowerCase();
    const fallback = () => OFFLINE_ITEMS.filter(i => !needle || `${i.title} ${i.subtitle}`.toLowerCase().includes(needle));
    const timer = window.setTimeout(
      () => {
        void api<{ items: CommandPaletteItem[] }>(`/bus/query?q=${encodeURIComponent(query)}`, { signal: ctrl.signal })
          .then(res => !ctrl.signal.aborted && setItems(res.items.length ? dedupeCommandPaletteItems(res.items) : fallback()))
          .catch(() => !ctrl.signal.aborted && setItems(fallback()));
      },
      query ? 120 : 0,
    );
    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [open, query]);
  useEffect(() => {
    listRef.current?.children[active]?.scrollIntoView?.({ block: 'nearest' });
  }, [active, items.length]);
  useEffect(() => {
    if (!open) return;
    const onWindowKeyDown = (e: globalThis.KeyboardEvent) => {
      if (isImeComposing(e) || e.defaultPrevented || e.key !== 'Escape') return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onWindowKeyDown);
    return () => window.removeEventListener('keydown', onWindowKeyDown);
  }, [open, onClose]);
  if (!open) return null;
  const pick = (item: CommandPaletteItem) => {
    if (item.kind === 'action' && onAction) onAction(item.id);
    onNavigate(item.href);
    onClose();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(e) || !['Escape', 'ArrowDown', 'ArrowUp', 'Enter'].includes(e.key)) return;
    e.preventDefault();
    if (e.key === 'Escape') onClose();
    else if (e.key === 'ArrowDown') setActive(i => (items.length ? (i + 1) % items.length : 0));
    else if (e.key === 'ArrowUp') setActive(i => (items.length ? (i - 1 + items.length) % items.length : 0));
    else if (items[active]) pick(items[active]);
  };
  return (
    <div className="cmd-palette-backdrop" role="presentation" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="cmd-palette" role="dialog" aria-modal="true" aria-label="全局命令面板">
        <div className="cmd-palette-input-row">
          <input
            ref={inputRef} className="cmd-palette-input" type="search" role="combobox" aria-expanded="true"
            aria-controls="cmd-palette-listbox" aria-activedescendant={items[active] ? `cmd-opt-${active}` : undefined}
            value={query} onChange={e => setQuery(e.target.value)} onKeyDown={onKeyDown}
            placeholder="搜索教材、课堂、概念、试卷或快捷操作…" aria-label="搜索命令与学习对象"
          />
          <kbd className="cmd-palette-kbd">Esc</kbd>
        </div>
        <ul ref={listRef} id="cmd-palette-listbox" className="cmd-palette-list" role="listbox">
          {items.map((item, idx) => {
            const title = sanitizePaletteLatex(item.title) || item.title;
            const subtitle = sanitizePaletteLatex(item.subtitle);
            return (
              <li
                id={`cmd-opt-${idx}`} key={item.id} role="option" aria-selected={idx === active}
                className={idx === active ? 'cmd-palette-item is-active' : 'cmd-palette-item'}
                onMouseEnter={() => setActive(idx)} onClick={() => pick(item)}
              >
                <span className="cmd-palette-kind">{KIND_LABELS[item.kind] ?? recordKindLabel(item.kind)}</span>
                <span className="cmd-palette-copy">
                  <strong>{title}</strong>
                  {subtitle && subtitle !== title && <small>{subtitle}</small>}
                </span>
              </li>
            );
          })}
          {!items.length && <li className="cmd-palette-empty">暂无匹配项，可按 Esc 关闭或尝试其他关键词。</li>}
        </ul>
        {onHelp && (
          <footer className="cmd-palette-help">
            <button type="button" className="text-button" onClick={() => { onClose(); onHelp('support'); }}>需要帮助</button>
            <button type="button" className="text-button" onClick={() => { onClose(); onHelp('shortcuts'); }}>快捷键速查</button>
          </footer>
        )}
      </div>
    </div>
  );
}
export default CommandPalette;
