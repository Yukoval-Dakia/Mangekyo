import { captureObject, sha256 } from './parse.ts';

export type PaperBox = readonly [left: number, top: number, right: number, bottom: number];
export type EvidenceCropRef = {
  readonly page: number;
  readonly sha256: string;
  readonly bbox: PaperBox;
};

export const paperAuditKinds = ['domain', 'missing_step', 'theorem', 'anchor'] as const;
export const executionSlipTypes = ['missed_negation', 'copied_symbol', 'scratch_mismatch', 'carryover'] as const;
export type ExecutionSlipType = typeof executionSlipTypes[number];
export const paperLossKinds = ['quick_recovery', 'partial_credit', 'concept', 'strategic_release'] as const;
export type PaperLossKind = typeof paperLossKinds[number];
export type PaperObservedLoss = { readonly points: number; readonly kind: PaperLossKind; readonly bbox?: PaperBox; readonly quote?: string };

export function paperRedLoss(value: unknown, width: number, height: number) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const row = captureObject(value);
  const quote = typeof row.quote === 'string' ? row.quote.trim() : '';
  const points = Number(/^(?:[-−－]|扣)\s*(\d{1,4}(?:\.\d{1,2})?)\s*分?$/.exec(quote)?.[1]);
  const kind = paperLossKinds.find(candidate => candidate === row.kind);
  if (!kind || !(points > 0 && points <= 1000) || (row.points !== undefined && row.points !== points)) return;
  let bbox: PaperBox;
  try { bbox = paperBox(row.bbox, width, height); } catch { return; }
  return { quote, points, kind, bbox };
}

export type PaperLossItem = {
  readonly result: 'incorrect';
  readonly observedLoss: PaperObservedLoss;
};

export function paperLossItem(value: unknown): PaperLossItem | undefined {
  if (typeof value !== 'object' || value === null) return;
  const { result, observedLoss } = value as { readonly result?: unknown; readonly observedLoss?: unknown };
  if (result !== 'incorrect' || typeof observedLoss !== 'object' || observedLoss === null ||
      !('points' in observedLoss) || !('kind' in observedLoss) ||
      typeof observedLoss.points !== 'number' || !Number.isFinite(observedLoss.points) || observedLoss.points <= 0 || observedLoss.points > 1000)
    return;
  const kind = paperLossKinds.find(kind => kind === observedLoss.kind);
  return kind ? { result, observedLoss: { kind, points: observedLoss.points } } : undefined;
}

export type PaperPageItem = {
  readonly index: number;
  readonly number: string;
  readonly bbox: PaperBox;
  readonly result: 'correct' | 'incorrect' | 'blank' | 'unknown';
  readonly observedLoss?: PaperObservedLoss;
};

export type PaperProcessStep = {
  readonly text: string;
  readonly ink: 'student' | 'red' | 'unknown';
  readonly trace: 'clear' | 'altered' | 'diagram_conflict' | 'ambiguous';
  readonly evidenceCropRef: EvidenceCropRef;
  readonly alternatives?: readonly [string, string];
  readonly changesConclusion: boolean;
  readonly downstreamResolves: boolean;
  readonly conceptual_cause?: string;
  readonly execution_slip_type?: ExecutionSlipType;
};

export type PaperProcessQuestion = {
  readonly index: number;
  readonly number: string;
  readonly steps: readonly PaperProcessStep[];
  readonly audits: readonly {
    readonly kind: typeof paperAuditKinds[number];
    readonly step: number;
  }[];
};

export type PaperProcessPage = {
  readonly page: number;
  /** For PDF pages, this pins the retained PDF and sha256 pins the full raster. */
  readonly originalSha256?: string;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
  readonly state: 'ready' | 'blurred';
  readonly items?: readonly PaperPageItem[];
  readonly questions: readonly PaperProcessQuestion[];
};

export type PaperChoice = 'insufficient-evidence' | 'first' | 'second';

export function paperStepId(page: PaperProcessPage, question: number, step: number) {
  return `${page.sha256}.${question}.${step}`;
}

export function neutralPaperChoices(page: PaperProcessPage) {
  return page.questions.flatMap(question => question.steps.flatMap((step, index) =>
    step.ink === 'student' && step.trace === 'ambiguous' && step.alternatives && step.changesConclusion && !step.downstreamResolves
      ? [{ id: paperStepId(page, question.index, index), evidenceCropRef: step.evidenceCropRef, alternatives: step.alternatives }]
      : [])).slice(0, 2);
}

function integer(value: unknown, min: number, max: number) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    throw new Error('纸面过程坐标或序号无效。');
  return value;
}

export function paperBox(value: unknown, width: number, height: number): PaperBox {
  if (!Array.isArray(value) || value.length !== 4) throw new Error('纸面区域无效。');
  const [left, top, right, bottom] = [
    integer(value[0], 0, width), integer(value[1], 0, height),
    integer(value[2], 0, width), integer(value[3], 0, height),
  ];
  if (left === undefined || top === undefined || right === undefined || bottom === undefined || right <= left || bottom <= top)
    throw new Error('纸面区域为空。');
  return [left, top, right, bottom];
}

