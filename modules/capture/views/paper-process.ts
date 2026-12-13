import { isRecord } from '@mangekyo/kernel';
import { assertUnique, captureInt, captureObject, compact, opt, sha256 } from './parse.ts';

export type PaperBox = readonly [left: number, top: number, right: number, bottom: number];
export type EvidenceCropRef = { readonly page: number; readonly sha256: string; readonly bbox: PaperBox };

const paperAuditKinds = ['domain', 'missing_step', 'theorem', 'anchor'] as const;
export const executionSlipTypes = ['missed_negation', 'copied_symbol', 'scratch_mismatch', 'carryover'] as const;
export type ExecutionSlipType = typeof executionSlipTypes[number];
export const paperLossKinds = ['quick_recovery', 'partial_credit', 'concept', 'strategic_release'] as const;
export type PaperLossKind = typeof paperLossKinds[number];
type PaperObservedLoss = { readonly points: number; readonly kind: PaperLossKind; readonly bbox?: PaperBox; readonly quote?: string };

export type PaperPageItem = {
  readonly index: number; readonly number: string; readonly bbox: PaperBox;
  readonly result: 'correct' | 'incorrect' | 'blank' | 'unknown'; readonly observedLoss?: PaperObservedLoss;
};
export type RedCorrectionAlignment = {
  readonly status: 'fixed_step' | 'answer_only' | 'unverified'; readonly note: string;
};
export type PaperProcessStep = {
  readonly text: string; readonly ink: 'student' | 'red' | 'unknown';
  readonly trace: 'clear' | 'altered' | 'diagram_conflict' | 'ambiguous';
  readonly evidenceCropRef: EvidenceCropRef; readonly alternatives?: readonly [string, string];
  readonly changesConclusion: boolean; readonly downstreamResolves: boolean;
  readonly conceptual_cause?: string; readonly execution_slip_type?: ExecutionSlipType;
  readonly redCorrectionAlignment?: RedCorrectionAlignment;
};
export type PaperProcessQuestion = {
  readonly index: number; readonly number: string; readonly steps: readonly PaperProcessStep[];
  readonly audits: readonly { readonly kind: typeof paperAuditKinds[number]; readonly step: number }[];
};
export type PaperProcessPage = {
  readonly page: number; readonly originalSha256?: string; readonly sha256: string;
  readonly width: number; readonly height: number; readonly state: 'ready' | 'blurred';
  readonly items?: readonly PaperPageItem[]; readonly questions: readonly PaperProcessQuestion[];
};
export type PaperChoice = 'insufficient-evidence' | 'first' | 'second';

const integer = (value: unknown, min: number, max: number) => captureInt(value, min, max, '纸面过程坐标或序号');

export const paperStepId = (page: PaperProcessPage, question: number, step: number) => `${page.sha256}.${question}.${step}`;

export function neutralPaperChoices(page: PaperProcessPage) {
  return page.questions.flatMap(question => question.steps.flatMap((step, index) =>
    step.ink === 'student' && step.trace === 'ambiguous' && step.alternatives
      && step.changesConclusion === true && step.downstreamResolves === false
      ? [{
        id: paperStepId(page, question.index, index), evidenceCropRef: step.evidenceCropRef,
        alternatives: step.alternatives, changesConclusion: step.changesConclusion, downstreamResolves: step.downstreamResolves,
      }]
      : [])).slice(0, 2);
}

export function paperBox(value: unknown, width: number, height: number): PaperBox {
  if (!Array.isArray(value) || value.length !== 4) throw new Error('纸面区域无效。');
  const [left, top, right, bottom] = [integer(value[0], 0, width), integer(value[1], 0, height), integer(value[2], 0, width), integer(value[3], 0, height)];
  if (right <= left || bottom <= top) throw new Error('纸面区域为空。');
  return [left, top, right, bottom];
}

export function paperRedLoss(value: unknown, width: number, height: number) {
  if (!isRecord(value)) return;
  const quote = typeof value.quote === 'string' ? value.quote.trim() : '';
  const points = Number(/^(?:[-−－]|扣)\s*(\d{1,4}(?:\.\d{1,2})?)\s*分?$/.exec(quote)?.[1]);
  const kind = paperLossKinds.find(candidate => candidate === value.kind);
  if (!kind || !(points > 0 && points <= 1000) || (value.points !== undefined && value.points !== points)) return;
  try { return { quote, points, kind, bbox: paperBox(value.bbox, width, height) }; }
  catch { return; }
}

function paperLossItem(value: unknown): { readonly result: 'incorrect'; readonly observedLoss: PaperObservedLoss } | undefined {
  if (!isRecord(value) || value.result !== 'incorrect' || !isRecord(value.observedLoss)) return;
  const { points, kind: rawKind } = value.observedLoss;
  if (typeof points !== 'number' || !Number.isFinite(points) || points <= 0 || points > 1000) return;
  const kind = paperLossKinds.find(candidate => candidate === rawKind);
  return kind ? { result: 'incorrect', observedLoss: { kind, points } } : undefined;
}

