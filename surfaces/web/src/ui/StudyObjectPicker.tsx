import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import type { CurrentObject } from '../current-record';
import { Icon } from '../icons';
import { Button } from './Button';
import { DialogHost } from './DialogHost';
import { isImeComposing } from './ime';
import './study-object-picker.css';

export type StudyObjectKind =
  | 'concept'
  | 'fault'
  | 'mistake'
  | 'question'
  | 'note'
  | 'material'
  | 'textbook'
  | 'paper';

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
  concept: '知识点',
  fault: '错因',
  mistake: '错题',
  question: '题目',
  note: '笔记',
  material: '材料',
  textbook: '活教材',
  paper: '试卷',
};

type FilterTab = 'all' | 'concept' | 'fault_mistake' | 'question' | 'note' | 'material_textbook' | 'paper';

const FILTER_TABS: readonly { id: FilterTab; label: string; kinds: readonly StudyObjectKind[] }[] = [
  { id: 'all', label: '全部', kinds: ['concept', 'fault', 'mistake', 'question', 'note', 'material', 'textbook', 'paper'] },
  { id: 'concept', label: '知识点', kinds: ['concept'] },
  { id: 'fault_mistake', label: '错因与错题', kinds: ['fault', 'mistake'] },
  { id: 'question', label: '题目', kinds: ['question'] },
  { id: 'note', label: '笔记', kinds: ['note'] },
  { id: 'material_textbook', label: '材料与教材', kinds: ['material', 'textbook'] },
  { id: 'paper', label: '试卷', kinds: ['paper'] },
];

const DEFAULT_KINDS: readonly StudyObjectKind[] = [
  'concept', 'fault', 'mistake', 'question', 'note', 'material', 'textbook', 'paper',
];

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

