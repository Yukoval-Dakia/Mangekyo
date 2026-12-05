import { paperLossKinds, type PaperLossKind, type PaperProcessPage } from '@mangekyo/module-capture/facts/intake-document';
import { executionChecks, type PaperProcessAssessment } from './paper-process-assessment.ts';

const labels = {
  quick_recovery: '零新知识白捡分',
  partial_credit: '残局抢分带',
  concept: '值得上课打通的概念卡点',
  strategic_release: '计划内战略放行',
} satisfies Record<PaperLossKind, string>;

const actions = {
  quick_recovery: '交卷前回看标记的题干和符号',
  partial_credit: '卡住时先写已知条件和可得的中间式',
  concept: '遇到同类题先写适用条件再开始推导',
  strategic_release: '达到预留时间就转向可完成的题目',
  time: '预留卷尾检查时间，先扫一遍后面的题',
} as const;

export type ExamTailReason = 'no_time' | 'calculation';
type Action = { readonly id: keyof typeof actions; readonly text: string };

export function examPostmortem(input: {
  readonly pages: readonly PaperProcessPage[];
  readonly assessments: readonly PaperProcessAssessment[];
  readonly complete: boolean;
  readonly expected?: readonly number[];
  readonly tailReason?: ExamTailReason;
  readonly previous?: readonly Action[];
}) {
  // Read all occurrences: any completed or unknown continuation makes the item ineligible as a tail blank.
  const byItem = new Map<number, NonNullable<PaperProcessPage['items']>[number][]>();
  for (const page of input.pages) for (const item of page.items ?? []) {
    const previous = byItem.get(item.index) ?? [];
    previous.push(item);
    byItem.set(item.index, previous);
  }
  const tail: number[] = [];
  for (const index of (input.expected ?? [...byItem.keys()]).toSorted((a, b) => b - a)) {
    const items = byItem.get(index);
    if (!items?.length || !items.every(item => item.result === 'blank')) break;
    tail.unshift(index);
  }
  const tailItems = input.complete && tail.length >= 2 ? tail : [];
  const uncertain = new Set(input.assessments.flatMap(assessment =>
    assessment.steps.filter(step => step.track === 'unverified_hypothesis').map(step => step.question)));
  const observed = [...byItem.values()].flatMap(items => {
    const deductions = items.flatMap(item => item.result === 'incorrect' && item.observedLoss ? [{ ...item.observedLoss, question: item.index }] : []);
    const [first] = deductions;
    return first && !uncertain.has(first.question) && deductions.every(row => row.kind === first.kind && row.points === first.points)
      ? [first] : [];
  }).sort((a, b) => a.question - b.question);
  const layers = paperLossKinds.map(kind => {
    const entries = observed.filter(row => row.kind === kind);
    return { kind, label: labels[kind], entries, points: entries.reduce((sum, row) => sum + row.points, 0) };
  });
  const complete = input.complete;
  const observedActions = complete ? examActions(layers, tailItems.length ? input.tailReason : undefined) : [];
  return { complete, layers, tailItems, tailReason: tailItems.length ? input.tailReason ?? null : null,
    contracts: observedActions.slice(0, 2), reconciled: complete ? (input.previous ?? []).map(action => ({
      ...action, state: observedActions.some(current => current.id === action.id) ? 'recurs' as const : 'no_matching_record' as const,
    })) : [] };
}

function examActions(layers: readonly { readonly kind: PaperLossKind; readonly points: number }[], tailReason?: ExamTailReason) {
  const ranked = [...layers].filter(layer => layer.points > 0).sort((a, b) => b.points - a.points);
  const contracts: Action[] = ranked.map(({ kind }) => ({ id: kind, text: actions[kind] }));
  if (tailReason === 'no_time') contracts.unshift({ id: 'time', text: actions.time });
  else if (tailReason === 'calculation' && !contracts.some(action => action.id === 'quick_recovery'))
    contracts.unshift({ id: 'quick_recovery', text: executionChecks.copied_symbol });
  return contracts;
}
