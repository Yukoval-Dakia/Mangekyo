import type { FactSnapshot } from '@mangekyo/kernel';
import {
  assetType, freezeQuestionAssessment, questionAsset, questionContractHints, questionPrompt,
} from '@mangekyo/module-content/views/asset-contract';
import { tryOr } from './validation.ts';
import { frozenAnswerSets, matchesFrozenValue } from '../slots/workbook/question-scoring.ts';
import type { WorkbookQuestion } from './workbook-values.ts';
import { workspaceEntry, workspaceEntryType } from './workspace-entry-values.ts';

// 仅核对固定题版可还原的判分依据。正式题库合同由 freezeWorkbookBank 单独冻结。
export function matchesSourceQuestion(source: FactSnapshot, q: Exclude<WorkbookQuestion, { kind: 'bank' }>) {
  if (source.type === workspaceEntryType) {
    const entry = tryOr(() => workspaceEntry(source.value));
    if (!entry || entry.kind !== 'question' || entry.body !== q.prompt) return false;
    const answer = entry.answer?.trim();
    if (q.kind === 'rubric') return !!entry.rubric && entry.rubric.trim() === q.rubric;
    if (!answer) return false;
    if (q.kind === 'numeric') return q.tolerance === 0 && !q.unit && String(q.answer) === answer;
    return q.answers.length === 1 && q.answers[0] === answer;
  }
  if (source.type !== assetType) return false;
  const asset = tryOr(() => questionAsset(source.value));
  if (!asset || questionPrompt(asset).trim() !== q.prompt.trim()) return false;
  // 拍卷的判规由原件发卷路径独立生成，参考答案只供本人保存，不向证据读取方开放。
  if (asset.intakeConfirmed && q.intakeBasis?.some(w =>
    w.id === source.ref.id && w.rev === source.ref.rev && w.type === source.type,
  ) && asset.basis?.every(b => q.intakeBasis?.some(w => w.id === b.id && w.type === b.type))) {
    return q.kind === 'rubric' || (q.kind === 'exact' && !q.selfCheck && q.answers.length === 1);
  }
  if (asset.assessment_contract?.length) {
    return tryOr(() => {
      const release = freezeQuestionAssessment(asset, source.ref);
      const item = release.items[0]!, criterion = item.criteria[0]!;
      if (item.criteria.length !== 1 || criterion.inputs.length !== 1) return false;
      const values = frozenAnswerSets(item, criterion, release.releaseRef).map(plan => plan[0]!);
      if (q.kind === 'numeric') return q.tolerance === 0 && values.length === 1 &&
        matchesFrozenValue(values[0]!, { kind: 'numeric', value: q.answer, unit: q.unit });
      return q.kind === 'exact' && q.answers.length === values.length &&
        values.every(v => v.kind === 'text' && q.answers.includes(v.value));
    }) === true;
  }
  const { answer, rubric, equivalentAnswers } = questionContractHints(asset);
  if (rubric) {
    if (q.kind !== 'rubric') return false;
    if (!answer) return q.rubric === rubric;
    const reference = '参考答案：' + answer + '\n';
    return q.rubric === reference + rubric || q.rubric === (reference + '评分要点：' + rubric).slice(0, 8000);
  }
  if (q.kind !== 'exact' || !answer) return false;
  const expected = new Set(equivalentAnswers.length ? equivalentAnswers : [answer]);
  return expected.size === q.answers.length && [...expected].every(value => q.answers.includes(value));
}
