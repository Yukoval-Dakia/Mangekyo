import { useState } from 'react';
import { api } from './api';
import { openDeskLens } from './shell/desk-lens-events';
import { DialogHost } from './ui/DialogHost';
import { Button } from './ui/Button';
import './curiosity.css';

export type Echo = {
  sourceKind: 'open_question' | 'legacy_note';
  purpose: readonly ['curiosity'];
  noteId: string;
  rev?: number;
  topic: string;
  excerpt?: string;
  prompt: string;
};

const questions = '/me/open-questions';

const questionLimit = 240;
const notesLimit = 1200;
type Draft = { question: string; notes: string };

function splitQuestion(content: string): Draft {
  const end = content.slice(0, questionLimit).isWellFormed() ? questionLimit : questionLimit - 1;
  return { question: content.slice(0, end).trimEnd(), notes: content.slice(end).trimStart() };
}

function reviewDraft(content: string): Draft {
  const last = content.lastIndexOf('\n');
  if (last < 0) return splitQuestion(content);
  return { question: content.slice(last + 1).trim(), notes: content.slice(0, last).trimEnd() };
}

const fits = ({ question, notes }: Draft) => question.length > 0 && question.length <= questionLimit &&
  notes.length <= notesLimit && question.isWellFormed() && notes.isWellFormed();

type SaveProps = { text: string; subject?: '选段' | '我的提问'; onReviewChange?: (open: boolean) => void };

export function SaveCuriosity({ text, ...options }: SaveProps) {
  const content = text.trim().replace(/\r\n?/g, '\n');
  return content ? <SaveQuestion key={content} text={content} {...options} /> : null;
}

function SaveQuestion({ text: content, subject = '选段', onReviewChange }: SaveProps) {
  const [state, setState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [draft, setDraft] = useState<Draft>();
  const parts = splitQuestion(content);
  const needsReview = content.length > questionLimit + notesLimit || !fits(parts);
  const saving = state === 'saving';
  const success = needsReview ? '已收藏核对后的内容' : `${subject}已放进好奇心抽屉`;
  const ready = draft && { question: draft.question.trim(), notes: draft.notes.trim() };
  function finish(state: 'idle' | 'saved') {
    setState(state);
    setDraft(undefined);
    if (draft) onReviewChange?.(false);
  }
  async function save({ question, notes }: Draft) {
    setState('saving');
    try {
      await api(questions, {
        method: 'POST', body: { action: 'add', question, ...(notes && { notes }), purpose: 'curiosity' },
      });
      finish('saved');
    } catch { setState('error'); }
  }
  function start() {
    if (!needsReview) return void save(parts);
    onReviewChange?.(true);
    setDraft(reviewDraft(content));
  }
  return <>
    <Button type="button" variant="text" size="sm" disabled={state === 'saved' || saving || !!draft} onClick={start}>
      {state === 'saved' ? success : state === 'error' && !draft ? '没能收好，再试一次' : `把${subject}放进好奇心抽屉`}
    </Button>
    {draft && ready && <div onKeyDown={e => e.stopPropagation()} onMouseDown={e => e.stopPropagation()}>
      <DialogHost open onClose={() => finish('idle')} dismissible={!saving} className="curiosity-review" title="核对要收藏的内容"
        footer={<>
          {!fits(ready) && <p role="status">请填写问题，并将两栏都调整到容量以内。</p>}
          {state === 'error' && <p role="alert">保存失败，修改仍在这里。请重试。</p>}
          <div className="dialog-actions">
            <Button type="button" variant="text" disabled={saving} onClick={() => finish('idle')}>取消</Button>
            <Button type="button" disabled={saving || !fits(ready)} onClick={() => void save(ready)}>
              {saving ? '正在保存…' : '确认保存'}
            </Button>
          </div>
        </>}>
        <p>两栏无法直接放下原文，请选留要收藏的内容。每栏首尾空白会去掉，部分表情占两格。原文不变。</p>
        <label className="field">问题 · {ready.question.length} / {questionLimit}
          <textarea rows={3} value={draft.question} disabled={saving}
            aria-invalid={!ready.question || ready.question.length > questionLimit}
            onChange={e => setDraft({ ...draft, question: e.target.value })} />
        </label>
        <label className="field">补充（选填） · {ready.notes.length} / {notesLimit}
          <textarea rows={7} value={draft.notes} disabled={saving}
            aria-invalid={ready.notes.length > notesLimit}
            onChange={e => setDraft({ ...draft, notes: e.target.value })} />
        </label>
        <div className="dialog-actions">
          <Button type="button" variant="text" disabled={saving} onClick={() => setDraft(reviewDraft(content))}>重置为原文</Button>
          <Button type="button" variant="tonal" disabled={saving || !draft.notes}
            onClick={() => setDraft({ ...draft, notes: '' })}>清空补充</Button>
        </div>
      </DialogHost>
    </div>}
  </>;
}

export function exploreCuriosity({ topic, excerpt }: Pick<Echo, 'topic' | 'excerpt'>, context?: string) {
  const question = [topic, excerpt].filter(Boolean).join('\n');
  openDeskLens('companion', {
    curiosity: true, title: '好奇心抽屉',
    prompt: context ? `【好奇心抽屉 · ${context}】\n${question}` : question,
  });
}

export function CuriosityEcho({ echo, context, onArchive }: {
  echo: Echo; context: string | { projectTitle?: string }; onArchive?: (id: string) => void;
}) {
  const [exploring, setExploring] = useState(false);
  const [includeTitle, setIncludeTitle] = useState(false);
  const projectTitle = typeof context === 'string' ? undefined : context.projectTitle;
  const [state, setState] = useState<'visible' | 'saving' | 'hidden' | 'error'>('visible');
  if (state === 'hidden' || echo.purpose?.length !== 1 || echo.purpose[0] !== 'curiosity') return null;
  const canArchive = exploring && echo.sourceKind === 'open_question' && echo.rev !== undefined;
  async function hide(archive: boolean) {
    setState('saving');
    try {
      if (archive) {
        await api(questions, { method: 'POST', body: { action: 'archive', id: echo.noteId, expectedRev: echo.rev } });
        onArchive?.(echo.noteId);
      } else {
        await api('/curiosity/echo/dismiss', { method: 'POST', body: {} });
      }
      setState('hidden');
    } catch { setState('error'); }
  }
  return (
    <aside className="curiosity-echo" aria-label="旧日回声">
      <span title={echo.topic}>{echo.prompt}
        {projectTitle && <label>
          <input type="checkbox" checked={includeTitle} onChange={e => setIncludeTitle(e.currentTarget.checked)} />
          仅本轮带上作品题名《{projectTitle}》
        </label>}
      </span>
      <div>
        <Button type="button" variant="text" size="sm" disabled={state === 'saving'} onClick={() => {
          exploreCuriosity(echo, typeof context === 'string' ? context : includeTitle ? projectTitle : undefined);
          setIncludeTitle(false);
          setExploring(true);
        }}>{typeof context === 'string' ? '借这节聊两句' : '和同伴聊两句'}</Button>
        <Button type="button" variant="text" size="sm" disabled={state === 'saving'} onClick={() => void hide(false)}>先留着</Button>
      </div>
      {canArchive && (
        <footer>
          <Button type="button" variant="text" size="sm" disabled={state === 'saving'}
            onClick={() => void hide(true)}>这个问题我想通了</Button>
        </footer>
      )}
      {state === 'error' && <small>暂时没能收好，请刷新后再试。</small>}
    </aside>
  );
}
