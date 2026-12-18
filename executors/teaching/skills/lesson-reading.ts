import { isRecord } from '@mangekyo/kernel';
import {
  evidenceLocator, expandEvidence, previewEvidence, sha256Hex,
  type EvidenceWindow, type ToolSpec,
} from '@mangekyo/executor-agent-platform';
import type { ClassroomModelEvidence } from './classroom-skill.ts';

type Reading = {
  readonly window: EvidenceWindow;
  readonly maximum: number;
  readonly refresh: () => Promise<string | undefined>;
};

/** A turn can expand one field once. Reloading must check the same classroom,
 * learner, mount, revision, witnesses and recipient as the initial view. */
export function lessonReading(readings: Reading[]) {
  if (!readings.length) return;
  return {
    name: 'read_lesson', label: '核对课堂原文', access: 'read', maxCallsPerTurn: 1,
    description: '按本轮 parts / omitted 的 ref、rev 复核一个未读区间。' +
      '可给原文 query 或 UTF-16 起点 start。仅限一次，仍有缺口时承认未见，不能把缺口判为漏答。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['ref', 'rev'],
      properties: {
        ref: { type: 'string' }, rev: { type: 'integer', minimum: 0 },
        start: { type: 'integer', minimum: 0 }, query: { type: 'string', minLength: 1, maxLength: 200 },
      },
    },
    async execute(args) {
      const source = readings.find(r => r.window.ref === args.ref && r.window.rev === args.rev);
      const unavailable = { content: JSON.stringify({ available: false }), summary: '未读到更多原文', isError: true };
      if (!source) return unavailable;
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
