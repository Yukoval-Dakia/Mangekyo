import type { ToolDefinition, ToolResultArchive } from '@mangekyo/executor-agent-platform';

export const textSchema = { type: 'string' } as const;
export const stringListSchema = { type: 'array', items: textSchema } as const;
export const posIntSchema = { type: 'integer', minimum: 1 } as const;

export function toolDef<K extends string>(
  name: K, description: string, properties: Record<string, unknown>, required: string[] = [],
) {
  return {
    type: 'function' as const,
    function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
  };
}

export function nameTool<K extends string>(definition: ToolDefinition, name: K) {
  return { ...definition, function: { ...definition.function, name } };
}

export function unexpectedToolField(args: Record<string, unknown>, fields: object): string | undefined {
  return Object.keys(args).find(key => !Object.hasOwn(fields, key));
}

type ArchiveHandle = NonNullable<ReturnType<ToolResultArchive['handle']>>;
const maxHandles = 8;

export function resolveToolHandles(archive: ToolResultArchive, refs: unknown):
  | { ok: true; handles: Record<string, ArchiveHandle> }
  | { ok: false; code: 'invalid_args' | 'not_found' } {
  if (!Array.isArray(refs) || refs.length > maxHandles || refs.some(ref => typeof ref !== 'string')) {
    return { ok: false, code: 'invalid_args' };
  }
  const entries: [string, ArchiveHandle][] = [];
  for (const ref of refs) {
    const handle = archive.handle(ref);
    if (!handle) return { ok: false, code: 'not_found' };
    entries.push([ref, handle]);
  }
  return { ok: true, handles: Object.fromEntries(entries) };
}

export function pinPublicSearchArgs(name: string, args: Record<string, unknown>, pinnedQuery?: string) {
  return name === 'exa_search' && pinnedQuery ? { ...args, query: pinnedQuery } : args;
}

const PRIVATE_IDENTIFIER_RE =
  /[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:\+?\d[\s()-]*){8,}|\b[0-9A-HJKMNP-TV-Z]{26}\b|\b\d{17}[\dxX]\b/iu;
const PRIVATE_LABEL_GROUP =
  '(?:姓名|名字|学校|学校名称|就读学校|班级|学号|身份证号?|手机号?|电话|联系方式|邮箱|微信号?|微信|QQ|住址|家庭住址)';
const LABELED_IDENTITY_RE = new RegExp(`${PRIVATE_LABEL_GROUP}\\s*[:：]\\s*\\S+`, 'iu');
const SOURCE_PRIVATE_FIELD_RE = new RegExp(`${PRIVATE_LABEL_GROUP}\\s*[:：]\\s*([^()。，,;；\\r\\n\\s]+)`, 'giu');
const SOURCE_SELF_INTRO_RE =
  /(?:我叫([\u4e00-\u9fff]{2,4})|(?:在|就读于?)([\u4e00-\u9fff]{2,16}(?:中学|附中|实验学校|外国语学校|小学)))/gu;
const SOURCE_EMAIL_HANDLE_RE = /([\w.+-]{4,})@[\w.-]+\.[a-z]{2,}/giu;
const DISALLOWED_QUERY_CHARS_RE = /["“”「」『』\r\n]/u;

export function isPublicStudyQuery(query: string): boolean {
  const normalized = query.normalize('NFKC').replace(/\p{Cf}/gu, '');
  return Boolean(normalized.trim())
    && normalized.length <= 500
    && !PRIVATE_IDENTIFIER_RE.test(normalized)
    && !LABELED_IDENTITY_RE.test(normalized)
    && !DISALLOWED_QUERY_CHARS_RE.test(normalized);
}

// Only explicitly labelled private fields and self-identified PII snippets are blocked by source matching.
export function containsPrivateField(query: string, sources: readonly string[]): boolean {
  const normalized = query.normalize('NFKC').replace(/\p{Cf}/gu, '').toLowerCase();
  for (const source of sources) {
    if (!source) continue;
    const normSource = source.normalize('NFKC').replace(/\p{Cf}/gu, '');
    for (const [, field] of normSource.matchAll(SOURCE_PRIVATE_FIELD_RE)) {
      if (field && field.length >= 2 && normalized.includes(field.toLowerCase())) return true;
    }
    for (const match of normSource.matchAll(SOURCE_SELF_INTRO_RE)) {
      const snippet = match[1] || match[2];
      if (snippet && normalized.includes(snippet.toLowerCase())) return true;
    }
    for (const [, handle] of normSource.matchAll(SOURCE_EMAIL_HANDLE_RE)) {
      if (handle && normalized.includes(handle.toLowerCase())) return true;
    }
  }
  return false;
}

export function isRejectedPublicSearchQuery(query: unknown, privateSources?: readonly string[]): boolean {
  if (typeof query !== 'string' || !isPublicStudyQuery(query)) return true;
  return Boolean(privateSources?.length && containsPrivateField(query, privateSources));
}
