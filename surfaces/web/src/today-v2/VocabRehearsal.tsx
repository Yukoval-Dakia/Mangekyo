import { useEffect, useState } from 'react';
import { api } from '../api';
import { latestKey } from '../deletion-watermark';
import { todayParams, type Duration } from '../today-pack';

type Rehearsal = { word: string; wordIndex: number; sentence: string; title: string; materialId: string; day: string; completed: boolean };

export function VocabRehearsal({ id, rev, mode, duration }: { id: string; rev: number; mode: string; duration: Duration | undefined }) {
  const [view, setView] = useState<Rehearsal>();
  const [message, setMessage] = useState('正在读取原句…');
  const [busy, setBusy] = useState(false);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  useEffect(() => {
    let request: AbortController | undefined;
    const refresh = () => {
      request?.abort();
      const { signal } = request = new AbortController();
      setView(undefined);
      const query = new URLSearchParams({ kind: 'vocab', id, rev: String(rev), timeZone });
      void api<Rehearsal>('/today/open?' + query, { signal }).then(value => { if (!signal.aborted) setView(value); },
        () => { if (!signal.aborted) setMessage('这条原句当前无法回看。'); });
    };
    const storage = (event: StorageEvent) => { if (event.key === latestKey) refresh(); };
    refresh();
    window.addEventListener('focus', refresh);
    window.addEventListener(latestKey, refresh);
    window.addEventListener('storage', storage);
    return () => {
      request?.abort();
      window.removeEventListener('focus', refresh);
      window.removeEventListener(latestKey, refresh);
      window.removeEventListener('storage', storage);
    };
  }, [id, rev, timeZone]);
  async function complete(day: string) {
    setBusy(true);
    try {
      await api('/today/submit', { method: 'POST', body: { kind: 'vocab', id, rev, day, timeZone } });
      setView(current => current && { ...current, completed: true });
    } catch {
      setView(undefined);
      setMessage('未能确认这次回看。请刷新后重试。');
    } finally { setBusy(false); }
  }
  return <article className="reading-paper vocab-rehearsal">
    <a className="back-link" href={'/today?' + todayParams(mode, duration)}>‹ 返回今天</a>
    {view ? <><h1 lang="en">{view.word}</h1>
      <blockquote lang="en">{view.sentence.slice(0, view.wordIndex)}<mark>{view.sentence.slice(view.wordIndex, view.wordIndex + view.word.length)}</mark>{view.sentence.slice(view.wordIndex + view.word.length)}</blockquote>
      <a href={'/materials/saved/' + encodeURIComponent(view.materialId)}>查看来源《{view.title}》</a>
      <div className="study-actions">{view.completed ? <p role="status">已记下今天的回看。</p>
        : <button className="primary-button" type="button" disabled={busy} onClick={() => void complete(view.day)}>读完这句</button>}</div>
    </> : <p role="status">{message}</p>}
  </article>;
}
