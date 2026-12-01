import type { Occurrence } from './api';

const verdict: Record<NonNullable<Occurrence['answer']>['state'], string> = {
  correct: '答对了', incorrect: '有偏差', partial: '部分正确', pending: '待评阅', unknown: '结果未知', unsubmitted: '当时未交卷',
};
const tone: Record<NonNullable<Occurrence['answer']>['state'], 'ok' | 'warn' | 'info'> = { correct: 'ok', incorrect: 'warn', partial: 'warn', pending: 'info', unknown: 'info', unsubmitted: 'info' };

/** 出处行的状态胶囊；作答原样显示，不猜分、不补全。 */
export function answerLabel(answer: Occurrence['answer']) {
  if (!answer) return undefined;
  const state = verdict[answer.state];
  if (answer.state === 'unsubmitted' || answer.state === 'pending' || answer.state === 'unknown') return { text: state, tone: tone[answer.state] };
  const shown = answer.text && answer.text.length > 18 ? answer.text.slice(0, 18) + '…' : answer.text;
  return { text: `当时作答：${shown ?? state} · ${state}`, tone: tone[answer.state], full: answer.text };
}

export function sourceLabel(occurrence: Occurrence) {
  return occurrence.mark.kind === 'question' ? `${occurrence.title} · ${occurrence.questionTitle ?? ''}` : `阅读原件《${occurrence.title}》`;
}
