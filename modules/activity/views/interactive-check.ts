import { factId, isRecord, isSpoilerMarkup, type EvidenceEventV2, type FactSnapshot } from '@mangekyo/kernel';
import {
  assessmentSlots, nonEmptyText, parseAssessmentJson, strictRecord, type AnswerSlot,
} from '@mangekyo/module-content/views/assessment';
import { fitsAssessmentAnswerBudget } from '@mangekyo/module-content/views/assessment-budget';
import { choice } from '@mangekyo/module-content/views/parse';
import {
  forbiddenMkxAssessmentText, mapDollarMath, MKX_LAYOUT_TAGS, parseInline, projectMkxFormula,
  validateMkxAssessmentBindings, validateMkxSource,
  type MkxAttributeRepair, type MkxElement, type MkxNode,
} from '@mangekyo/presentation-runtime/mkx';
import { matchesFrozenValue } from '../slots/workbook/question-scoring.ts';
import { answerValue } from './assessment-values.ts';
import { isDurationMs, isStorable, isUlid } from './validation.ts';

export const interactiveCheckType = 'activity.interactiveCheck';
export const recordInteractiveCheck = 'activity.recordInteractiveCheck';
export const intents = ['probe', 'micro_check', 'discriminate', 'clarify', 'diagnose', 'teach_back', 'self_check'] as const;

function invalid(): never {
  throw new Error('请核对追问内容、知识点和作答位。');
}

function concepts(raw: unknown) {
  if (!Array.isArray(raw) || raw.length > 4 || !raw.every(isUlid) || new Set(raw).size !== raw.length) invalid();
  return raw.map(id => factId(id));
}

function boundUnit(nodes: readonly MkxNode[], slotId: string, path: string): unknown {
  for (const node of nodes) {
    if (node.kind !== 'element') continue;
    if (node.attrs.bindSlot === slotId && (node.attrs.bindPath ?? '') === path) return node.attrs.unit;
    const unit = boundUnit(node.children, slotId, path);
    if (unit !== undefined) return unit;
  }
  return undefined;
}

function answersFor(slots: readonly AnswerSlot[], raw: unknown, controls?: readonly MkxNode[]) {
  const fields = slots.flatMap(s => s.fields.map(f => ({ ...f, slotId: s.slotId })));
  if (!Array.isArray(raw) || raw.length !== fields.length) invalid();
  const answers = fields.map(({ slotId, path, kind }) => {
    const entry = raw.find(row => row?.slotId === slotId && row.path === path);
    const { value } = strictRecord(entry, '作答', ['slotId', 'path', 'value']);
    if (!isRecord(value) || value.kind !== kind) invalid();
    // Only the model's private criterion can use shorthand. Never repair a
    // learner submission or infer a unit from the prose of a question.
    if (controls && kind === 'numeric') {
      const unit = boundUnit(controls, slotId, path);
      if (unit !== undefined && unit !== value.unit) invalid();
      if (unit === undefined && (value.unit === undefined || value.unit === '')) {
        return { slotId, path, value: answerValue({ ...value, unit: null }, kind) };
      }
    }
    return { slotId, path, value: answerValue(value, kind) };
  });
  if (!fitsAssessmentAnswerBudget(answers)) invalid();
  return answers;
}

function summary(raw: unknown) {
  const text = nonEmptyText(raw, '纯文本追问');
  if (!isStorable(text) || text.length > 1000 || forbiddenMkxAssessmentText(text) ||
      isSpoilerMarkup(text) || mapDollarMath(text, part => /<\/?\w/.test(part), () => false).some(Boolean)) invalid();
  return text;
}

export function classroomCheckSummary(prompt: string, title: string) {
  for (const candidate of [prompt, title]) {
    try { return summary(candidate); } catch { /* A handout can contain rich text not allowed in a check summary. */ }
  }
  return '课堂随堂练习';
}

