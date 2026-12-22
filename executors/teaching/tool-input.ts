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
