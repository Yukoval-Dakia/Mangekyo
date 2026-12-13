import type { AssessmentCriterion, AssessmentResult, FormalAssessmentValue } from './assessment-values.ts';
import type { DerivationStepInput } from './derivation-ecf.ts';
import { isValidScore } from './validation.ts';
import type { WorkbookCheck } from './workbook-grading-rules.ts';
import type { WorkbookRubricAssessmentView } from './workbook-values.ts';

export type StepAssessment = AssessmentResult & Partial<Pick<FormalAssessmentValue, 'receipts'>>;

function numberedStep(text: string) {
  const match = /第\s*(\d+)\s*步|\(\s*(\d+)\s*\)|^step[-_:]?(\d+)$/iu.exec(text.normalize('NFKC'));
  return match ? Number(match[1] ?? match[2] ?? match[3]) - 1 : undefined;
}

function quotedStep(steps: readonly DerivationStepInput[], quote: string | undefined) {
  const excerpt = quote?.trim();
  if (!excerpt) return;
  const index = steps.findIndex(s => s.step.includes(excerpt));
  return index >= 0 && index === steps.findLastIndex(s => s.step.includes(excerpt)) ? index : undefined;
}

// 旧版批改把「分项名称（判定 得分/满分）· 参考条件」逐行存入评语。参考条件不能当作步骤依据。
const MARK = /(?:[( :]|(?<=步|\)))\s*(未满足|部分满足|满足|(?:unmet|partial|met)\b)(?=[\s)]|$)/iu;
const POINTS = /(?:[( :]|(?<=步|\)))\s*(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\s*\)?$/u;

function legacyChecks(text: string): WorkbookCheck[] {
  const checks: WorkbookCheck[] = [];
  for (const line of text.normalize('NFKC').split(/\r?\n/u)) {
    const heading = line.split('·', 1)[0]!;
    for (const part of heading.split(/[,;。]/u)) {
      const label = part.trim().replace(/\s+/gu, ' ');
      const match = MARK.exec(label);
      const points = POINTS.exec(label);
      const start = match?.index ?? points?.index;
      if (start === undefined) continue;
      const criterion = label.slice(0, start).trim();
      if (!criterion) continue;
      const score = { earned: Number(points?.[1]), maximum: Number(points?.[2]) };
      if (!match && !isValidScore(score)) continue;
      const met = match ? /^(?:满足|met)$/iu.test(match[1]!) : score.earned === score.maximum;
      checks.push({ criterion, evidence: criterion, status: met ? 'met' : 'unmet' });
    }
  }
  return checks;
}

export function reviewedSteps(
  steps: readonly DerivationStepInput[], itemId: string, grade: WorkbookRubricAssessmentView | undefined,
  formal: StepAssessment | undefined, criteria: readonly AssessmentCriterion[] = [],
) {
  const reviewed = new Map<number, boolean>();
  let hasChecks = false;
  let numbered = false;
  let structured = false;
  function record(index: number | undefined, met: boolean) {
    hasChecks = true;
    if (index === undefined || index < 0 || index >= steps.length) return;
    // 同一步有多项要求时，单项通过不能抵消另一项的失分。
    reviewed.set(index, met && reviewed.get(index) !== false);
  }
  function apply(checks: readonly WorkbookCheck[]) {
    for (const check of checks) {
      structured ||= check.reference !== undefined;
      if (check.status === 'pending') continue;
      const index = (check.stepRef ? numberedStep(check.stepRef) : undefined) ?? check.stepIndex ?? numberedStep(check.criterion);
      numbered ||= index !== undefined;
      const met = check.possible === undefined ? check.status === 'met' : check.earned === check.possible;
      record(index ?? quotedStep(steps, check.quote ?? check.evidence), met);
    }
  }
  if (grade) {
    for (const check of grade.critique?.verifiableChecks ?? []) {
      if (check.state === 'unknown') continue;
      const index = numberedStep(check.label) ?? numberedStep(check.checkId);
      numbered ||= index !== undefined;
      record(index ?? quotedStep(steps, check.anchor?.quote), check.state === 'met');
    }
    if (grade.checks?.length) apply(grade.checks);
    else if (!grade.critique) {
      apply(legacyChecks(grade.feedback));
      for (const entry of grade.evidence) {
        if (!steps.some(s => s.step.includes(entry))) apply(legacyChecks(entry));
      }
    }
  }
  for (const outcome of formal?.outcomes ?? []) {
    if (outcome.itemId !== itemId || !('evidence' in outcome)) continue;
    const { criterionId } = outcome;
    const receipt = formal?.receipts?.find(r => r.itemId === itemId && r.criterionId === criterionId);
    if (receipt?.checks?.length) { apply(receipt.checks); continue; }
    apply(legacyChecks(outcome.state === 'partial' ? outcome.reason : outcome.feedback ?? ''));
    // 单个整题标准的回执仅含第一条引文，不代表那一行失分。
    const subcriterion = criteria.length > 1;
    const number = numberedStep(criterionId);
    numbered ||= number !== undefined;
    const index = number ?? (subcriterion ? quotedStep(steps, receipt?.quote) : undefined);
    if (index === undefined) continue;
    if (outcome.state === 'partial') record(index, false);
    if (outcome.state === 'scored') {
      const maximum = criteria.find(c => c.criterionId === criterionId)?.maximum;
      if (maximum != null) record(index, outcome.earned === maximum);
    }
  }
  return { reviewed, hasChecks, numbered, structured };
}
