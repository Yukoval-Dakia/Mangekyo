import { createContext, useContext, useEffect, useRef, useState, type ComponentProps } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api';
import MathText from '../math-text';
import type { PaperHintTarget } from '../shell/companion-paper-hints';
import { openDeskLens } from '../shell/desk-lens-events';
import { sanitizeThoughtPin } from '../textbook/thought-pin';
import { DESKTOP_QUERY } from '../ui/DialogHost';
import { recordHintExposure } from '../workbook-v2/api';
import '../ui/selection-menu.css';
import './pressure-editor.css';

type PaperDraft = PaperHintTarget & {
  scratch: string;
  onScratchChange: ((value: string) => void) | undefined;
};
export const PaperPressure = createContext<PaperDraft | null>(null);

type EditorProps = Omit<ComponentProps<'textarea'>, 'onChange' | 'value'> & {
  value: string;
  onValue: (text: string) => void;
  projectKind?: string | undefined;
  scratch?: boolean;
  scope?: string;
};
type Selection = { start: number; end: number; text: string };
type Note = { selection: Selection; original: string; question: string; pin?: { start: number; marker: string } };

function selectionOf(field: HTMLTextAreaElement): Selection | null {
  const raw = field.value.slice(field.selectionStart, field.selectionEnd);
  const text = raw.trim();
  const length = Array.from(text).length;
  if (length < 10 || length > 240) return null;
  const start = field.selectionStart + raw.indexOf(text);
  return { start, end: start + text.length, text };
}

// 两端都未改动时跟随原地改写，重复句也不会误钉到别处。
function revisedText(value: string, { original, selection }: Note) {
  const before = original.slice(0, selection.start);
  const after = original.slice(selection.end);
  if (!value.startsWith(before) || !value.endsWith(after)) return '';
  return value.slice(before.length, value.length - after.length);
}

async function askPaper(paper: PaperHintTarget, pressureTest: { selectedSpan: string; draftBody: string; projectKind: string }) {
  const result = await recordHintExposure(paper.paperId, {
    paperRev: paper.paperRev, itemId: paper.itemId, level: 'hint_l1', companionPrompt: true, pressureTest,
  });
  if (!result.recorded || result.paperRev !== paper.paperRev || result.itemId !== paper.itemId || result.level !== 'hint_l1') {
    throw new Error('这份作答已更新。');
  }
  return result;
}

export function PressureEditor({ value, onValue, scratch, scope, projectKind = 'essay', ...props }: EditorProps) {
  const paper = useContext(PaperPressure);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [note, setNote] = useState<Note | null>(null);
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<'waiting' | 'error' | null>(null);
  const generation = useRef(0);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setNote(null);
    setSelection(null);
    setStatus(null);
    const field = root.current!.querySelector('textarea')!;
    const sync = () => {
      if (field === document.activeElement) setSelection(selectionOf(field));
    };
    field.addEventListener('select', sync);
    field.addEventListener('selectionchange', sync);
    return () => {
      generation.current++;
      field.removeEventListener('select', sync);
      field.removeEventListener('selectionchange', sync);
    };
  }, [scope]);

  async function ask(selected: Selection) {
    const request = ++generation.current;
    setStatus('waiting');
    setSelection(null);
    setNote(null);
    const pressureTest = {
      selectedSpan: selected.text, projectKind,
      draftBody: value.slice(Math.max(0, selected.start - 400), selected.end + 400),
    };
    try {
      const result = paper
        ? await askPaper(paper, pressureTest)
        : await api<{ counterexampleQuestion: string }>('/studio-critique/pressure-test', { method: 'POST', body: pressureTest });
      if (generation.current !== request) return;
      if (!result.counterexampleQuestion) {
        setStatus('error');
        return;
      }
      setNote({ selection: selected, original: value, question: result.counterexampleQuestion });
      setStatus(null);
      if (!window.matchMedia?.(DESKTOP_QUERY).matches) openDeskLens('companion', { margin: setTarget });
    } catch {
      if (generation.current === request) setStatus('error');
    }
  }

  const separate = paper && !scratch;
  const draft = separate ? paper.scratch : value;
  const save = separate ? paper.onScratchChange : onValue;
  const pinText = note && sanitizeThoughtPin(revisedText(value, note));
  const marker = pinText ? `[pin:${pinText}] ` : '';
  const start = separate ? draft.length : note?.selection.start ?? 0;
  const addition = separate ? (draft ? '\n' : '') + marker.trimEnd() : marker;
  const maxLength = paper ? 4000 : props.maxLength;
  const fits = !maxLength || draft.length + addition.length <= maxLength;
  const pin = note?.pin;
  const canUndo = pin && draft.startsWith(pin.marker, pin.start);
  function togglePin() {
    if (!note || !save) return;
    if (pin && canUndo) {
      save(draft.slice(0, pin.start) + draft.slice(pin.start + pin.marker.length));
      setNote({ selection: note.selection, original: note.original, question: note.question });
    } else if (!pin && marker && fits) {
      save(draft.slice(0, start) + addition + draft.slice(start));
      setNote({ ...note, pin: { start, marker: addition } });
    }
  }

  const card = note && (
    <aside className="pressure-note" aria-label="这一句的追问" aria-live="polite">
      <blockquote>{note.selection.text}</blockquote>
      <MathText text={note.question} mathOnly />
      <div className="pressure-actions">
        {save && (pin ? canUndo : marker) && (
          <button type="button" className="mark-menu-action is-primary" onClick={togglePin}
            disabled={props.disabled || (!pin && !fits)}>
            {pin ? '撤销图钉' : separate ? '钉到演草纸' : '钉住这句'}
          </button>
        )}
        {!target && <button type="button" className="mark-menu-action" onClick={() => setNote(null)}>收起追问</button>}
      </div>
    </aside>
  );

  return (
    <div className="pressure-editor" ref={root} onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) setSelection(null);
    }} onKeyDown={event => {
      if (event.key === 'Escape') setSelection(null);
    }}>
      <textarea {...props} value={value} onSelect={event => setSelection(selectionOf(event.currentTarget))}
        onChange={event => {
          setSelection(null);
          onValue(event.currentTarget.value);
        }} />
      {selection && !props.disabled && !props.readOnly && status !== 'waiting' && (
        <div className="mark-selection-menu" role="toolbar" aria-label="划选追问" onMouseDown={event => event.preventDefault()}>
          <button type="button" className="mark-menu-action is-primary" onClick={() => void ask(selection)}>压测这一句</button>
        </div>
      )}
      {status && <span role="status">{status === 'waiting' ? '正在想一个反例…' : '没能送来追问，请重新划选再试。'}</span>}
      {target ? createPortal(card, target) : card}
    </div>
  );
}