// Check each run at the same dollar boundaries as the renderer, before joining
// labels and prose. Neither TeX comments nor invisible arguments are public.
function checkVisibleTex(source: string) {
  const command = /\\(?!(?:frac|sqrt|times|div|cdot|pm|leq?|geq?|neq|pi|sum|int|sin|cos|tan|ln|log|text|mathrm)\b|[%,])/;
  if (/(?<!\\)%|[$#]/.test(source) || command.test(source)) invalid();
}

function visibleRun(value: string, attribute = false) {
  mapDollarMath(value, plain => {
    // Text attributes interpolate outside math. TeX braces belong to the span.
    if (attribute && /\{[^{}]+\}/.test(plain)) invalid();
  }, span => {
    const width = span.startsWith('$$') ? 2 : 1;
    checkVisibleTex(span.slice(width, -width));
  });
  return value;
}

function staticFormula(expr: unknown, receipt = false) {
  if (typeof expr !== 'string' || !expr.trim()) invalid();
  if (/\{\{|[=+*/-]\{/.test(expr)) invalid();
  const source = receipt
    ? projectMkxFormula(expr.trim(), {}, invalid).replace(/\\(?:left|right)\s*(?=[()[\]|])/g, '')
    : expr.trim().replace(/\\\\(?=[A-Za-z])/g, '\\').replace(/[\r\n]+/g, ' ');
  checkVisibleTex(source);
  return source;
}

function visibleText(text: string) {
  return parseInline(text, { mkx: true }).filter(part => part.kind !== 'note').map(part => visibleRun(part.text)).join('');
}

export function fixedVisibility({ attrs }: MkxElement) {
  const value = typeof attrs.visible === 'object' ? attrs.visible.expr.trim() : attrs.visible;
  if (value === '0' || value === 'false') return false;
  if (value === undefined || value === true || value === 'true' || value === '1') return true;
  return undefined;
}

// Store only the static display text of selected items, never the Agent's authored expressions.
export function optionReceiptText(node: MkxElement) {
  if (!fixedVisibility(node)) invalid();
  if (node.tag !== 'Toggle') {
    const text = node.children.map(child => {
      if (child.kind === 'text') return visibleText(child.text);
      if (child.kind !== 'element' || !fixedVisibility(child)) invalid();
      if (child.tag === 'Formula') return staticFormula(child.attrs.expr, true);
      if (child.tag === 'Sym' && child.children.every(n => n.kind === 'text')) {
        return child.children.map(n => visibleText(n.text)).join('');
      }
      return invalid();
    }).join('').trim();
    if (text) return text;
    // Notes can occupy the body even when their text is omitted from the receipt.
    if (node.children.some(child => child.kind !== 'text' || child.text.trim())) invalid();
  }
  for (const caption of [node.attrs.label, node.attrs.title]) {
    if (caption === undefined) continue;
    if (typeof caption !== 'string') invalid();
    if (caption.trim()) return visibleRun(caption, true);
  }
  return invalid();
}

// Only unconditional, visible content can supply the shared question.
function promptSummary(nodes: readonly MkxNode[]) {
  const parts: string[] = [];
  const placeholders: string[] = [];
  let dataParts = 0;
  function addAttribute(value: unknown) {
    if (value === undefined) return;
    if (typeof value !== 'string') invalid();
    if (value.trim()) parts.push(visibleRun(value, true).trim());
  }
  function visit(children: readonly MkxNode[], root = false) {
    for (const node of children) {
      if (node.kind === 'expr') invalid();
      if (node.kind === 'text') {
        // Document-level runs are only mounted alongside inline markup.
        if (root && node.text.trim()) invalid();
        const visible = visibleText(node.text).trim();
        if (visible) parts.push(visible);
        continue;
      }
      if (node.kind !== 'element') continue;
      const { tag, attrs } = node;
      const fixed = fixedVisibility(node);
      if (fixed === false) continue;
      if (tag === 'Repeat' || tag === 'Tabs' || tag === 'Stepper') {
        // The scene decides which children mount and how many times. Reject
        // any stem fragment here instead of guessing or publishing every branch.
        const start = parts.length;
        const inputs = placeholders.length;
        visit(node.children);
        if (parts.length !== start) invalid();
        placeholders.length = inputs;
        continue;
      }
      if (tag === 'InputSlot' && fixed && typeof attrs.placeholder === 'string') placeholders.push(attrs.placeholder);
      if (!MKX_LAYOUT_TAGS.includes(tag) || ['Clock', 'Slider', 'Toggle', 'Preset'].includes(tag)) continue;
      if (!fixed) invalid();
      if (tag === 'SymVal') invalid();
      if (tag === 'Sym') {
        if (node.children.some(child => child.kind !== 'text')) invalid();
        visit(node.children);
        continue;
      }
      if (tag === 'Formula') {
        parts.push('$' + staticFormula(attrs.expr) + '$');
        dataParts++;
        continue;
      }
      if (tag === 'Metric') {
        // MkxLayout may round the value or render children instead. Only copy
        // literal readouts, never the unrounded source or unused children.
        if (typeof attrs.value !== 'string' || !attrs.value.trim() || attrs.compact || attrs.precision !== undefined) invalid();
        const start = parts.length;
        addAttribute(attrs.label ?? attrs.title);
        addAttribute(attrs.value);
        addAttribute(attrs.unit);
        addAttribute(attrs.delta);
        dataParts += parts.length - start;
        continue;
      }
      if (tag === 'Fold') {
        addAttribute(attrs.summary ?? attrs.title ?? attrs.label);
        if (attrs.open !== undefined) invalid();
        continue;
      }
      if (tag === 'Card' || tag === 'Callout') {
        if (attrs.title || attrs.label) addAttribute(attrs.icon);
        addAttribute(attrs.title ?? attrs.label);
        addAttribute(attrs.subtitle);
      } else if (tag === 'Compare') {
        addAttribute(attrs.before);
        addAttribute(attrs.after);
      } else if (!['Stack', 'Row', 'Split', 'Grid', 'Timeline', 'Tab', 'Step'].includes(tag)) invalid();
      visit(node.children);
    }
  }
  visit(nodes, true);
  if (parts.length === dataParts) {
    if (!placeholders.some(text => text.trim())) invalid();
    parts.push(...placeholders.map(text => visibleRun(text)));
  }
  const stem = parts.reduce((s, part) => s && !/^[，。！？；、：]/.test(part) ? s + ' ' + part : s + part, '');
  if (/\[\[artifact:/i.test(stem)) invalid();
  return summary(visibleRun(stem));
}

type PromptIssue = 'stem' | 'fieldPath' | 'criterionPath' | 'slots' | 'binding' | 'markup' | 'unsafe' | 'fallback' | 'check' | 'conceptIds';

export class LearnerPromptError extends Error {
  constructor(readonly issue: PromptIssue, readonly repair?: MkxAttributeRepair) {
    super('请核对追问内容、知识点和作答位。');
  }
}

function parsePart<T>(issue: PromptIssue, parse: () => T): T {
  try {
    return parse();
  } catch {
    throw new LearnerPromptError(issue);
  }
}

function promptCheck(raw: unknown, slots: readonly AnswerSlot[], controls: readonly MkxNode[]) {
  const check = raw === undefined ? { evaluator: 'none', criteria: undefined } : strictRecord(raw, '核验', ['evaluator', 'criteria']);
  const evaluator = choice(check.evaluator, ['discrete', 'fast_pass', 'none'] as const, '核验方式');
  const criteria = check.criteria === undefined ? undefined : answersFor(slots, check.criteria, controls);
  return { evaluator, ...(evaluator !== 'none' && criteria && { criteria }) };
}

// The second argument belongs to the host, outside the model's tool arguments.
export function parseLearnerPrompt(input: unknown, publicSummary?: unknown) {
  const row = strictRecord(input, '即时追问', ['promptMkx', 'slots', 'intent', 'conceptIds', 'fallback', 'skippable', 'check']);
  const promptMkx = parsePart('markup', () => nonEmptyText(row.promptMkx, '追问'));
  const slots = parsePart('slots', () => assessmentSlots(row.slots));
  if (!slots.length || slots.length > 4 ||
      slots.some(s => s.fields.some(f => f.hostTextFallback || ['attachment', 'trace'].includes(f.kind)))) {
    throw new LearnerPromptError('slots');
  }
  if (new TextEncoder().encode(promptMkx).length > 8192 || !isStorable(promptMkx)) throw new LearnerPromptError('markup');
  if (isSpoilerMarkup(promptMkx)) throw new LearnerPromptError('unsafe');
  const validated = validateMkxSource(promptMkx, { mode: 'prompt', declaredSlots: slots });
  if (!validated.ok) {
    if (['Undeclared binding', 'Incompatible binding kind', 'Missing bindSlot', 'Invalid binding address'].includes(validated.error)) {
      throw new LearnerPromptError('binding');
    }
    if (validated.error.startsWith('Reserved ')) throw new LearnerPromptError('unsafe');
    throw new LearnerPromptError('markup', validated.repair);
  }
  if (!validated.doc.complete) throw new LearnerPromptError('markup');
  if (!validateMkxAssessmentBindings(validated.doc, slots).ok) throw new LearnerPromptError('binding');
  // Old tool calls still carry a draft. Validate its format but never publish it.
  if (row.fallback !== undefined) parsePart('fallback', () => summary(row.fallback));
  if (row.skippable !== undefined && typeof row.skippable !== 'boolean') invalid();
  return {
    promptMkx, slots,
    fallback: publicSummary === undefined
      ? parsePart('stem', () => promptSummary(validated.doc.children))
      : parsePart('fallback', () => summary(publicSummary)),
    skippable: row.skippable !== false && validated.skippable !== false,
    intent: choice(row.intent, intents, '意图'), conceptIds: parsePart('conceptIds', () => concepts(row.conceptIds ?? [])),
    check: parsePart('check', () => promptCheck(row.check, slots, validated.doc.children)),
  };
}

export function evaluateResponse(prompt: ReturnType<typeof parseLearnerPrompt>, input: unknown) {
  const row = strictRecord(input, '作答', ['answers', 'skipped']);
  if (row.skipped === true && prompt.skippable && !Object.hasOwn(row, 'answers')) {
    return { response: { skipped: true }, outcome: 'skipped' } as const;
  }
  if (Object.hasOwn(row, 'skipped')) invalid();
  const answers = answersFor(prompt.slots, row.answers);
  const { criteria, evaluator } = prompt.check;
  const matched = criteria?.every((expected, i) => matchesFrozenValue(expected.value, answers[i]!.value));
  // Fast-Pass is one-sided. A non-match goes back to the original agent without a negative label.
  const outcome = matched ? 'correct' : criteria && evaluator === 'discrete' ? 'incorrect' : 'unknown';
  return { response: { answers }, outcome } as const;
}

// The host derives these from visible nodes in answersFor order. A displayed number
// may equal its value. Never infer text from an ID or accept labels from the client.
export function checkOptionLabels(answer: unknown, labels: unknown) {
  const value = isRecord(answer) && isRecord(answer.value) ? answer.value : undefined;
  const data = value?.kind === 'structured' && isRecord(value.value) ? value.value : undefined;
  if (!data || (data.kind !== 'selection' && data.kind !== 'order') || !Array.isArray(data.ids) ||
      !data.ids.every(id => typeof id === 'string') || new Set(data.ids).size !== data.ids.length ||
      !Array.isArray(labels) || !labels.length || labels.length !== data.ids.length) invalid();
  return labels.map(label => summary(label).trim());
}

function parseLabels(raw: unknown, answers: unknown) {
  if (!Array.isArray(raw) || !Array.isArray(answers) || raw.length !== answers.length || !answers.every(isRecord)) invalid();
  return raw.map((labels, index) => labels === null ? null : checkOptionLabels(answers[index], labels));
}

export function interactiveCheck(input: unknown) {
  const r = strictRecord(input, '即时检查', [
    'checkId', 'turnId', 'sessionId', 'conceptIds', 'intent', 'promptSummary', 'response', 'answerLabels',
    'evidenceTier', 'outcome', 'errorStage', 'effectiveDurationMs', 'occurredAt',
  ]);
  const intent = choice(r.intent, intents, '意图');
  const evidenceTier = choice(r.evidenceTier ?? 'assisted', ['assisted', 'self_report', 'independent_witnessed'] as const, '证据');
  const outcome = choice(r.outcome, ['correct', 'incorrect', 'unknown', 'skipped'] as const, '结果');
  if (!isUlid(r.checkId) || (r.turnId !== undefined && !isUlid(r.turnId)) || (r.sessionId !== undefined && !isUlid(r.sessionId)) ||
      !isRecord(r.response) || (outcome === 'skipped' ? r.response.skipped !== true : !Array.isArray(r.response.answers)) ||
      (r.effectiveDurationMs !== undefined && !isDurationMs(r.effectiveDurationMs)) ||
      typeof r.occurredAt !== 'string' || !Number.isFinite(Date.parse(r.occurredAt))) invalid();
  if (outcome === 'skipped' && r.answerLabels !== undefined) invalid();
  const conceptIds = concepts(r.conceptIds);
  if (evidenceTier === 'independent_witnessed' && (!r.turnId || conceptIds.length !== 1 || intent !== 'diagnose' ||
      !['correct', 'incorrect'].includes(outcome))) invalid();
  return {
    checkId: r.checkId, ...(r.turnId && { turnId: r.turnId }), ...(r.sessionId && { sessionId: r.sessionId }),
    conceptIds, intent, promptSummary: summary(r.promptSummary), response: parseAssessmentJson(r.response),
    ...(r.answerLabels !== undefined && { answerLabels: parseLabels(r.answerLabels, r.response.answers) }),
    evidenceTier: intent === 'self_check' ? 'self_report' as const : evidenceTier, outcome, occurredAt: r.occurredAt,
    ...(r.errorStage !== undefined && {
      errorStage: choice(r.errorStage, ['reading', 'modeling', 'strategy', 'execution', 'expression'] as const, '错因'),
    }),
    ...(r.effectiveDurationMs !== undefined && { effectiveDurationMs: r.effectiveDurationMs }),
  };
}

export function interactiveEvents(fact: FactSnapshot): EvidenceEventV2[] {
  const c = interactiveCheck(fact.value);
  if (c.evidenceTier === 'self_report' || c.outcome === 'skipped' || c.outcome === 'unknown') return [];
  const outcome = c.outcome;
  return c.conceptIds.map(id => ({
    ref: fact.ref.id, rev: fact.ref.rev, fact_ref: { id: fact.ref.id, rev: fact.ref.rev }, occurred_at: c.occurredAt,
    concept_ids: [id], item_novelty: 'same', method: 'interactive_check', outcome, claim_ids: [],
    help_level: c.evidenceTier === 'independent_witnessed' ? 'independent' : 'hinted', attribution_status: 'single_kc_fallback',
    ...(c.errorStage && { error_stage: c.errorStage }),
    ...(c.effectiveDurationMs !== undefined && { effective_duration_ms: c.effectiveDurationMs }),
  }));
}
