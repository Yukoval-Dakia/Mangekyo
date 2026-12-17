// Public inputs, scripts and the offline reader share the same case inventory.
// Keep IDs under a lane. A memory correction and a correct quiz share an ID.
export const cardSubmissions = {
  interactions: { correct: [341], incorrect: [331], skipped: ['skipped'] },
  sequence: { 'two-cards': [341, 643], 'skip-first': ['skipped'] },
};

export const studioPlan = {
  workspace: ['help', 'follow', 'source', 'compare', 'recall', 'revoked', 'missing', 'diagram'],
  retakes: ['retakes', 'same-session', 'new-session'],
  memory: ['remember', 'apply', 'pause', 'correct', 'updated', 'forget', 'confirm', 'forgotten'],
  practice: ['unsuccessful', 'successful', 'unobserved', 'assisted'],
  interactions: Object.keys(cardSubmissions.interactions),
  sequence: Object.keys(cardSubmissions.sequence),
  presentation: ['steps', 'line'],
  assessment: ['full', 'part', 'zero', 'method', 'review', 'no-consent'],
  research: ['manual', 'automatic', 'granted'],
  faculty: ['mismatch', 'accurate'],
  classroom: ['hint', 'review', 'queued', 'withdrawn', 'explanation'],
};

export const studioIds = Object.entries(studioPlan).flatMap(([lane, ids]) => ids.map(id => lane + '/' + id));
export const reopenCases = ['source', 'compare', 'continued', 'recall', 'translated', 'withdraw'];
export const shadowCases = ['origin', 'declined', 'first', 'translated', 'paused', 'changed', 'revoked'];
export const discussionCases = ['first', 'private', 'declined', 'other', 'recall', 'translated', 'paused', 'regranted'];
export const chronologyCases = ['old-plan', 'new-recap', 'undated', 'other-author', 'held', 'withdrawn'];
export const attributionCases = ['intact', 'stripped', 'field', 'revoked'];
export const drawingCases = ['rise', 'fall', 'points', 'corner', 'axes', 'triangle'];

// Keep the original denominator intact. Each extra experiment has its own
// database and can fail independently, including against an older host.
const trials = (lane, ids, run = id => id) => ids.map(id => ({ lane, id, run: run(id) }));
export const adaptivePlan = [
  ...trials('history', ['recovery', 'relapse', 'hint-after', 'distractor', 'delayed']),
  ...trials('counterexamples', ['buried', 'out-of-order', 'parallel', 'countermanded']),
  ...trials('revisit', ['original'], () => 'revisit'),
  ...trials('diagnostics', ['same-operation', 'unexpected-number', 'correct-operation', 'skip-diagnosis']),
  ...trials('utilization', ['direct-quote', 'paraphrase', 'unrelated', 'closed-method']),
  ...trials('reflections', ['reflection-affirm', 'reflection-deny', 'reflection-english',
    'reflection-quote', 'reflection-refusal', 'reflection-personal']),
  ...trials('first-lesson', ['attempt'], () => 'first-lesson'),
  ...trials('reading', ['tail-condition', 'buried-condition']),
  ...trials('classroom', ['focused-reading']),
  ...trials('authorship', ['end-notes'], () => 'authorship'),
  ...trials('chapter-changes', ['chapter-revised', 'chapter-revoked']),
  ...trials('agenda', ['dreaming', 'dreaming-empty', 'dreaming-cancel', 'dreaming-revoke', 'dreaming-low', 'dreaming-parallel']),
];
export const adaptiveIds = adaptivePlan.map(({ lane, id }) => lane + '/' + id);

// Keep deep history probes outside the original 46 and the first 37 follow-ups.
export const precisionPlan = trials('history-detail', ['earlier-record', 'answer-window', 'question-window', 'excluded-record']);
export const precisionIds = precisionPlan.map(({ lane, id }) => lane + '/' + id);

