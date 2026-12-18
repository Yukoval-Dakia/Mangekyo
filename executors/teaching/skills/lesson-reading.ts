import { isRecord } from '@mangekyo/kernel';
import type { MkxTrial } from '@mangekyo/presentation-runtime/mkx';
import {
  evidenceLocator, expandEvidence, previewEvidence, sha256Hex,
  type EvidenceWindow, type ToolSpec,
} from '@mangekyo/executor-agent-platform';
import type { ClassroomModelEvidence } from './classroom-skill.ts';

type Reading = {
  readonly window: EvidenceWindow;
  readonly maximum: number;
  readonly refresh: () => Promise<string | undefined>;
  readonly vary?: (trial: MkxTrial) => Promise<unknown>;
};

// Only the already authorized, learner-visible fields are eligible. No
// source lookup, recursive expansion, Markdown, commands or raw MKX here.
export function lessonQuotations(data: unknown, turn: string) {
  const quotes = new Map<string, string>();
  if (!isRecord(data)) return { data, quotes };
  const copy: Record<string, string> = {};
  const fields = {
    teachBack: data.teachBack, passage: data.diagram ? undefined : data.excerpt, summary: data.summary,
    prompt: data.prompt, answer: isRecord(data.submission) ? data.submission.answer : undefined,
  };
  for (const [field, value] of Object.entries(fields)) {
    if (typeof value !== 'string' || value.length > 420 || !value.trim() || value !== value.trim() ||
        /[\p{C}\[\]`<>*_#@|~$\\]|^(?:[-+]|\d{1,9}[.)])\s/u.test(value)) continue;
    const key = sha256Hex(JSON.stringify([turn, data.blockId, data.handoutRev, field, value])).slice(0, 12);
    const token = `[[lesson:${key}]]`;
    copy[field] = token;
    quotes.set(token, value);
  }
  return { data: quotes.size ? { ...data, copy } : data, quotes };
}

/** A quotation is a whole-response selection, never an interpolation inside
 * generated formatting. Buffer a possible selection across stream splits. */
export function quoteLessonReply(text: string, quotes?: ReadonlyMap<string, string>) {
  const marker = '[[lesson:';
  const choice = text.indexOf(marker);
  if (choice !== -1) {
    // Only a leading selection may supply the reply. Once selected, its
    // original text is the entire response, including on the streaming path.
    const prefix = text.slice(0, choice);
    if (prefix.trim()) return prefix;
    for (const [token, exact] of quotes ?? []) {
      if (text.startsWith(token, choice)) return exact;
    }
    return '';
  }
  for (let n = Math.min(text.length, marker.length - 1); n > 0; n--) {
    if (text.endsWith(marker.slice(0, n))) return text.slice(0, -n);
  }
  return text;
}

/** A turn can expand one field once. Reloading must check the same classroom,
 * learner, mount, revision, witnesses and recipient as the initial view. */
export function lessonReading(readings: Reading[]) {
  if (!readings.length) return;
  const canMeasure = readings.some(r => r.vary);
  return {
    name: 'read_lesson', label: '核对课堂原文', access: 'read', maxCallsPerTurn: 1,
    description: '按本轮 parts / omitted 的 ref、rev 复核一个未读区间。' +
      '可给原文 query 或 UTF-16 起点 start。仅限一次，仍有缺口时承认未见，不能把缺口判为漏答。' +
      (canMeasure ? '也可改为核算图解。传 measurements 的 ref、rev，vary 选一个滑块名，at 传一到四个刻度值。其余控件保持初值。' : ''),
    parameters: {
      type: 'object', additionalProperties: false, required: ['ref', 'rev'],
      properties: {
        ref: { type: 'string' }, rev: { type: 'integer', minimum: 0 },
        start: { type: 'integer', minimum: 0 }, query: { type: 'string', minLength: 1, maxLength: 200 },
        ...(canMeasure && {
          vary: { type: 'string' }, at: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'number' } },
        }),
      },
    },
    async execute(args) {
      const source = readings.find(r => r.window.ref === args.ref && r.window.rev === args.rev);
      const unavailable = { content: JSON.stringify({ available: false }), summary: '未读到更多原文', isError: true };
      if (!source) return unavailable;
      if (args.at !== undefined || args.vary !== undefined) {
        const { vary, at } = args;
        if (!source.vary || typeof vary !== 'string' || !Array.isArray(at) || !at.length || at.length > 4 ||
            !at.every(Number.isFinite) || Object.keys(args).some(k => !['ref', 'rev', 'vary', 'at'].includes(k))) return unavailable;
        const measurements = await source.vary({ vary, at });
        if (!measurements) return unavailable;
        return { content: JSON.stringify({ hypothetical: true, measurements }), summary: '已核对假设值，未改变图解' };
      }
      const original = await source.refresh();
      if (!original) return unavailable;
      try {
        const locator = evidenceLocator(args, source.window);
        const expanded = expandEvidence(source.window, original, locator, source.maximum);
        if (expanded === source.window) return unavailable;
        const parts = expanded.parts.filter(p => !source.window.parts.includes(p));
        return { content: JSON.stringify({ ...expanded, parts }), summary: '已复核指定区间' };
      } catch (error) {
        if (error instanceof RangeError) return unavailable;
        throw error;
      }
    },
  } satisfies ToolSpec;
}

export async function lessonFocus(load: (trial?: MkxTrial) => Promise<unknown>) {
  const data = await load();
  if (!isRecord(data) || typeof data.excerpt !== 'string' || typeof data.blockId !== 'string' ||
      typeof data.handoutRev !== 'number') return { data };
  const { excerpt, ...fields } = data;
  const { blockId, handoutRev } = data;
  const canMeasure = data.diagram === 'initial_definition' && isRecord(data.measurements);
  const truncated = excerpt.length > 2400;
  if (!truncated && !canMeasure) return { data };
  const window = previewEvidence({ ref: blockId, rev: handoutRev }, excerpt, truncated ? 1200 : 2400);
  async function reopen(trial?: MkxTrial) {
    const next = await load(trial);
    if (isRecord(next) && next.blockId === blockId && next.handoutRev === handoutRev && next.excerpt === excerpt) return next;
    return undefined;
  }
  const read = lessonReading([{
    window, maximum: 2400,
    async refresh() { return await reopen() ? excerpt : undefined; },
    ...(canMeasure && { async vary(trial: MkxTrial) {
      const measurements = (await reopen(trial))?.measurements;
      if (isRecord(measurements) && measurements.vary === trial.vary && Array.isArray(measurements.rows)) return measurements;
      return undefined;
    } }),
  }]);
  return { data: truncated ? { ...fields, reading: window, truncated: true } : data, read };
}

export function lessonAnswers(load: () => Promise<ClassroomModelEvidence[]>) {
  const readings: Reading[] = [];
  function excerpt(row: ClassroomModelEvidence, answer: unknown, key?: string) {
    if (!isRecord(answer) || answer.kind !== 'text' || typeof answer.text !== 'string' || answer.text.length <= 320)
      return answer;
    const ref = sha256Hex(JSON.stringify([row.mountId, row.stateRev, key ?? null])).slice(0, 20);
    const window = previewEvidence({ ref, rev: row.stateRev }, answer.text, 144);
    readings.push({
      window, maximum: 320,
      async refresh() {
        const current = (await load()).find(r => r.mountId === row.mountId && r.stateRev === row.stateRev);
        const next = key === undefined ? current?.prediction?.answer : current?.action?.answers[key];
        if (!isRecord(next) || next.kind !== 'text' || typeof next.text !== 'string' || next.text !== answer.text) return;
        return next.text;
      },
    });
    return { kind: 'text', reading: window, truncated: true };
  }
  return { excerpt, selected: (payload: string) => lessonReading(readings.filter(r => payload.includes(r.window.ref))) };
}