const boundedText = (value: unknown, limit: number) =>
  (typeof value === 'string' && value.isWellFormed() && !value.includes('\u0000') ? value.trim().slice(0, limit).toWellFormed() : '');

function redCorrectionAlignment(value: unknown): RedCorrectionAlignment | undefined {
  const row = isRecord(value) ? value : {};
  const status = row.status;
  const note = boundedText(row.note, 160);
  return (status === 'fixed_step' || status === 'answer_only' || status === 'unverified') && note
    ? { status, note }
    : undefined;
}

function parseStep(value: unknown, page: Omit<PaperProcessPage, 'questions'>): PaperProcessStep {
  const row = captureObject(value);
  const ref = captureObject(row.evidenceCropRef);
  if (ref.page !== page.page || ref.sha256 !== page.sha256) throw new Error('纸面证据原件不匹配。');
  const ink = row.ink === 'student' || row.ink === 'red' ? row.ink : 'unknown' as const;
  const trace = row.trace === 'clear' || row.trace === 'altered' || row.trace === 'diagram_conflict' ? row.trace : 'ambiguous' as const;
  let alternatives: readonly [string, string] | undefined;
  if (Array.isArray(row.alternatives) && row.alternatives.length === 2) {
    const first = boundedText(row.alternatives[0], 80);
    const second = boundedText(row.alternatives[1], 80);
    if (first && second && first.normalize('NFKC') !== second.normalize('NFKC')) alternatives = [first, second];
  }
  return {
    text: boundedText(row.text, 500), ink, trace,
    evidenceCropRef: { page: page.page, sha256: page.sha256, bbox: paperBox(ref.bbox, page.width, page.height) },
    changesConclusion: row.changesConclusion === true, downstreamResolves: row.downstreamResolves !== false,
    ...compact({
      alternatives, conceptual_cause: boundedText(row.conceptual_cause, 120) || undefined,
      execution_slip_type: executionSlipTypes.find(kind => kind === row.execution_slip_type),
      redCorrectionAlignment: ink === 'student' && trace === 'clear' ? redCorrectionAlignment(row.redCorrectionAlignment) : undefined,
    }),
  };
}

export function paperPageItems(value: unknown, size: { readonly width: number; readonly height: number }): readonly PaperPageItem[] {
  if (!Array.isArray(value)) throw new Error('纸面切题格式无效。');
  const items = value.map(item => {
    const row = captureObject(item);
    const index = integer(row.index, 1, Number.MAX_SAFE_INTEGER);
    const legacy = paperLossItem(row);
    const loss = legacy && (paperRedLoss(row.observedLoss, size.width, size.height) ?? legacy.observedLoss);
    return compact({
      index, number: boundedText(row.number, 40) || String(index),
      bbox: paperBox(row.bbox, size.width, size.height),
      result: (row.result === 'correct' || row.result === 'incorrect' || row.result === 'blank' ? row.result : 'unknown') as PaperPageItem['result'],
      observedLoss: loss || undefined,
    });
  }).sort((a, b) => a.index - b.index);
  assertUnique(items, item => item.index, '纸面题位重复。');
  return items;
}

export function paperProcessQuestion(value: unknown, page: Omit<PaperProcessPage, 'questions'>): PaperProcessQuestion {
  const q = captureObject(value);
  const index = integer(q.index, 1, Number.MAX_SAFE_INTEGER);
  if (!Array.isArray(q.steps) || q.steps.length > 24 || !Array.isArray(q.audits) || q.audits.length > 12) throw new Error('纸面步骤无效。');
  const steps = q.steps.map(step => parseStep(step, page));
  const audits = q.audits.flatMap(entry => {
    const row = captureObject(entry);
    const kind = paperAuditKinds.find(candidate => candidate === row.kind);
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
    const page = compact({
      page: integer(row.page, 1, 1_000_000), sha256: sha256(row.sha256),
      originalSha256: opt(row.originalSha256, raw => sha256(raw)),
      width: integer(row.width, 1, 64_000_000), height: integer(row.height, 1, 64_000_000),
      state: row.state === 'blurred' ? 'blurred' as const : 'ready' as const,
    });
    if (seen.has(page.page) || !Array.isArray(row.questions) || row.questions.length > 3 || (page.state === 'blurred' && row.questions.length)) {
      throw new Error('纸面过程题目位置无效。');
    }
    seen.add(page.page);
    const questions = row.questions.map(item => paperProcessQuestion(item, page)).sort((a, b) => a.index - b.index);
    assertUnique(questions, question => question.index, '纸面题位重复。');
    const items = opt(row.items, raw => paperPageItems(raw, page));
    if (items?.length && page.state === 'blurred') throw new Error('模糊页须重新识别。');
    const wrongItems = items && new Set(items.filter(item => item.result === 'incorrect').map(item => item.index));
    if (wrongItems && questions.some(question => !wrongItems.has(question.index))) throw new Error('纸面步骤须对应本页的错题。');
    return compact({ ...page, questions, items });
  }).sort((a, b) => a.page - b.page);
}
