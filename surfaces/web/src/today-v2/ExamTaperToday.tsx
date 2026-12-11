import { ExamTaperCard } from './ExamTaperCard';
import { WorryDumpPad } from './WorryDumpPad';
import { openLink, type TodayPlanV2, type TodaySurfaceProps } from './today-types';

export function ExamTaperSection({
  plan, evening, mode = 'any', duration, onNavigate, onFocusToday,
}: Pick<TodaySurfaceProps, 'mode' | 'duration' | 'onNavigate'> & {
  readonly plan: Pick<TodayPlanV2, 'examTaper' | 'anxious' | 'steadyStateNote'>;
  readonly evening: boolean;
  readonly onFocusToday?: (() => void) | undefined;
}) {
  const { examTaper: taper, anxious, steadyStateNote } = plan;
  const canWrite = taper?.stage !== 'exam_day' && (anxious || (taper && evening));
  const reviews = taper?.reviews?.map(review => ({ title: review.title, href: openLink(review.open, mode, duration) })) ?? [];

  return (
    <>
      {taper && <ExamTaperCard key={`${taper.date}:${taper.stage}`} data={{ ...taper, reviews, ...(steadyStateNote ? { steadyStateNote } : {}) }} onNavigate={onNavigate} />}
      {canWrite && <WorryDumpPad {...(onFocusToday ? { onFocus: onFocusToday } : {})} />}
    </>
  );
}
