import { instant, record, text } from '../../views/memory-evidence.ts';

export type OpenQuestionStatus = 'active' | 'archived';
export type OpenQuestion = {
  readonly question: string;
  readonly domain?: string;
  readonly notes?: string;
  readonly tags?: readonly string[];
  readonly status: OpenQuestionStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export function parseQuestionTags(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error('常伴问题标签必须是字符串数组。');
  return value.map(tag => text(tag, 48).trim());
}

export function optionalQuestionMeta(raw: Record<string, unknown>) {
  const domain = raw.domain === undefined ? undefined : text(raw.domain, 80).trim();
  const notes = raw.notes === undefined ? undefined : text(raw.notes, 1200).trim();
  const tags = parseQuestionTags(raw.tags) ?? [];
  return { ...(tags.length ? { tags } : {}), ...(domain ? { domain } : {}), ...(notes ? { notes } : {}) };
}

export function parseOpenQuestion(value: unknown): OpenQuestion {
  const raw = record(value);
  const status = raw.status === 'archived' || raw.archivedAt ? 'archived'
    : raw.status === 'active' || raw.status === 'open' || raw.status === undefined ? 'active' : undefined;
  if (!status) throw new Error('常伴问题状态必须是 active 或 archived。');
  return {
    question: text(raw.question, 240).trim(),
    ...optionalQuestionMeta(raw),
    status,
    createdAt: instant(raw.createdAt),
    updatedAt: instant(raw.updatedAt ?? raw.createdAt),
  };
}
