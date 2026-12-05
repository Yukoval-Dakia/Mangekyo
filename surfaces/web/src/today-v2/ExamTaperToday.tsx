import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { LoadingIndicator } from '../ui';
import { ExamTaperCard, type ExamTaperCardData } from './ExamTaperCard';
import { TodaySurface as RegularToday } from './TodaySurface';
import { WorryDumpPad } from './WorryDumpPad';
import { openLink, todayParams, type ActivityRef, type TodaySurfaceProps } from './today-types';

type TaperResponse = {
  readonly taper: (Omit<ExamTaperCardData, 'reviews'> & {
    readonly reviews: readonly { readonly title: string; readonly open: ActivityRef }[];
  }) | null;
  readonly anxious: boolean;
};
const regular = { taper: null, anxious: false };

export function ExamTaperToday(props: TodaySurfaceProps) {
  const { mode = 'any', duration, onNavigate } = props;
  const [clock, setClock] = useState(() => new Date());
  const [result, setResult] = useState<TaperResponse>();
  const focus = useRef<HTMLDivElement>(null);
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

  if (!result) return <section className="tv2" aria-label="今天" aria-busy="true">
    <LoadingIndicator label="正在整理今天的安排…" />
  </section>;
  const taper = result.taper;
  const canWrite = taper?.stage !== 'exam_day' && (taper !== null || result.anxious || localHour >= 22 || localHour < 6);
  const reviews = taper?.reviews.map(review => ({ title: review.title, href: openLink(review.open, mode, duration) })) ?? [];
  const pad = canWrite && <WorryDumpPad onFocus={() => focus.current?.focus()} />;

  return taper ? (
    <section className="tv2" aria-label="今天">
      <div className="tv2-bar" tabIndex={-1} ref={focus}><h1>今天</h1></div>
      <ExamTaperCard key={`${taper.date}:${taper.stage}`} data={{ ...taper, reviews }} onNavigate={onNavigate} />
      {pad}
    </section>
  ) : (
    <>
      <div tabIndex={-1} ref={focus}><RegularToday {...props} /></div>
      {pad && <div className="tv2 exam-taper-night-pad">{pad}</div>}
    </>
  );
}
