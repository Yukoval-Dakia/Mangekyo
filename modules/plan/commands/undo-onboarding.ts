import { defineCommand, factId, type FactId, type FactWrite, type Json, type Revision } from '@mangekyo/kernel';
import { undoOnboardingCommand } from '../views/rules.ts';
type UndoItem = { readonly id: FactId; readonly expectedRev: Revision } & (
  | { readonly data?: undefined }
  | { readonly data: Json; readonly purpose: readonly string[]; readonly sticky: boolean }
);

const parseUndoItems = (input: unknown): readonly UndoItem[] => {
  const raw = (input as { readonly items?: unknown } | null)?.items;
  if (!Array.isArray(raw)) throw new Error('撤回记录无效。');
  return raw.map(item => {
    const row = item as Record<string, unknown>, expectedRev = Number(row.expectedRev) as Revision;
    if (!Number.isSafeInteger(expectedRev) || expectedRev < 1) throw new Error('撤回记录版本无效。');
    if (row.data === undefined) return { id: factId(String(row.id)), expectedRev };
    if (!Array.isArray(row.purpose) || typeof row.sticky !== 'boolean') throw new Error('撤回记录用途无效。');
    return { id: factId(String(row.id)), expectedRev, data: row.data as Json, purpose: row.purpose, sticky: row.sticky };
  });
};

export default defineCommand({
  type: undoOnboardingCommand,
  destructive: true,
  schema: { parse: parseUndoItems },
  write: (_ctx, items): readonly FactWrite[] => items.map(item => item.data === undefined
    ? { kind: 'retract', id: item.id, expectedRev: item.expectedRev }
    : { kind: 'restore', id: item.id, expectedRev: item.expectedRev, data: item.data, purpose: item.purpose, sticky: item.sticky }),
});
