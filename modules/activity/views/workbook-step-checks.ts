import type { AssessmentCriterion, AssessmentResult, FormalAssessmentValue } from './assessment-values.ts';
import type { DerivationStepInput } from './derivation-ecf.ts';
import { isValidScore } from './validation.ts';
import type { WorkbookCheck } from './workbook-grading-rules.ts';
import type { WorkbookRubricAssessmentView } from './workbook-values.ts';

export type StepAssessment = AssessmentResult & Partial<Pick<FormalAssessmentValue, 'receipts'>>;

type StepBinding = { readonly index?: number; readonly ambiguous?: boolean };

const STEP_TOKEN = /(?:^|[^\p{L}\p{N}])step[-_:]?(\d+)(?!\p{L}|\p{N})|第\s*(\d+)\s*步|\(\s*(\d+)\s*\)/giu;

function parseStepNumber(text: string): StepBinding {
  const normalized = text.normalize('NFKC').trim();
  const single = /^step[-_:]?(\d+)$/iu.exec(normalized);
  if (single) return { index: Number(single[1]) - 1 };
  let found: number | undefined;
  for (const match of normalized.matchAll(STEP_TOKEN)) {
    const idx = Number(match[1] ?? match[2] ?? match[3]) - 1;
    if (found !== undefined && found !== idx) return { ambiguous: true };
    found = idx;
  }
  return found === undefined ? {} : { index: found };
}

function quotedStepBinding(steps: readonly DerivationStepInput[], quote: string | undefined): StepBinding {
  const excerpt = quote?.trim();
  if (!excerpt) return {};
  const first = steps.findIndex(s => s.step.includes(excerpt));
  if (first < 0) return {};
  return first === steps.findLastIndex(s => s.step.includes(excerpt)) ? { index: first } : { ambiguous: true };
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
  let blocked = false;
  const outOfRange = (idx: number) => idx < 0 || idx >= steps.length;
  function block() {
    hasChecks = true;
    blocked = true;
  }
  function record(index: number | undefined, met: boolean) {
    hasChecks = true;
    if (index === undefined || outOfRange(index)) return;
    // 同一步有多项要求时，单项通过不能抵消另一项的失分。
    reviewed.set(index, met && reviewed.get(index) !== false);
  }
  function apply(checks: readonly WorkbookCheck[], isStructured: boolean) {
    for (const check of checks) {
      structured ||= isStructured || check.reference !== undefined;
      if (check.status === 'pending') continue;
      const hasStepRef = check.stepRef !== undefined && check.stepRef.trim() !== '';
      const ref = hasStepRef ? parseStepNumber(check.stepRef!) : {};
      if (hasStepRef && (ref.ambiguous || ref.index === undefined || outOfRange(ref.index))) { block(); continue; }
      if (check.stepIndex !== undefined && outOfRange(check.stepIndex)) { block(); continue; }
      if (ref.index !== undefined && check.stepIndex !== undefined && ref.index !== check.stepIndex) {
        block();
        continue;
      }
      const crit = parseStepNumber(check.criterion);
      if (crit.ambiguous) { block(); continue; }
      const explicit = ref.index ?? check.stepIndex;
      if (explicit !== undefined && crit.index !== undefined && explicit !== crit.index) { block(); continue; }
      const index = explicit ?? crit.index;
      numbered ||= index !== undefined;
      const met = check.possible === undefined ? check.status === 'met' : check.earned === check.possible;
      if (index !== undefined) { record(index, met); continue; }
      const quoted = quotedStepBinding(steps, check.quote ?? check.evidence);
      if (quoted.ambiguous) { block(); continue; }
      record(quoted.index, met);
    }
  }
  const formalOutcomes = (formal?.outcomes ?? []).filter(
    (o): o is Extract<StepAssessment['outcomes'][number], { evidence: unknown }> =>
      o.itemId === itemId && 'evidence' in o,
  );
  if (grade && !formalOutcomes.length) {
    for (const check of grade.critique?.verifiableChecks ?? []) {
      if (check.state === 'unknown') continue;
      const label = parseStepNumber(check.label);
      const id = parseStepNumber(check.checkId);
      if (label.ambiguous || id.ambiguous
        || (label.index !== undefined && id.index !== undefined && label.index !== id.index)) {
        block();
        continue;
      }
      const index = label.index ?? id.index;
      numbered ||= index !== undefined;
      if (index !== undefined) { record(index, check.state === 'met'); continue; }
      const quoted = quotedStepBinding(steps, check.anchor?.quote);
      if (quoted.ambiguous) { block(); continue; }
      record(quoted.index, check.state === 'met');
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
    const num = parseStepNumber(criterionId);
    if (num.ambiguous) { block(); continue; }
    numbered ||= num.index !== undefined;
    const quoted = num.index === undefined && subcriterion ? quotedStepBinding(steps, receipt?.quote) : {};
    if (quoted.ambiguous) { block(); continue; }
    const index = num.index ?? quoted.index;
    const maximum = criteria.find(c => c.criterionId === criterionId)?.maximum;
    if (index !== undefined && (outcome.state === 'partial' || (outcome.state === 'scored' && maximum != null))) {
      structured = true;
      record(index, outcome.state === 'scored' && outcome.earned === maximum);
      continue;
    }
    apply(legacyChecks(outcome.state === 'partial' ? outcome.reason : outcome.feedback ?? ''), false);
  }
  return { reviewed, hasChecks, numbered, structured, blocked };
}
