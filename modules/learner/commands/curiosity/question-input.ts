import { assertCuriosityFields } from '../../views/curiosity-isolation.ts';
import { factId, type FactId, type Revision } from '@mangekyo/kernel';
import { optionalQuestionMeta, parseQuestionTags } from '../../facts/curiosity/open-question.ts';
import { instant, integer, record, text } from '../../views/memory-evidence.ts';

type QuestionMeta = ReturnType<typeof optionalQuestionMeta>;
type ManageOpenQuestionInput = { readonly id: FactId; readonly now: string } & (
  | ({ readonly action: 'add'; readonly question: string } & QuestionMeta)
  | ({
      readonly action: 'update'; readonly expectedRev: Revision; readonly question?: string; readonly tags?: readonly string[];
    } & Omit<QuestionMeta, 'tags'>)
  | { readonly action: 'archive'; readonly expectedRev: Revision }
);

export function parseManageOpenQuestionInput(value: unknown): ManageOpenQuestionInput {
  const raw = record(value);
  assertCuriosityFields(raw);
  const id = factId(text(raw.id, 26));
  const now = instant(raw.now);
  if (raw.action === 'add') {
    return { action: 'add', id, question: text(raw.question, 240).trim(), ...optionalQuestionMeta(raw), now };
  }
  const expectedRev = integer(raw.expectedRev, 1) as Revision;
  if (raw.action === 'archive') return { action: 'archive', id, expectedRev, now };
  if (raw.action === 'update') {
    const question = raw.question === undefined ? undefined : text(raw.question, 240).trim();
    const tags = parseQuestionTags(raw.tags);
    const { tags: _ignored, ...meta } = optionalQuestionMeta({ ...raw, tags: undefined });
    if (!question && !meta.domain && !meta.notes && tags === undefined) {
      throw new Error('更新常伴问题至少需要一个变更字段。');
    }
    return {
      action: 'update', id, expectedRev,
      ...(question ? { question } : {}), ...meta, ...(tags === undefined ? {} : { tags }), now,
    };
  }
  throw new Error('常伴问题操作必须是 add、update 或 archive。');
}
