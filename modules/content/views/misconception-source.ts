import { factId, isFactMemoryHeld, type FactId, type FactSnapshot, type ReadContext } from '@mangekyo/kernel';

export const misconceptionSourceOrigins = new Set([
  'activity.workbookAttempt', 'activity.interactiveCheck', 'activity.workbookCorrection',
  'learner.cognitiveRebuttal', 'companion.memoryAssertion', 'activity.studyTurn',
]);

const ulidPattern = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const rec = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const str = (value: unknown) => typeof value === 'string' ? value.trim() : '';

export function parseMisconceptionTurnUses(origin: string, value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (origin !== 'activity.studyTurn' || !Array.isArray(value)) throw new Error('错因模式来源用途无效。');
  const uses = value.map(str);
  if (!uses.length || uses.some(use => use !== 'teaching' && use !== 'background-research') ||
      new Set(uses).size !== uses.length) throw new Error('错因模式来源用途无效。');
  return uses;
}

export const misconceptionTurnUsesAllow = (
  origin: string, turnUses: readonly string[] | undefined, use: string,
) => origin !== 'activity.studyTurn' || Boolean(turnUses?.includes(use));

export type MisconceptionParentKind = 'attempt' | 'turn';
export type MisconceptionParentRef = {
  readonly kind: MisconceptionParentKind; readonly required: boolean; readonly id?: FactId;
};
function parentRef(kind: MisconceptionParentKind, required: boolean, raw: unknown): MisconceptionParentRef {
  const text = str(raw);
  if (!text) return { kind, required };
  if (!ulidPattern.test(text)) return { kind, required: true };
  return { kind, required, id: factId(text) };
}

export function misconceptionParentRef(origin: string, value: unknown): MisconceptionParentRef | undefined {
  const data = rec(value);
  if (origin === 'activity.workbookCorrection') return parentRef('attempt', true, rec(data.attempt).id);
  if (origin === 'learner.cognitiveRebuttal') return parentRef('attempt', false, data.targetSubmissionId);
  if (origin === 'activity.studyTurn') return parentRef('attempt', true, rec(data.currentObject).id);
  if (origin === 'activity.interactiveCheck') return parentRef('turn', false, data.turnId);
  if (origin === 'companion.memoryAssertion') return parentRef('turn', true, rec(data.belief).turn);
  return undefined;
}

export type ResolvedMisconceptionParent = {
  readonly ok: boolean; readonly required: boolean; readonly parent?: FactSnapshot;
};

export type MisconceptionParentReader = {
  readonly fact: (id: FactId, options: Parameters<ReadContext['fact']>[1]) => Promise<FactSnapshot>;
};

export async function resolveMisconceptionParent(
  read: MisconceptionParentReader, origin: string, snapshot: FactSnapshot,
  options: {
    readonly use?: string;
    readonly item?: { readonly conceptId: FactId; readonly itemId?: string };
  } = {},
): Promise<ResolvedMisconceptionParent> {
  const ref = misconceptionParentRef(origin, snapshot.value);
  if (!ref) return { ok: true, required: false };
  if (!ref.id) return { ok: !ref.required, required: ref.required };
  if (await isFactMemoryHeld(read, ref.id)) return { ok: false, required: true };
  let parent: FactSnapshot;
  try {
    parent = await read.fact(ref.id, options.use
      ? { mode: 'following', requirePurpose: options.use } : { mode: 'following' });
  } catch { return { ok: false, required: true }; }
  const expected = ref.kind === 'attempt' ? 'activity.workbookAttempt' : 'activity.studyTurn';
  if (parent.type !== expected) return { ok: false, required: true };
  const data = rec(parent.value);
  if (ref.kind === 'turn' && data.turnOnly === true) return { ok: false, required: true };
  if (options.use && !parent.purpose.some(use => use === options.use || use === 'all')) {
    return { ok: false, required: true };
  }
  if (ref.kind === 'attempt' && options.item) {
    const questions = Array.isArray(rec(data.paper).questions) ? rec(data.paper).questions as unknown[] : [];
    const question = questions.map(rec).find(row =>
      options.item!.itemId === undefined || row.id === options.item!.itemId);
    if (!question || !Array.isArray(question.conceptIds) || !question.conceptIds.includes(options.item.conceptId)) {
      return { ok: false, required: true };
    }
  }
  return { ok: true, required: true, parent };
}
