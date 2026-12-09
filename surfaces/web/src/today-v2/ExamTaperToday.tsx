import { useEffect, useState } from 'react';
import { api } from '../api';
import { ExamTaperCard, type ExamTaperCardData } from './ExamTaperCard';
import { WorryDumpPad } from './WorryDumpPad';
import { openLink, todayParams, type ActivityRef, type TodaySurfaceProps } from './today-types';

type TaperResponse = {
  readonly taper: (Omit<ExamTaperCardData, 'reviews'> & {
    readonly reviews: readonly { readonly title: string; readonly open: ActivityRef }[];
  }) | null;
  readonly anxious: boolean;
};
const regular = { taper: null, anxious: false };

/**
 * 考前 72 小时渐隐模式：作为 TodaySurface 顶部的内联区段渲染，
 * 绝不吞并常规「今天」面板——口袋小抄、通勤音频、作业清场与风暴保护始终可达。
 */
export function ExamTaperSection({ mode = 'any', duration, onNavigate, onFocusToday, steadyStateNote }: TodaySurfaceProps & {
  readonly onFocusToday?: (() => void) | undefined;
  readonly steadyStateNote?: { readonly lines: readonly [string, string, string] } | null | undefined;
}) {
  const [clock, setClock] = useState(() => new Date());
  const [result, setResult] = useState<TaperResponse>();
  const localDay = clock.toDateString();
  const localHour = clock.getHours();
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

  useEffect(() => {
    const refresh = () => setClock(new Date());
    const timer = window.setInterval(refresh, 60_000);
    document.addEventListener('visibilitychange', refresh);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', refresh); };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const params = todayParams(mode, duration);
    params.set('timeZone', timeZone);
    const load = () => {
      void api<TaperResponse>('/today/exam-taper?' + params, { signal: controller.signal, cache: 'no-store' })
        .then(value => { if (!controller.signal.aborted) setResult(value); },
          () => { if (!controller.signal.aborted) setResult(previous => previous ?? regular); });
    };
    load();
    window.addEventListener('online', load);
    return () => { controller.abort(); window.removeEventListener('online', load); };
  }, [duration, localDay, mode, timeZone]);

  if (!result) return null;
  const taper = result.taper;
  const evening = localHour >= 22 || localHour < 6;
  // Worry-dump only earns first-screen space when an exam is near (≤ 3d taper window) and it is
  // evening, or when the learner explicitly declared exam anxiety today — never from the clock alone.
  const canWrite = taper?.stage !== 'exam_day' && (taper !== null || result.anxious) && (evening || result.anxious);
  if (!taper && !canWrite) return null;
  const reviews = taper?.reviews.map(review => ({ title: review.title, href: openLink(review.open, mode, duration) })) ?? [];

  return (
    <>
      {taper && <ExamTaperCard key={`${taper.date}:${taper.stage}`} data={{ ...taper, reviews, ...(steadyStateNote ? { steadyStateNote } : {}) }} onNavigate={onNavigate} />}
      {canWrite && <WorryDumpPad {...(onFocusToday ? { onFocus: onFocusToday } : {})} />}
    </>
  );
}
