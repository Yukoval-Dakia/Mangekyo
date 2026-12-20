import type { AssessmentCriterion, AssessmentResult, FormalAssessmentValue } from './assessment-values.ts';
import type { DerivationStepInput } from './derivation-ecf.ts';
import { isValidScore } from './validation.ts';
import type { WorkbookCheck } from './workbook-grading-rules.ts';
import type { WorkbookRubricAssessmentView } from './workbook-values.ts';

export type StepAssessment = AssessmentResult & Partial<Pick<FormalAssessmentValue, 'receipts'>>;

function numberedStep(text: string) {
  const normalized = text.normalize('NFKC').trim();
  const single = /^step[-_:]?(\d+)$/iu.exec(normalized);
  if (single) return Number(single[1]) - 1;
  let found: number | undefined;
  for (const match of normalized.matchAll(/第\s*(\d+)\s*步|\(\s*(\d+)\s*\)/gu)) {
    const idx = Number(match[1] ?? match[2]) - 1;
    if (found !== undefined && found !== idx) return undefined;
    found = idx;
  }
  return found;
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
  function apply(checks: readonly WorkbookCheck[], isStructured: boolean) {
    for (const check of checks) {
      structured ||= isStructured || check.reference !== undefined;
      if (check.status === 'pending') continue;
      const hasStepRef = check.stepRef !== undefined && check.stepRef.trim() !== '';
      const refIdx = hasStepRef ? numberedStep(check.stepRef!) : undefined;
      if (hasStepRef && refIdx === undefined) { hasChecks = true; continue; }
      if (refIdx !== undefined && check.stepIndex !== undefined && refIdx !== check.stepIndex) {
        hasChecks = true;
        continue;
      }
      const index = refIdx ?? check.stepIndex ?? numberedStep(check.criterion);
      numbered ||= index !== undefined;
      const met = check.possible === undefined ? check.status === 'met' : check.earned === check.possible;
      record(index ?? quotedStep(steps, check.quote ?? check.evidence), met);
    }
  }
  const formalOutcomes = (formal?.outcomes ?? []).filter(
    (o): o is Extract<StepAssessment['outcomes'][number], { evidence: unknown }> =>
      o.itemId === itemId && 'evidence' in o,
  );
  if (grade && !formalOutcomes.length) {
    for (const check of grade.critique?.verifiableChecks ?? []) {
      if (check.state === 'unknown') continue;
      const index = numberedStep(check.label) ?? numberedStep(check.checkId);
      numbered ||= index !== undefined;
      record(index ?? quotedStep(steps, check.anchor?.quote), check.state === 'met');
    }
    if (grade.checks?.length) apply(grade.checks, true);
    else if (!grade.critique) {
      apply(legacyChecks(grade.feedback), false);
      for (const entry of grade.evidence) {
        if (!steps.some(s => s.step.includes(entry))) apply(legacyChecks(entry), false);
      }
    }
  }
  for (const outcome of formalOutcomes) {
    const { criterionId } = outcome;
    const receipt = formal?.receipts?.find(r => r.itemId === itemId && r.criterionId === criterionId);
    if (receipt?.checks?.length) { apply(receipt.checks, true); continue; }
    // 单个整题标准的回执仅含第一条引文，不代表那一行失分。
    const subcriterion = criteria.length > 1;
    const number = numberedStep(criterionId);
    numbered ||= number !== undefined;
    const index = number ?? (subcriterion ? quotedStep(steps, receipt?.quote) : undefined);
    const maximum = criteria.find(c => c.criterionId === criterionId)?.maximum;
    if (index !== undefined && (outcome.state === 'partial' || (outcome.state === 'scored' && maximum != null))) {
      structured = true;
      record(index, outcome.state === 'scored' && outcome.earned === maximum);
      continue;
    }
    apply(legacyChecks(outcome.state === 'partial' ? outcome.reason : outcome.feedback ?? ''), false);
  }
  return { reviewed, hasChecks, numbered, structured };
}
