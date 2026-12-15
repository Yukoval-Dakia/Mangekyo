import { useState } from 'react';
import { api } from './api';
import { openDeskLens } from './shell/desk-lens-events';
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

export function SaveCuriosity({ text, subject = '选段' }: { text: string; subject?: '选段' | '我的提问' }) {
  const [state, setState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const content = text.trim();
  if (!content) return null;
  async function save() {
    setState('saving');
    const end = content.slice(0, 240).isWellFormed() ? 240 : 239;
    const question = content.slice(0, end);
    const rest = content.slice(end).trim();
    const notes = rest.length > 1200 ? rest.slice(0, 1199).replace(/[\uD800-\uDBFF]$/, '') + '…' : rest;
    try {
      await api(questions, {
        method: 'POST', body: { action: 'add', question, ...(notes && { notes }), purpose: 'curiosity' },
      });
      setState('saved');
    } catch { setState('error'); }
  }
  return (
    <Button type="button" variant="text" size="sm" disabled={state === 'saved' || state === 'saving'} onClick={() => void save()}>
      {state === 'saved' ? `${subject}已放进好奇心抽屉` : state === 'error' ? '没能收好，再试一次' : `把${subject}放进好奇心抽屉`}
    </Button>
  );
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
