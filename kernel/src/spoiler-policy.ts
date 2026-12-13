const SPOILER_KEYS = new Set([
  'expected', 'expectedanswer', 'gradingkey', 'rubric', 'solution', 'solutions', 'assessmentcontract', 'masterfirst30s',
  'answer', 'answers', 'referenceanswer', 'explanation', 'hints', 'hint', 'hintladder', 'workedexample', 'verification',
  'tolerance', 'criteria', 'keypoints', 'correct', 'iscorrect', 'canonicalanswer', 'modelanswer', 'gradingnotes',
  'diagnosticrules', 'key', 'answerkey', 'correctanswer', 'correctsolution', 'equivalentanswers', 'paperansweredits', 'answerspec',
]);
const SPOILER_BLOCK_MARKERS = /(?:^|[-_.:])(?:ans|answers?|solutions?|rubrics?|explanation|hints?|grading|key)(?:$|[-_.:\d])/i;
const PROTECTED_TYPES = new Set([
  'activity.workbookPaper', 'activity.workbookAttempt', 'activity.retentionPaper', 'activity.retentionPosttest',
]);

const normalized = (key: string) => key.toLowerCase().replace(/[_-]/g, '');
const record = (value: unknown) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export function isSpoilerBlockId(id: unknown): boolean {
  return typeof id === 'string' && (SPOILER_KEYS.has(normalized(id)) || SPOILER_BLOCK_MARKERS.test(id));
}

export function isBusSpoilerProtected(type: string, value: unknown): boolean {
  const kind = record(value)?.kind;
  return PROTECTED_TYPES.has(type) ||
    ((type === 'content.asset' || type === 'activity.workspaceEntry') && kind === 'question') ||
    (type === 'capture.source' && kind === 'paper-return');
}

const markedAnswerLine = /^\s*(?:参考答案|标准答案|答案|评分要点|评分标准|解析|解题思路|要点|说明)\s*[：:]/;

export function isSpoilerText(text: string): boolean {
  return text.split(/\r?\n/).some(line => markedAnswerLine.test(line));
}

export function isSpoilerMarkup(source: string) {
  if (isSpoilerText(source.replace(/<[^>]*>/g, '\n')) || /(?:答案|解析|评分标准|评分要点)\s*[：:]/u.test(source)) return true;
  for (const match of source.matchAll(/\b([a-zA-Z_][\w-]*)["']?\s*[:=]/g)) {
    if (isSpoilerBlockId(match[1])) return true;
  }
  return false;
}

export function withoutSpoilerBlocks<T>(entries: readonly T[]): T[] {
  const parents = new Map<string, unknown>();
  for (const entry of entries) {
    const row = record(entry);
    if (typeof row?.id === 'string') parents.set(row.id, row.parentId);
  }
  return entries.filter(entry => {
    const row = record(entry);
    if (isSpoilerBlockId(row?.id)) return false;
    const visited = new Set<unknown>();
    let parent = row?.parentId;
    while (typeof parent === 'string') {
      if (isSpoilerBlockId(parent) || visited.has(parent)) return false;
      visited.add(parent);
      parent = parents.get(parent);
    }
    return true;
  });
}

/** Keep public strings byte-for-byte, including the text used to verify passage offsets. */
export function stripSpoilerFields<T>(value: T): T {
  if (Array.isArray(value)) return withoutSpoilerBlocks(value).map(stripSpoilerFields) as T;
  const object = record(value);
  if (!object) return value;
  if (isSpoilerBlockId(object.id)) return {} as T;
  return Object.fromEntries(
    Object.entries(object)
      .filter(([key, child]) => !SPOILER_KEYS.has(normalized(key)) && !isSpoilerBlockId(record(child)?.id))
      .map(([key, child]) => [key, stripSpoilerFields(child)]),
  ) as T;
}

export function projectBusSpoilers(type: string, value: Record<string, unknown>, prompt?: string): Record<string, unknown> {
  if (!isBusSpoilerProtected(type, value)) return stripSpoilerFields(value);
  const fields: Record<string, unknown> = {};
  for (const key of ['kind', 'title', 'topic', 'summary']) {
    const text = value[key];
    if (typeof text === 'string' && text && !isSpoilerText(text)) fields[key] = text;
  }
  if (prompt && !isSpoilerText(prompt)) fields.prompt = prompt;
  return fields;
}
