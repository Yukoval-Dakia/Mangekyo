import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { markStudyText, withdrawStudyMark, type StudyMarkInput } from './api';
export type MarkedSpan = { readonly start: number; readonly end: number; readonly id?: string };
/** 把一次点击定位到原文的 [start, end)：英文取整词，中文取标点句段；拿不到可靠偏移就不标。 */
function spanAt(container: HTMLElement, event: MouseEvent, text: string, language: 'en' | 'zh'): MarkedSpan | null {
  const root = container.querySelector('[data-mark-text]');
  if (!root) return null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node: Node | null, offset = 0;
  const range = document.createRange();
  while ((node = walker.nextNode())) {
    const length = node.textContent?.length ?? 0;
    if (!length) continue;
    range.selectNodeContents(node);
    const rects = range.getClientRects();
    const hit = [...rects].some(rect => event.clientX >= rect.left - 2 && event.clientX <= rect.right + 2 && event.clientY >= rect.top - 2 && event.clientY <= rect.bottom + 2);
    if (hit) {
      // 二分定位字符，再把 DOM 内的相对位置映射回原始文本偏移。
      let low = 0, high = length;
      while (low < high) {
        const mid = (low + high) >> 1;
        range.setStart(node, mid); range.setEnd(node, Math.min(mid + 1, length));
        const rect = range.getBoundingClientRect();
        if (rect.right < event.clientX || rect.bottom < event.clientY) low = mid + 1; else high = mid;
      }
      const at = offset + low;
      return language === 'en' ? wordSpan(text, at) : clauseSpan(text, at);
    }
    offset += length;
  }
  return null;
}
const letter = (char: string) => /[a-z]/i.test(char);
function wordSpan(text: string, at: number): MarkedSpan | null {
  if (!letter(text[at] ?? '')) return null;
  let start = at, end = at;
  while (start > 0 && letter(text[start - 1] ?? '')) start--;
  while (end < text.length && letter(text[end] ?? '')) end++;
  // 撇号缩写按整词计。
  if (/['’]/.test(text[end] ?? '') && letter(text[end + 1] ?? '')) { end++; while (end < text.length && letter(text[end] ?? '')) end++; }
  return { start, end };
}
function clauseSpan(text: string, at: number): MarkedSpan | null {
  if (!/\p{Script=Han}/u.test(text[at] ?? '')) return null;
  const boundary = /[。！？；;\n]/;
  let start = at, end = at + 1;
  while (start > 0 && !boundary.test(text[start - 1] ?? '')) start--;
  while (end < text.length && !boundary.test(text[end] ?? '')) end++;
  if (end < text.length && /[。！？.!?;；]/.test(text[end] ?? '')) end++;
  return { start, end };
}
/**
 * P3 标词层：默认关闭，打开后点词即入个人复习，后台幂等写入；不写 helpExposure，不影响作答。
 * 已标的词保留琥珀虚线下划线，再次点按可撤销这一处。
 */
export function MarkLayer({ language, region, text, source, marked, onChange, children }: { language: 'en' | 'zh'; readonly region: 'passage' | 'stem' | 'option'; readonly text: string; source: Omit<StudyMarkInput, 'language' | 'region' | 'head' | 'start' | 'end'>; marked: readonly MarkedSpan[]; readonly onChange: (next: readonly MarkedSpan[]) => void; readonly children: ReactNode;
}) {
  const [active, setActive] = useState(false);
  const [toast, setToast] = useState<{ text: string; undo?: string } | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => { setActive(false); }, [source]);
  const chinese = language === 'zh';
  async function onClick(event: MouseEvent<HTMLDivElement>) {
    if (!active || !ref.current) return;
    const span = spanAt(ref.current, event, text, language);
    if (!span) return;
    const existing = marked.find(item => item.start === span.start && item.end === span.end);
    if (existing) return;
    const head = text.slice(span.start, span.end);
    try {
      const saved = await markStudyText({ ...source, language, region, head, start: span.start, end: span.end });
      onChange([...marked, { ...span, id: saved.id }]);
      const elsewhere = marked.some(item => text.slice(item.start, item.end).toLowerCase() === head.toLowerCase());
      window.clearTimeout(timer.current);
      setToast({ text: elsewhere ? `${head} 已在个人复习中 · 已补充本题出处` : `已将 ${head} 加入个人复习`, undo: saved.id });
      timer.current = window.setTimeout(() => setToast(null), 3000);
    } catch { setToast({ text: '这处词句未能标记，请刷新后重试。' }); }
  }
  async function undo(id: string) {
    try { await withdrawStudyMark(id); onChange(marked.filter(item => item.id !== id)); setToast(null); }
    catch { setToast({ text: '未能撤销，请重试。' }); }
  }
  return <div className="mark-layer" data-active={active} onClick={onClick} ref={ref}>
    <button type="button" className="mark-toggle" aria-pressed={active} onClick={event => { event.stopPropagation(); setActive(value => !value); }}>
      {active ? `完成${chinese ? '标句' : '标词'} · ${marked.length}` : `${chinese ? '标句' : '标词'}${marked.length ? ` · ${marked.length}` : ''}`}
    </button>
    {active && <p className="mark-hint" role="status">{chinese ? '标句中：点按句段或连点起止字即可加入个人复习' : '标词中：点按生词自动入个人复习，不影响作答'}</p>}
    <div data-mark-text>{children}</div>
    {toast && <div className="mark-toast" role="status">{toast.text}{toast.undo && <button type="button" onClick={event => { event.stopPropagation(); void undo(toast.undo!); }}>撤销</button>}</div>}
  </div>;
}
