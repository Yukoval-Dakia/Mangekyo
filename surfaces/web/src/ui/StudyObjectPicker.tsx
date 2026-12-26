import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import type { CurrentObject } from '../current-record';
import { Icon } from '../icons';
import { isUlid } from '../shared/safe-values';
import { Button } from './Button';
import { DialogHost } from './DialogHost';
import { isImeComposing } from './ime';
import './study-object-picker.css';

export type StudyObjectKind = 'concept' | 'fault' | 'mistake' | 'question' | 'note' | 'material' | 'textbook' | 'paper';

export type StudyObjectItem = {
  readonly id: string;
  readonly rev?: number | undefined;
  readonly kind: StudyObjectKind;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly href?: string | undefined;
  readonly recordKind?: 'page' | 'attempt' | undefined;
};

export const STUDY_OBJECT_KIND_LABEL: Readonly<Record<StudyObjectKind, string>> = {
  concept: '知识点', fault: '错因', mistake: '错题', question: '题目',
  note: '笔记', material: '材料', textbook: '活教材', paper: '试卷',
};

type FilterTab = 'all' | 'concept' | 'fault_mistake' | 'question' | 'note' | 'material_textbook' | 'paper';

const DEFAULT_KINDS: readonly StudyObjectKind[] = [
  'concept', 'fault', 'mistake', 'question', 'note', 'material', 'textbook', 'paper'];

const FILTER_TABS: readonly { id: FilterTab; label: string; kinds: readonly StudyObjectKind[] }[] = [
  { id: 'all', label: '全部', kinds: DEFAULT_KINDS },
  { id: 'concept', label: '知识点', kinds: ['concept'] },
  { id: 'fault_mistake', label: '错因与错题', kinds: ['fault', 'mistake'] },
  { id: 'question', label: '题目', kinds: ['question'] },
  { id: 'note', label: '笔记', kinds: ['note'] },
  { id: 'material_textbook', label: '材料与教材', kinds: ['material', 'textbook'] },
  { id: 'paper', label: '试卷', kinds: ['paper'] },
];

const SUB_MAP: Readonly<Record<string, string>> = {
  '0': '₀',
  '1': '₁',
  '2': '₂',
  '3': '₃',
  '4': '₄',
  '5': '₅',
  '6': '₆',
  '7': '₇',
  '8': '₈',
  '9': '₉',
  '+': '₊',
  '-': '₋',
  '=': '₌',
  '(': '₍',
  ')': '₎',
};
const SUP_MAP: Readonly<Record<string, string>> = {
  '0': '⁰',
  '1': '¹',
  '2': '²',
  '3': '³',
  '4': '⁴',
  '5': '⁵',
  '6': '⁶',
  '7': '⁷',
  '8': '⁸',
  '9': '⁹',
  '+': '⁺',
  '-': '⁻',
  '=': '⁼',
  '(': '⁽',
  ')': '⁾',
  n: 'ⁿ',
};
const TEX_SYMBOLS: Readonly<Record<string, string>> = {
  Omega: 'Ω',
  Delta: 'Δ',
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  theta: 'θ',
  lambda: 'λ',
  mu: 'μ',
  pi: 'π',
  rho: 'ρ',
  sigma: 'σ',
  omega: 'ω',
  eta: 'η',
  phi: 'φ',
  varphi: 'φ',
  infty: '∞',
  rightleftharpoons: '⇌',
  rightarrow: '→',
  leftarrow: '←',
  to: '→',
  Rightarrow: '⇒',
  Leftrightarrow: '⇔',
  times: '×',
  cdot: '·',
  div: '÷',
  pm: '±',
  mp: '∓',
  le: '≤',
  leq: '≤',
  ge: '≥',
  geq: '≥',
  ne: '≠',
  neq: '≠',
  approx: '≈',
  degree: '°',
  circ: '°',
};
const mapScript = (s: string, table: Readonly<Record<string, string>>) => [...s].map(c => table[c] ?? c).join('');