function boundedText(value: unknown, limit: number) {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\u0000')
    ? value.trim().slice(0, limit).toWellFormed() : '';
}

function options(value: unknown): readonly [string, string] | undefined {
  if (!Array.isArray(value) || value.length !== 2) return;
  const first = boundedText(value[0], 80), second = boundedText(value[1], 80);
  if (first && second && first.normalize('NFKC') !== second.normalize('NFKC')) return [first, second];
  return undefined;
}

function parseStep(value: unknown, page: Omit<PaperProcessPage, 'questions'>): PaperProcessStep {
  const row = captureObject(value), ref = captureObject(row.evidenceCropRef);
  if (ref.page !== page.page || ref.sha256 !== page.sha256) throw new Error('纸面证据原件不匹配。');
  const ink = row.ink === 'student' || row.ink === 'red' ? row.ink : 'unknown';
  const trace = row.trace === 'clear' || row.trace === 'altered' || row.trace === 'diagram_conflict' ? row.trace : 'ambiguous';
  const alternatives = options(row.alternatives);
  const conceptualCause = boundedText(row.conceptual_cause, 120);
  const slip = executionSlipTypes.find(kind => kind === row.execution_slip_type);
  return {
    text: boundedText(row.text, 500), ink, trace,
    evidenceCropRef: { page: page.page, sha256: page.sha256, bbox: paperBox(ref.bbox, page.width, page.height) },
    ...(alternatives ? { alternatives } : {}),
    changesConclusion: row.changesConclusion === true, downstreamResolves: row.downstreamResolves !== false,
    ...(conceptualCause ? { conceptual_cause: conceptualCause } : {}),
    ...(slip ? { execution_slip_type: slip } : {}),
  };
}

export function paperPageItems(value: unknown, size: { readonly width: number; readonly height: number }): readonly PaperPageItem[] {
  if (!Array.isArray(value)) throw new Error('纸面切题格式无效。');
  const seen = new Set<number>();
  return value.map(item => {
    const row = captureObject(item);
    const index = integer(row.index, 1, Number.MAX_SAFE_INTEGER);
    if (seen.has(index)) throw new Error('纸面题位重复。');
    seen.add(index);
    const { result } = row;
    const legacy = paperLossItem(row);
    const loss = legacy && (paperRedLoss(row.observedLoss, size.width, size.height) ?? legacy.observedLoss);
    return {
      index, number: boundedText(row.number, 40) || String(index),
      bbox: paperBox(row.bbox, size.width, size.height),
      result: result === 'correct' || result === 'incorrect' || result === 'blank' ? result : 'unknown',
      ...(loss ? { observedLoss: loss } : {}),
    } satisfies PaperPageItem;
  }).sort((a, b) => a.index - b.index);
}

export function paperProcessQuestion(value: unknown, page: Omit<PaperProcessPage, 'questions'>): PaperProcessQuestion {
  const q = captureObject(value);
  const index = integer(q.index, 1, Number.MAX_SAFE_INTEGER);
  if (!Array.isArray(q.steps) || q.steps.length > 24 || !Array.isArray(q.audits) || q.audits.length > 12)
    throw new Error('纸面步骤无效。');
  const steps = q.steps.map(step => parseStep(step, page));
  const audits = q.audits.flatMap(entry => {
    const row = captureObject(entry);
    const kind = paperAuditKinds.find(kind => kind === row.kind);
    const step = integer(row.step, 0, Math.max(0, steps.length - 1));
    return kind && steps[step] ? [{ kind, step }] : [];
  });
  return { index, number: boundedText(q.number, 40) || String(index), steps, audits };
}

export function paperProcessPages(value: unknown): readonly PaperProcessPage[] {
  if (!Array.isArray(value) || value.length > 16) throw new Error('纸面过程页数无效。');
  const seen = new Set<number>();
  return value.map(entry => {
    const row = captureObject(entry);
    const page = {
      page: integer(row.page, 1, 1_000_000), sha256: sha256(row.sha256),
      ...(row.originalSha256 === undefined ? {} : { originalSha256: sha256(row.originalSha256) }),
      width: integer(row.width, 1, 64_000_000), height: integer(row.height, 1, 64_000_000),
      state: row.state === 'blurred' ? 'blurred' as const : 'ready' as const,
    };
    if (seen.has(page.page) || !Array.isArray(row.questions) || row.questions.length > 3 ||
        (page.state === 'blurred' && row.questions.length)) throw new Error('纸面过程题目位置无效。');
    seen.add(page.page);
    const questions = row.questions.map(value => paperProcessQuestion(value, page)).sort((a, b) => a.index - b.index);
    if (new Set(questions.map(question => question.index)).size !== questions.length) throw new Error('纸面题位重复。');
    const items = row.items === undefined ? undefined : paperPageItems(row.items, page);
    if (items?.length && page.state === 'blurred') throw new Error('模糊页须重新识别。');
    const wrongItems = items && new Set(items.filter(item => item.result === 'incorrect').map(item => item.index));
    if (wrongItems && questions.some(question => !wrongItems.has(question.index)))
      throw new Error('纸面步骤须对应本页的错题。');
    return { ...page, questions, ...(items === undefined ? {} : { items }) };
  }).sort((a, b) => a.page - b.page);
}