function plainPreview(raw: string | undefined, max = 90): string {
  if (!raw) return '';
  return raw
    .replace(/\\mathrm\{([^}]*)\}/g, '$1')
    .replace(/\\Omega\b/g, 'Ω')
    .replace(/\\rightleftharpoons\b/g, '⇌')
    .replace(/\\times\b/g, '×')
    .replace(/\\,/g, ' ')
    .replace(/\$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

export function studyObjectKey(item: Pick<StudyObjectItem, 'kind' | 'id'>): string {
  return `${item.kind}:${item.id}`;
}

export function extractSingleCurrentObject(items: readonly StudyObjectItem[]): CurrentObject | undefined {
  const bindable = items.filter(
    item =>
      (item.recordKind === 'page' || item.recordKind === 'attempt') &&
      ULID_RE.test(item.id) &&
      typeof item.rev === 'number' &&
      Number.isSafeInteger(item.rev) &&
      item.rev > 0,
  );
  if (bindable.length !== 1) return undefined;
  const only = bindable[0]!;
  return { kind: only.recordKind!, id: only.id, rev: only.rev! };
}

export function formatStudyObjectClassroomTopic(items: readonly StudyObjectItem[], userText: string): string {
  const note = userText.trim();
  if (!items.length) return note.slice(0, 300);
  const summary = items
    .map(item => `【${STUDY_OBJECT_KIND_LABEL[item.kind]}】${item.title}`)
    .join('、');
  const composed = note ? `围绕 ${summary}：${note}` : `围绕 ${summary} 上一节针对性精讲与练习课`;
  return composed.slice(0, 300);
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
  items?: readonly {
    id: string;
    kind: string;
    title: string;
    subtitle?: string;
    href?: string;
    rev?: number;
    recordKind?: 'page' | 'attempt';
  }[];
};
type FaultPatternRes = {
  patterns?: readonly {
    id?: string;
    faultTag?: string;
    label?: string;
    summary?: string;
    conceptTitle?: string;
    count?: number;
  }[];
};
type ReviewItemRes = readonly {
  id?: string;
  concept?: string;
  prompt?: string;
  faultSummary?: string;
  paperId?: string;
}[];

export function StudyObjectChips({
  items,
  onRemove,
  disabled = false,
}: {
  readonly items: readonly StudyObjectItem[];
  readonly onRemove?: ((item: StudyObjectItem) => void) | undefined;
  readonly disabled?: boolean | undefined;
}) {
  if (!items.length) return null;
  return (
    <div className="sop-chips" role="list" aria-label="已选学习项">
      {items.map(item => (
        <span key={studyObjectKey(item)} className="sop-chip" role="listitem">
          <span className="sop-chip-kind">{STUDY_OBJECT_KIND_LABEL[item.kind]}</span>
          <span className="sop-chip-title" title={item.title}>{item.title}</span>
          {onRemove && !disabled && (
            <button
              type="button"
              className="sop-chip-remove"
              aria-label={`移除 ${item.title}`}
              onClick={() => onRemove(item)}
            >
              <Icon name="close" />
            </button>
          )}
        </span>
      ))}
    </div>
  );
}

export function StudyObjectPickerDialog({
  open,
  onClose,
  selected,
  onChange,
  allowedKinds = DEFAULT_KINDS,
  multiple = true,
  maxSelect = 6,
  title = '选择学习项',
  confirmLabel = '确认加入',
  extraItems,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly selected: readonly StudyObjectItem[];
  readonly onChange: (next: StudyObjectItem[]) => void;
  readonly allowedKinds?: readonly StudyObjectKind[] | undefined;
  readonly multiple?: boolean | undefined;
  readonly maxSelect?: number | undefined;
  readonly title?: string | undefined;
  readonly confirmLabel?: string | undefined;
  readonly extraItems?: readonly StudyObjectItem[] | undefined;
}) {
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<FilterTab>('all');
  const [loading, setLoading] = useState(false);
  const [catalog, setCatalog] = useState<StudyObjectItem[]>([]);
  const [draft, setDraft] = useState<StudyObjectItem[]>([...selected]);
  const inputRef = useRef<HTMLInputElement>(null);
  const allowedSet = useMemo(() => new Set<StudyObjectKind>(allowedKinds), [allowedKinds]);
  const busKinds = useMemo(
    () => allowedKinds.filter(k => k !== 'fault'),
    [allowedKinds],
  );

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
    const timer = window.setTimeout(() => {
      setLoading(true);
      const qs = new URLSearchParams({
        q: query.trim(),
        actions: '0',
        limit: '60',
        ...(busKinds.length ? { kinds: busKinds.join(',') } : {}),
      });
      const tasks: Promise<StudyObjectItem[]>[] = [];
      if (busKinds.length) {
        tasks.push(
          api<BusQueryRes>(`/bus/query?${qs.toString()}`, { signal: ctrl.signal, cache: 'no-store' })
            .then(res => (res.items ?? []).flatMap<StudyObjectItem>(it => {
              if (!allowedSet.has(it.kind as StudyObjectKind)) return [];
              return [{
                id: it.id,
                kind: it.kind as StudyObjectKind,
                title: plainPreview(it.title, 70) || STUDY_OBJECT_KIND_LABEL[it.kind as StudyObjectKind],
                subtitle: plainPreview(it.subtitle, 100),
                href: it.href,
                rev: it.rev,
                recordKind: it.recordKind,
              }];
            }))
            .catch(() => []),
        );
      }
      if (allowedSet.has('fault')) {
        tasks.push(
          api<FaultPatternRes>('/fault-patterns', { signal: ctrl.signal, cache: 'no-store' })
            .then(res => (res.patterns ?? []).flatMap<StudyObjectItem>((p, i) => {
              const label = p.label?.trim() || p.faultTag?.trim();
              if (!label) return [];
              const sub = [p.conceptTitle, p.summary, p.count ? `累计 ${p.count} 次` : ''].filter(Boolean).join(' · ');
              return [{ id: p.id || `fault:${label}:${i}`, kind: 'fault', title: label, subtitle: plainPreview(sub, 100) }];
            }))
            .catch(() => []),
        );
      }
      if (allowedSet.has('mistake')) {
        tasks.push(
          api<ReviewItemRes>('/review', { signal: ctrl.signal, cache: 'no-store' })
            .then(res => (Array.isArray(res) ? res : []).flatMap<StudyObjectItem>((m, i) => {
              const titleText = plainPreview(m.concept || m.prompt, 64);
              if (!titleText) return [];
              return [{
                id: m.id || `review:${i}`,
                kind: 'mistake',
                title: titleText,
                subtitle: plainPreview(m.faultSummary || m.prompt, 100),
              }];
            }))
            .catch(() => []),
        );
      }
      void Promise.all(tasks).then(groups => {
        if (ctrl.signal.aborted) return;
        const merged: StudyObjectItem[] = [];
        const seen = new Set<string>();
        for (const item of [...(extraItems ?? []), ...groups.flat()]) {
          if (!allowedSet.has(item.kind)) continue;
          const k = studyObjectKey(item);
          if (seen.has(k)) continue;
          seen.add(k);
          merged.push(item);
        }
        setCatalog(merged);
        setLoading(false);
      });
    }, query.trim() ? 140 : 0);
    return () => { window.clearTimeout(timer); ctrl.abort(); };
  }, [open, query, busKinds, allowedSet, extraItems]);

  const visibleTabs = useMemo(
    () => FILTER_TABS.filter(t => t.id === 'all' || t.kinds.some(k => allowedSet.has(k))),
    [allowedSet],
  );

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const activeTab = FILTER_TABS.find(t => t.id === tab);
    return catalog.filter(item => {
      if (activeTab && activeTab.id !== 'all' && !activeTab.kinds.includes(item.kind)) return false;
      if (!needle) return true;
      return `${item.title} ${item.subtitle ?? ''} ${STUDY_OBJECT_KIND_LABEL[item.kind]}`.toLowerCase().includes(needle);
    });
  }, [catalog, tab, query]);

  const tabCounts = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const matching = needle
      ? catalog.filter(i => `${i.title} ${i.subtitle ?? ''} ${STUDY_OBJECT_KIND_LABEL[i.kind]}`.toLowerCase().includes(needle))
      : catalog;
    const counts: Record<FilterTab, number> = {
      all: matching.length, concept: 0, fault_mistake: 0, question: 0, note: 0, material_textbook: 0, paper: 0,
    };
    for (const item of matching) {
      if (item.kind === 'concept') counts.concept += 1;
      else if (item.kind === 'fault' || item.kind === 'mistake') counts.fault_mistake += 1;
      else if (item.kind === 'question') counts.question += 1;
      else if (item.kind === 'note') counts.note += 1;
      else if (item.kind === 'material' || item.kind === 'textbook') counts.material_textbook += 1;
      else if (item.kind === 'paper') counts.paper += 1;
    }
    return counts;
  }, [catalog, query]);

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
      if (prev.length >= maxSelect) return prev;
      return [...prev, item];
    });
  }

  return (
    <DialogHost
      open={open}
      onClose={onClose}
      variant="modal"
      title={title}
      ariaLabel={title}
      className="sop-dialog"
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
            ref={inputRef}
            type="search"
            className="sop-search"
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && !isImeComposing(e) && filtered[0]) {
                e.preventDefault();
                toggleItem(filtered[0]);
              }
            }}
            placeholder="搜索知识点、错因、题目、笔记或材料…"
            aria-label="搜索学习项"
          />
        </div>

        {visibleTabs.length > 2 && (
          <div className="sop-tabs" role="tablist" aria-label="按类型筛选">
            {visibleTabs.map(t => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                className={`sop-tab ${tab === t.id ? 'is-active' : ''}`}
                onClick={() => setTab(t.id)}
              >
                <span>{t.label}</span>
                {tabCounts[t.id] > 0 && <small>{tabCounts[t.id]}</small>}
              </button>
            ))}
          </div>
        )}

        {multiple && draft.length > 0 && (
          <StudyObjectChips
            items={draft}
            onRemove={item => setDraft(prev => prev.filter(p => studyObjectKey(p) !== studyObjectKey(item)))}
          />
        )}

        <div className="sop-list" role="listbox" aria-multiselectable={multiple}>
          {loading && !filtered.length ? (
            <p className="sop-empty" role="status">正在读取学习库…</p>
          ) : filtered.length === 0 ? (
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
                  key={key}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  disabled={capped}
                  className={`sop-row ${isSelected ? 'is-selected' : ''}`}
                  onClick={() => toggleItem(item)}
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
  selected,
  onChange,
  allowedKinds = DEFAULT_KINDS,
  multiple = true,
  maxSelect = 6,
  label = '选学习项',
  title = '选择学习项',
  confirmLabel = '确认加入',
  disabled = false,
  className = '',
  extraItems,
}: {
  readonly selected: readonly StudyObjectItem[];
  readonly onChange: (next: StudyObjectItem[]) => void;
  readonly allowedKinds?: readonly StudyObjectKind[] | undefined;
  readonly multiple?: boolean | undefined;
  readonly maxSelect?: number | undefined;
  readonly label?: string | undefined;
  readonly title?: string | undefined;
  readonly confirmLabel?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
  readonly extraItems?: readonly StudyObjectItem[] | undefined;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className={`sop-trigger ${selected.length > 0 ? 'is-active' : ''} ${className}`.trim()}
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        <Icon name="plus" />
        <span>{selected.length > 0 ? `${label} (${selected.length})` : label}</span>
      </button>
      <StudyObjectPickerDialog
        open={open}
        onClose={() => setOpen(false)}
        selected={selected}
        onChange={onChange}
        allowedKinds={allowedKinds}
        multiple={multiple}
        maxSelect={maxSelect}
        title={title}
        confirmLabel={confirmLabel}
        extraItems={extraItems}
      />
    </>
  );
}