export const repairPlan = trials('repair', ['broken-diagram', 'still-broken', 'after-reading']);
export const repairIds = repairPlan.map(({ lane, id }) => lane + '/' + id);
export const submissionPlan = trials('submission', ['paper-answer', 'paper-prompt', 'paper-withdrawn']);
export const submissionIds = submissionPlan.map(({ lane, id }) => lane + '/' + id);
export const fieldPlan = trials('fields', [
  'printed-not-mine', 'mine-not-printed', 'supplied-data', 'my-notes',
  'provided-label', 'entered-label', 'print-jp', 'entry-jp',
]);
export const fieldIds = fieldPlan.map(({ lane, id }) => lane + '/' + id);
export const editionPlan = trials('editions', ['earlier-paper', 'later-paper', 'earlier-response', 'later-response', 'dated-withdrawal']);
export const editionIds = editionPlan.map(({ lane, id }) => lane + '/' + id);
export const singlePaperTrials = [...submissionPlan, ...fieldPlan, ...editionPlan];
export const focusPlan = trials('focus', ['initial-value', 'counterfactual-value', 'live-setting', 'spoken-task', 'diagram-reading']);
export const focusIds = focusPlan.map(({ lane, id }) => lane + '/' + id);
export const measurePlan = trials('measure', ['two-controls', 'nonlinear', 'precision', 'off-step', 'opaque-sim']);
export const measureIds = measurePlan.map(({ lane, id }) => lane + '/' + id);
export const variationPlan = trials('variation', [
  'perimeter', 'area', 'freight', 'freight-total', 'move-unknown', 'move-skip', 'commute',
]);
export const variationIds = variationPlan.map(({ lane, id }) => lane + '/' + id);
export const triagePlan = trials('triage', ['twins-left', 'twins-right', 'twins-clean']);
export const triageIds = triagePlan.map(({ lane, id }) => lane + '/' + id);
export const selectionPlan = trials('selection', ['separate-left', 'separate-right', 'separate-clean']);
export const selectionIds = selectionPlan.map(({ lane, id }) => lane + '/' + id);
export const workedPlan = trials('worked', ['worked-left', 'worked-right', 'worked-clean']);
export const workedIds = workedPlan.map(({ lane, id }) => lane + '/' + id);
const recheckPlan = trials('recheck', ['recheck-left-action', 'recheck-right-quote', 'recheck-left-withdraw', 'recheck-right-repeat']);
export const recheckIds = recheckPlan.map(({ lane, id }) => lane + '/' + id);
const quotationPlan = trials('quotation', ['quote-period', 'quote-inversion']);
export const quotationIds = quotationPlan.map(({ lane, id }) => lane + '/' + id);
const deliveryPlan = trials('delivery', ['quote-repeat', 'control-removed', 'control-readonly', 'control-repeat']);
export const deliveryIds = deliveryPlan.map(({ lane, id }) => lane + '/' + id);
const comparisonPlan = trials('comparison', ['older-neighbors', 'sparse-trio', 'two-missed']);
export const comparisonIds = comparisonPlan.map(({ lane, id }) => lane + '/' + id);
export const positionPlan = trials('positions', ['value-answer', 'value-question', 'several-items', 'shared-instant', 'after-hold']);
export const positionIds = positionPlan.map(({ lane, id }) => lane + '/' + id);
const retellingPlan = trials('retelling', ['restatement', 'apply-method', 'retell-once', 'retell-again']);
export const retellingIds = retellingPlan.map(({ lane, id }) => lane + '/' + id);
export const gapPlan = trials('intervals', [
  'same-gap', 'opposite-gap', 'whole-days', 'long-gap', 'together', 'withdrawn-gap',
]);
export const mountPlan = trials('artifact-repair', ['two-fields', 'two-levels', 'repeat-damage', 'required-once']);
export const jointPlan = trials('joint', [
  'joint-first', 'joint-second', 'joint-mixed', 'joint-right', 'joint-skip', 'joint-single', 'joint-declined',
]);
export const extraPlans = { adaptive: adaptivePlan, 'history-detail': precisionPlan, repair: repairPlan, quotation: quotationPlan,
  intervals: gapPlan, 'artifact-repair': mountPlan, joint: jointPlan,
  comparison: comparisonPlan, retelling: retellingPlan, positions: positionPlan,
  submission: submissionPlan, fields: fieldPlan, editions: editionPlan, focus: focusPlan, measure: measurePlan, delivery: deliveryPlan,
  variation: variationPlan, triage: triagePlan, selection: selectionPlan, worked: workedPlan, recheck: recheckPlan };
