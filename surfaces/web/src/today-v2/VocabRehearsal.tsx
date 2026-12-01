import { useEffect, useState } from 'react';
import { api } from '../api';
import { latestKey } from '../deletion-watermark';
import { todayParams, type Duration } from '../today-pack';
import { submissionId } from '../api';
import { useVisibleDocument } from '../workbook-presentation';
import { ReciteCard } from '../memorize/ReciteCard';
import type { Occurrence, PersonalCard } from '../memorize/api';

type Rehearsal = { word: string; wordIndex: number; sentence: string; title: string; materialId: string; day: string; completed: boolean };

export function VocabRehearsal({ id, rev, mode, duration }: { id: string; rev: number; mode: string; duration: Duration | undefined }) {
  const [view, setView] = useState<Rehearsal>();
  const [message, setMessage] = useState('正在读取原句…');
  const [busy, setBusy] = useState(false);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const foreground = useVisibleDocument();
  useEffect(() => {
    let request: AbortController | undefined;
    const refresh = () => {
      request?.abort();
      const { signal } = request = new AbortController();
      // 重验前清掉旧敏感状态：撤权/删除后不把旧原句或作答留在屏上。
      setView(undefined);
      setMessage('正在核对来源…');
      const query = new URLSearchParams({ kind: 'vocab', id, rev: String(rev), timeZone });
      void api<Rehearsal>('/today/open?' + query, { signal }).then(value => { if (!signal.aborted) setView(value); },
        () => { if (!signal.aborted) setMessage('这条原句当前无法回看。'); });
    };
    const storage = (event: StorageEvent) => { if (event.key === latestKey) refresh(); };
    refresh();
    window.addEventListener('focus', refresh);
    window.addEventListener(latestKey, refresh);
    window.addEventListener('storage', storage);
    const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) refresh(); };
    window.addEventListener('pageshow', onPageShow);
    return () => {
      request?.abort();
      window.removeEventListener('focus', refresh);
      window.removeEventListener(latestKey, refresh);
      window.removeEventListener('storage', storage);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [id, rev, timeZone, foreground]);
  async function complete(day: string) {
    setBusy(true);
    try {
      await api('/today/submit', { method: 'POST', body: { kind: 'vocab', id, rev, day, timeZone, requestId: submissionId() } });
      setView(current => current && { ...current, completed: true });
    } catch {
      setView(undefined);
      setMessage('未能确认这次回看。请刷新后重试。');
    } finally { setBusy(false); }
  }
  const card: PersonalCard | undefined = view ? {
    kind: 'personal', key: view.word, language: 'en', head: view.word, title: view.title,
    occurrences: [{ id, rev, sentence: view.sentence, wordIndex: view.wordIndex, title: view.title, text: view.sentence,
      mark: { kind: 'material', language: 'en', key: view.word, head: view.word, region: 'passage', start: view.wordIndex, end: view.wordIndex + view.word.length, materialId: view.materialId },
      ...(view.completed ? { answer: { state: 'unknown' as const, text: null } } : {}) }],
  } : undefined;
  if (card) return <ReciteCard cards={[card]} label="原句回看" backHref={'/today?' + todayParams(mode, duration)} onExit={() => { location.href = '/today?' + todayParams(mode, duration); }} onProgress={() => {}} onComplete={() => complete(view!.day)} />;
  return <article className="reading-paper vocab-rehearsal"><a className="back-link" href={'/today?' + todayParams(mode, duration)}>‹ 返回今天</a><p role="status">{message}</p></article>;
}