function plainPreview(raw: string | undefined, max = 90): string {
  if (!raw) return '';
  return raw
    .replace(/\\(?:text|mathrm|mathbf|mathit|textbf|textit|operatorname|ce|rm)\{([^{}]*)\}/g, '$1')
    .replace(/\\frac\{([^{}]*)\}\{([^{}]*)\}/g, '$1/$2')
    .replace(/\\sqrt\{([^{}]*)\}/g, '√($1)')
    .replace(/\\(?:text|mathrm|mathbf|mathit|textbf|textit|operatorname|ce|rm)(?=\s*\{)/g, '')
    .replace(/\\(?:left|right)\b/g, '')
    .replace(/\\(?:,|;|:|!|quad|qquad|\s)/g, ' ')
    .replace(/\\([A-Za-z]+)\b/g, (_, name: string) => TEX_SYMBOLS[name] ?? '')
    .replace(/\\[()[\]]/g, '')
    .replace(/\^\{([^{}]*)\}/g, (_, v: string) => mapScript(v, SUP_MAP))
    .replace(/\^([0-9+\-n])/g, (_, v: string) => SUP_MAP[v] ?? v)
    .replace(/_\{([^{}]*)\}/g, (_, v: string) => mapScript(v, SUB_MAP))
    .replace(/_([0-9+\-])/g, (_, v: string) => SUB_MAP[v] ?? v)
    .replace(/_([A-Za-z])(?![A-Za-z0-9_])/g, '$1')
    .replace(/\\([%_])/g, '$1')
    .replace(/[$]+/g, '')
    .replace(/[{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

export const studyObjectKey = (item: Pick<StudyObjectItem, 'kind' | 'id'>): string => `${item.kind}:${item.id}`;

export function extractSingleCurrentObject(items: readonly StudyObjectItem[]): CurrentObject | undefined {
  const bindable = items.filter(
    item => (item.recordKind === 'page' || item.recordKind === 'attempt') &&
      isUlid(item.id) && typeof item.rev === 'number' && Number.isSafeInteger(item.rev) && item.rev > 0,
  );
  if (bindable.length !== 1) return undefined;
  const only = bindable[0]!;
  return { kind: only.recordKind!, id: only.id, rev: only.rev! };
}

export function formatStudyObjectClassroomTopic(items: readonly StudyObjectItem[], userText: string): string {
  const note = userText.trim();
  if (!items.length) return note.slice(0, 300);
  const summary = items.map(item => `【${STUDY_OBJECT_KIND_LABEL[item.kind]}】${item.title}`).join('、');
  return (note ? `围绕 ${summary}：${note}` : `围绕 ${summary} 上一节针对性精讲与练习课`).slice(0, 300);
}

export function formatStudyObjectCompanionContext(items: readonly StudyObjectItem[], userText: string): string {
  const note = userText.trim();
  if (!items.length) return note;
  const header = items
    .map(item => {
      const sub = item.subtitle && item.subtitle !== item.title ? `（${plainPreview(item.subtitle, 80)}）` : '';
      return `【${STUDY_OBJECT_KIND_LABEL[item.kind]}：${item.title}】${sub}`;
    })
    .join('\n');
  return note ? `${header}\n\n${note}` : `${header}\n\n请结合上面选中的学习项，帮我理清关键思路。`;
}

type BusQueryRes = {
  items?: readonly { id: string; kind: string; title: string; subtitle?: string; href?: string; rev?: number; recordKind?: 'page' | 'attempt';
  }[];
};
type FaultPatternRes = {
  patterns?: readonly {
    id?: string; faultTag?: string; label?: string; summary?: string; conceptTitle?: string; count?: number;
    anchor?: { tenSecondCheck?: string };
  }[];
};
type ReviewItemRes = readonly { id?: string; concept?: string; prompt?: string; faultSummary?: string; paperId?: string }[];

export function StudyObjectChips({ items, onRemove, disabled = false,
}: {
  readonly items: readonly StudyObjectItem[];
  readonly onRemove?: ((item: StudyObjectItem) => void) | undefined;
  readonly disabled?: boolean | undefined;
}) {
  if (!items.length) return null;
  return (
    <div className="sop-chips" role="list" aria-label="已选学习项">
      {items.map(item => {
        const label = plainPreview(item.title, 70) || item.title;
        return (
        <span key={studyObjectKey(item)} className="sop-chip" role="listitem">
          <span className="sop-chip-kind">{STUDY_OBJECT_KIND_LABEL[item.kind]}</span>
          <span className="sop-chip-title" title={label}>{label}</span>
          {onRemove && !disabled && (
            <button type="button" className="sop-chip-remove" aria-label={`移除 ${label}`} onClick={() => onRemove(item)}>
              <Icon name="close" />
            </button>
          )}
        </span>
      );
      })}
    </div>
  );
}

interface PickerSharedProps {
  readonly selected: readonly StudyObjectItem[];
  readonly onChange: (next: StudyObjectItem[]) => void;
  readonly allowedKinds?: readonly StudyObjectKind[] | undefined;
  readonly multiple?: boolean | undefined;
  readonly maxSelect?: number | undefined;
  readonly title?: string | undefined;
  readonly confirmLabel?: string | undefined;
  readonly extraItems?: readonly StudyObjectItem[] | undefined;
}

export function StudyObjectPickerDialog({
  open, onClose, selected, onChange, allowedKinds = DEFAULT_KINDS, multiple = true,
  maxSelect = 6, title = '选择学习项', confirmLabel = '确认加入', extraItems,
}: PickerSharedProps & { readonly open: boolean; readonly onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<FilterTab>('all');
  const [loading, setLoading] = useState(false);
  const [catalog, setCatalog] = useState<StudyObjectItem[]>([]);
  const [draft, setDraft] = useState<StudyObjectItem[]>([...selected]);
  const inputRef = useRef<HTMLInputElement>(null);
  const reviewItems = useRef<Promise<StudyObjectItem[]> | null>(null);
  const includeFaults = allowedKinds.includes('fault');
  const includeMistakes = allowedKinds.includes('mistake');
  const allowedSet = useMemo(() => new Set<StudyObjectKind>(allowedKinds), [allowedKinds]);
  const busKinds = useMemo(() => allowedKinds.filter(k => k !== 'fault'), [allowedKinds]);

  useEffect(() => {
    if (!open) return;
    setDraft([...selected]);
    setQuery('');
    setTab('all');
    window.setTimeout(() => inputRef.current?.focus(), 20);
  }, [open, selected]);

  useEffect(() => {
    if (!open) return;
    const ctrl = new AbortController();
    const opts = { signal: ctrl.signal, cache: 'no-store' as const };
    const tasks: Promise<StudyObjectItem[]>[] = [];
    if (includeFaults) {
      tasks.push(api<FaultPatternRes>('/fault-patterns?patternsOnly=1', opts)
        .then(res => (res.patterns ?? []).flatMap<StudyObjectItem>((p, i) => {
          const label = p.label?.trim() || p.faultTag?.trim() || p.anchor?.tenSecondCheck?.trim();
          if (!label) return [];
          const sub = [p.conceptTitle, p.summary, p.count ? `累计 ${p.count} 次` : ''].filter(Boolean).join(' · ');
          return [{
            id: p.id || `fault:${label}:${i}`, kind: 'fault', title: plainPreview(label, 70), subtitle: plainPreview(sub, 100),
          }];
        })).catch(() => []));
    }
    if (includeMistakes) {
      tasks.push(api<ReviewItemRes>('/review', opts)
        .then(res => (Array.isArray(res) ? res : []).flatMap<StudyObjectItem>((m, i) => {
          const title = plainPreview(m.concept || m.prompt, 64);
          return title ? [{
            id: m.id || `review:${i}`, kind: 'mistake', title, subtitle: plainPreview(m.faultSummary || m.prompt, 100),
          }] : [];
        })).catch(() => []));
    }
    reviewItems.current = Promise.all(tasks).then(groups => groups.flat());
    return () => {
      ctrl.abort();
      reviewItems.current = null;
      setCatalog([]);
    };
  }, [open, includeFaults, includeMistakes]);

  useEffect(() => {
    if (!open) return;
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => {
      setLoading(true);
      const qs = new URLSearchParams({ q: query.trim(), actions: '0', limit: '60', ...(busKinds.length ? { kinds: busKinds.join(',') } : {}),
        });
      const opts = { signal: ctrl.signal, cache: 'no-store' as const };
      const tasks: Promise<StudyObjectItem[]>[] = [];
      if (busKinds.length) {
        tasks.push(
          api<BusQueryRes>(`/bus/query?${qs.toString()}`, opts)
            .then(res => (res.items ?? []).flatMap<StudyObjectItem>(it =>
                  allowedSet.has(it.kind as StudyObjectKind) ? [{
              id: it.id, kind: it.kind as StudyObjectKind,
              title: plainPreview(it.title, 70) || STUDY_OBJECT_KIND_LABEL[it.kind as StudyObjectKind],
              subtitle: plainPreview(it.subtitle, 100), href: it.href, rev: it.rev, recordKind: it.recordKind,
            },
                      ] : [],
                ),
              )
            .catch(() => []),
        );
      }
      if (reviewItems.current) tasks.push(reviewItems.current);
      void Promise.all(tasks).then(groups => {
        if (ctrl.signal.aborted) return;
        const merged: StudyObjectItem[] = [];
        const seen = new Set<string>();
        for (const rawItem of [...(extraItems ?? []), ...groups.flat()]) {
            const item: StudyObjectItem = {
              ...rawItem,
              title: plainPreview(rawItem.title, 70) || rawItem.title,
              ...(rawItem.subtitle ? { subtitle: plainPreview(rawItem.subtitle, 100) } : {}),
            };
            const k = studyObjectKey(item);
          if (!allowedSet.has(item.kind) || seen.has(k)) continue;
          seen.add(k);
          merged.push(item);
        }
        setCatalog(merged);
        setLoading(false);
      });
    }, query.trim() ? 140 : 0,
    );
    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [open, query, busKinds, allowedSet, extraItems]);

  const visibleTabs = useMemo(
    () => FILTER_TABS.filter(t => t.id === 'all' || t.kinds.some(k => allowedSet.has(k))),
    [allowedSet]);

  const searchMatched = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return needle
      ? catalog.filter(i => `${i.title} ${i.subtitle ?? ''} ${STUDY_OBJECT_KIND_LABEL[i.kind]}`.toLowerCase().includes(needle))
      : catalog;
  }, [catalog, query]);

  const tabCounts = useMemo(() => {
    const counts = Object.fromEntries(FILTER_TABS.map(t => [t.id, 0])) as Record<FilterTab, number>;
    counts.all = searchMatched.length;
    for (const item of searchMatched) {
      const owner = FILTER_TABS.find(t => t.id !== 'all' && t.kinds.includes(item.kind));
      if (owner) counts[owner.id] += 1;
    }
    return counts;
  }, [searchMatched]);

  const filtered = useMemo(() => {
    const activeTab = FILTER_TABS.find(t => t.id === tab);
    return !activeTab || activeTab.id === 'all' ? searchMatched : searchMatched.filter(i => activeTab.kinds.includes(i.kind));
  }, [searchMatched, tab]);

  const draftKeys = useMemo(() => new Set(draft.map(studyObjectKey)), [draft]);

  function toggleItem(item: StudyObjectItem) {
    const key = studyObjectKey(item);
    if (!multiple) {
      onChange([item]);
      onClose();
      return;
    }
    setDraft(prev => {
      if (prev.some(p => studyObjectKey(p) === key)) return prev.filter(p => studyObjectKey(p) !== key);
      return prev.length >= maxSelect ? prev : [...prev, item];
    });
  }

  return (
    <DialogHost
      open={open} onClose={onClose} variant="modal" title={title} ariaLabel={title} className="sop-dialog"
      footer={multiple ? (
        <div className="sop-footer">
          <span className="sop-footer-meta">
            {draft.length > 0 ? `已选 ${draft.length}/${maxSelect} 项` : '点选任意知识点、错因、题目或笔记'}
          </span>
          <div className="sop-footer-actions">
            {draft.length > 0 && (
                <Button type="button" variant="text" size="sm" onClick={() => setDraft([])}>清空</Button>
              )}
            <Button type="button" variant="filled" size="sm" onClick={() => { onChange(draft); onClose(); }}>
              {draft.length > 0 ? `${confirmLabel}（${draft.length}）` : '完成'}
            </Button>
          </div>
        </div>
      ) : undefined}
    >
      <div className="sop-body">
        <div className="sop-search-wrap">
          <Icon name="search" />
          <input
            ref={inputRef} type="search" className="sop-search"
            style={{ outline: 'none' }}
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && !isImeComposing(e) && filtered[0]) {
                e.preventDefault();
                toggleItem(filtered[0]);
              }
            }}
            placeholder="搜索知识点、错因、题目、笔记或材料…" aria-label="搜索学习项"
          />
        </div>
        {visibleTabs.length > 2 && (
          <div className="sop-tabs" role="tablist" aria-label="按类型筛选">
            {visibleTabs.map(t => (
              <button
                key={t.id} type="button" role="tab" aria-selected={tab === t.id}
                className={`sop-tab ${tab === t.id ? 'is-active' : ''}`} onClick={() => setTab(t.id)}
              >
                <span>{t.label}</span>
                {tabCounts[t.id] > 0 && <small>{tabCounts[t.id]}</small>}
              </button>
            ))}
          </div>
        )}
        {multiple && draft.length > 0 && (
          <StudyObjectChips items={draft} onRemove={item => setDraft(prev => prev.filter(p => studyObjectKey(p) !== studyObjectKey(item)))} />
        )}
        <div className="sop-list" role="listbox" aria-multiselectable={multiple}>
          {loading && !filtered.length ? (
            <p className="sop-empty" role="status">正在读取学习库…</p>
          ) : !filtered.length ? (
            <p className="sop-empty">
              {query.trim()
                ? '没有找到匹配的学习项，换个关键词试试。'
                : tab === 'fault_mistake'
                  ? '完成练习并交卷后，错题与错因规律会自动出现在这里。'
                  : '当前分类下还没有可用条目。'}
            </p>
          ) : (
            filtered.map(item => {
              const key = studyObjectKey(item);
              const isSelected = draftKeys.has(key);
              const capped = multiple && !isSelected && draft.length >= maxSelect;
              return (
                <button
                  key={key} type="button" role="option" aria-selected={isSelected} disabled={capped}
                  className={`sop-row ${isSelected ? 'is-selected' : ''}`} onClick={() => toggleItem(item)}
                >
                  <span className="sop-row-kind">{STUDY_OBJECT_KIND_LABEL[item.kind]}</span>
                  <span className="sop-row-copy">
                    <strong>{item.title}</strong>
                    {item.subtitle && item.subtitle !== item.title && <small>{item.subtitle}</small>}
                  </span>
                  <span className="sop-row-check" aria-hidden="true">{isSelected ? '✓' : '+'}</span>
                </button>
              );
            })
          )}
        </div>
      </div>
    </DialogHost>
  );
}

export function StudyObjectPickerTrigger({
  label = '选学习项', disabled = false, className = '', ...dialogProps
}: PickerSharedProps & {
  readonly label?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className={`sop-trigger ${dialogProps.selected.length > 0 ? 'is-active' : ''} ${className}`.trim()}
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        <Icon name="plus" />
        <span>{dialogProps.selected.length > 0 ? `${label} (${dialogProps.selected.length})` : label}</span>
      </button>
      <StudyObjectPickerDialog {...dialogProps} open={open} onClose={() => setOpen(false)} />
    </>
  );
}
