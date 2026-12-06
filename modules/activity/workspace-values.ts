import {
  factId,
  parseFactRevisionBasis,
  type CommandContext,
  type FactId,
  type FactRevisionBasis,
  type Revision,
  type Tick,
} from '@mangekyo/kernel';
import { textbookPageType } from '@mangekyo/module-content/views/textbook-page';
import goal from '@mangekyo/module-plan/facts/goal';
import organizerTask from '@mangekyo/module-plan/facts/organizer-task';
import { helpExposureType } from './help-exposure-values.ts';
import { materialType } from './library-values.ts';
import { organizerNoteType } from './organizer-values.ts';
import { ridingPracticeType } from './practice-values.ts';
import { ownWordsClaimType } from './takeaway-values.ts';
import { isPositiveRevision, optionalRecord, positiveRevision, recordParser, textValue, tryFactId } from './validation.ts';
import { turnResearchPurpose } from './values.ts';
import { workbookAttemptType, workbookPaperType } from './views/workbook-values.ts';

export class WorkspaceInputError extends Error {}
export const workspaceEntryType = 'activity.workspaceEntry';
export const saveWorkspaceEntryCommand = 'activity.saveWorkspaceEntry';
export const setWorkspaceTeachingCommand = 'activity.setWorkspaceTeaching';
export const workspaceEntryKinds = ['question', 'page', 'concept', 'relation', 'observation', 'annotation'] as const;
type WorkspaceEntryKind = (typeof workspaceEntryKinds)[number];
export const workspaceTagLimit = 64;

type WorkspaceEntryBasis = FactRevisionBasis;
export type WorkspaceWitness = {
  readonly id: string;
  readonly rev: number;
  readonly epoch: string;
  readonly type: string;
  readonly mode?: 'pinned' | 'following';
  readonly writeBasis?: true;
  readonly jitBasis?: true;
};
export type WorkspaceFactInput = {
  readonly kind: 'fact';
  readonly id: FactId;
  readonly rev: Revision;
  readonly accessEpoch: Tick;
  readonly mode: 'pinned' | 'following';
};
export type WorkspaceEntry = {
  readonly kind: WorkspaceEntryKind;
  readonly title: string;
  readonly body: string;
  readonly tags: readonly string[];
  readonly links: readonly FactId[];
  readonly answer?: string;
  readonly rubric?: string;
  readonly basis: readonly WorkspaceEntryBasis[];
};
type WorkspaceEntryFields = Omit<WorkspaceEntry, 'basis'>;
export type LearningOverviewWitness = { readonly id: string; readonly rev: number; readonly type: string; readonly accessEpoch: string };
export type LearningOverviewFact = LearningOverviewWitness & { readonly value: unknown };
export type LearningOverviewTask = ReturnType<typeof organizerTask.schema.parse> & Pick<LearningOverviewWitness, 'id' | 'rev'>;
export type LearningOverview = {
  readonly goal:
    | { readonly state: 'empty' | 'unavailable' }
    | {
        readonly state: 'set';
        readonly text: string | null;
        readonly status?: 'active' | 'paused' | 'completed' | 'exited';
        readonly witness: LearningOverviewWitness;
      };
  readonly tasks:
    | { readonly state: 'empty' | 'unavailable'; readonly witnesses: readonly [] }
    | {
        readonly state: 'partial' | 'available';
        readonly items: readonly LearningOverviewTask[];
        readonly witnesses: readonly LearningOverviewWitness[];
      };
  readonly witnesses: readonly LearningOverviewWitness[];
};

export const workspaceAttemptTypes = ['activity.studyRecord', ridingPracticeType, workbookAttemptType];
export const workspaceShareableTypes = [
  ...workspaceAttemptTypes,
  workbookPaperType,
  materialType,
  organizerNoteType,
  goal.type,
  organizerTask.type,
  workspaceEntryType,
  ownWordsClaimType,
  helpExposureType,
];
export const workspaceInput = (witness: WorkspaceWitness): WorkspaceFactInput => ({
  kind: 'fact',
  id: factId(witness.id),
  rev: witness.rev as Revision,
  accessEpoch: witness.epoch as Tick,
  mode: witness.mode ?? (witness.type === workspaceEntryType || witness.type === textbookPageType ? 'pinned' : 'following'),
});
export const workspaceProofKey = (witness: WorkspaceWitness) => `${witness.id}:${witness.rev}:${workspaceInput(witness).mode}`;

export function workspaceTeachingUse(value: unknown) {
  const input = optionalRecord(value);
  if (!input || typeof input.enabled !== 'boolean') return { ok: false as const, reason: 'settings' as const };
  const use = input.purpose === undefined ? 'teaching' : input.purpose;
  if (use !== 'teaching' && use !== turnResearchPurpose) return { ok: false as const, reason: 'purpose' as const };
  if (!isPositiveRevision(input.expectedRev)) return { ok: false as const, reason: 'revision' as const };
  return { ok: true as const, use: use as 'teaching' | typeof turnResearchPurpose, expectedRev: input.expectedRev, enabled: input.enabled };
}

export function validateWorkspaceTeachingRequest(input: {
  readonly row: { readonly id: string; readonly type: string; readonly current_rev: number; readonly purpose: unknown };
  readonly purposes: readonly string[];
  readonly allowedType: boolean;
  readonly synthetic: boolean;
  readonly use: 'teaching' | typeof turnResearchPurpose;
  readonly expectedRev: Revision;
  readonly enabled: boolean;
  readonly link?: { readonly matches: boolean; readonly purpose: readonly string[] } | undefined;
}) {
  const { row, purposes, use, enabled, link } = input;
  if (!input.allowedType || input.synthetic) return { ok: false as const, reason: 'missing' as const };
  if (use === turnResearchPurpose && ![workspaceEntryType, workbookPaperType, textbookPageType].includes(row.type))
    return { ok: false as const, reason: 'source-type' as const };
  if (row.current_rev !== input.expectedRev) return { ok: false as const, reason: 'conflict' as const };
  if (link && !link.matches) return { ok: false as const, reason: 'intake-mismatch' as const };
  if (purposes.includes('all')) return { ok: false as const, reason: 'all-purposes' as const };
  const flags = use === 'teaching' ? { teaching: enabled } : { teaching: purposes.includes('teaching'), research: enabled };
  if (purposes.includes(use) === enabled && (!link || link.purpose.includes(use) === enabled))
    return { ok: true as const, changed: false as const, id: row.id, rev: row.current_rev, ...flags };
  return purposes[0]
    ? { ok: true as const, changed: true as const, purpose: purposes[0], flags, row }
    : { ok: false as const, reason: 'no-purpose' as const };
}

const record = recordParser(() => new WorkspaceInputError('工作区条目格式无效。'));
const text = (value: unknown, label: string, limit: number): string =>
  textValue(
    value,
    reason =>
      new WorkspaceInputError(
        reason === 'type' ? `${label}必须是文字。` : reason === 'storage' ? `${label}包含无效字符。` : `${label}超过 ${limit} 字。`,
      ),
    { limit, requireNonempty: false, preserveWhitespace: true, storageBeforeLength: true },
  );
const optionalText = (value: unknown, label: string, limit: number): string | undefined =>
  value == null ? undefined : text(value, label, limit).trim() || undefined;
const revision = (value: unknown, label: string): Revision => positiveRevision(value, () => new WorkspaceInputError(`${label}无效。`));

function parseUniqueArray<T>(
  value: unknown,
  limit: number,
  arrayError: string,
  dupError: string,
  parseItem: (item: unknown, index: number) => T,
): T[] {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > limit) throw new WorkspaceInputError(arrayError);
  const parsed = value.map(parseItem);
  if (new Set(parsed).size !== parsed.length) throw new WorkspaceInputError(dupError);
  return parsed;
}

export function workspaceEntryFields(input: unknown): WorkspaceEntryFields {
  const value = record(input);
  const entryKind = value.kind;
  if (typeof entryKind !== 'string' || !(workspaceEntryKinds as readonly string[]).includes(entryKind)) {
    throw new WorkspaceInputError(
      entryKind === 'note'
        ? 'kind="note" 只用于搜索已有笔记。保存方法笔记请用 kind="page"，保留原来的 title 和 body。'
        : `请在 kind 选择要保存的类型：${workspaceEntryKinds.join('、')}。教材和方法笔记用 page。`,
    );
  }
  const kind = entryKind as WorkspaceEntryKind;
  const title = text(value.title, 'title', 240).trim();
  if (!title) throw new WorkspaceInputError('请在 title 填写条目标题。');
  const rawBody = value.body == null ? '' : text(value.body, 'body', 8000);
  if (!rawBody.trim() && kind !== 'relation') throw new WorkspaceInputError('请在 body 填写正文；出题时填写学生将看到的题面。');
  const tags = parseUniqueArray(value.tags, 32, 'tags 须为字符串数组，最多 32 个。', '标签不能重复。', (item, i) => {
    const tag = text(item, `第 ${i + 1} 个标签`, workspaceTagLimit).trim();
    if (!tag) throw new WorkspaceInputError('标签不能为空。');
    return tag;
  });
  const links = parseUniqueArray(value.links, 32, 'links 须为记录 id 数组，最多 32 个。', '链接不能重复。', (item, i) => {
    const id = tryFactId(item);
    if (!id) throw new WorkspaceInputError(`links[${i}] 需要记录 id。请复制 search_workspace 结果或保存回执中的 id。`);
    return id;
  });
  if (kind === 'relation' && links.length !== 2)
    throw new WorkspaceInputError('kind=relation 时 links 需要两个不同的 concept id，按起点、终点排列。');
  const [answer, rubric] = [optionalText(value.answer, 'answer', 4000), optionalText(value.rubric, 'rubric', 8000)];
  if (kind === 'question') {
    if (answer === undefined && rubric === undefined)
      throw new WorkspaceInputError('kind=question 时请在 answer 填写参考解，或在 rubric 填写评分标准；body 只放题面。');
  } else if (answer !== undefined || rubric !== undefined)
    throw new WorkspaceInputError('answer 和 rubric 仅用于 question。保存其他类型时请省略这两个字段。');
  return {
    kind,
    title,
    body: rawBody.trim() ? rawBody : '',
    tags,
    links,
    ...(answer === undefined ? {} : { answer }),
    ...(rubric === undefined ? {} : { rubric }),
  };
}

function workspaceEntryBasis(input: unknown): WorkspaceEntryBasis[] {
  if (!Array.isArray(input) || input.length > 256) throw new WorkspaceInputError('依据清单无效。');
  const parsed = input.map(item => {
    try {
      return parseFactRevisionBasis(item);
    } catch (error) {
      throw new WorkspaceInputError(error instanceof Error ? error.message : '依据清单无效。');
    }
  });
  if (new Set(parsed.map(item => `${item.id}:${item.rev}`)).size !== parsed.length) throw new WorkspaceInputError('依据不能重复。');
  return parsed;
}

export const workspaceEntry = (input: unknown): WorkspaceEntry => {
  const value = record(input);
  return { ...workspaceEntryFields(value), basis: workspaceEntryBasis(value.basis) };
};

export function saveWorkspaceEntryInput(input: unknown) {
  const value = record(input);
  if (typeof value.id !== 'string') throw new WorkspaceInputError('工作区条目标识无效。');
  const id = factId(value.id);
  const expectedRev = value.expectedRev === undefined ? undefined : revision(value.expectedRev, '条目版本');
  const entry = workspaceEntryFields(value.entry);
  if (entry.links.includes(id)) throw new WorkspaceInputError('链接不能指向条目自身。');
  const basis = workspaceEntryBasis(value.basis);
  if (basis.some(item => item.id === id)) throw new WorkspaceInputError('依据不能指向条目自身。');
  if (value.purpose !== undefined && value.purpose !== 'storage' && value.purpose !== 'teaching')
    throw new WorkspaceInputError('工作区条目用途无效。');
  return {
    id,
    entry,
    basis,
    ...(expectedRev === undefined ? {} : { expectedRev }),
    ...(value.purpose === 'storage' || value.purpose === 'teaching' ? { purpose: value.purpose } : {}),
  };
}

export function setWorkspaceTeachingInput(input: unknown) {
  const value = record(input);
  if (typeof value.id !== 'string') throw new WorkspaceInputError('工作区条目标识无效。');
  if (typeof value.enabled !== 'boolean') throw new WorkspaceInputError('教学用途开关无效。');
  if (value.purpose !== undefined && value.purpose !== 'teaching' && value.purpose !== turnResearchPurpose)
    throw new WorkspaceInputError('记录用途无效。');
  return {
    id: factId(value.id),
    expectedRev: revision(value.expectedRev, '条目版本'),
    enabled: value.enabled,
    ...(value.purpose === turnResearchPurpose ? { purpose: value.purpose } : {}),
  };
}

export async function verifyWorkspaceEntryBasis(
  read: Pick<CommandContext['read'], 'fact'>,
  id: FactId,
  basis: readonly WorkspaceEntryBasis[],
): Promise<void> {
  const visited = new Set<string>();
  const visiting = new Set<string>([id]);
  async function visit(w: WorkspaceEntryBasis) {
    if (visiting.has(w.id)) throw new WorkspaceInputError('引用会形成循环。');
    const key = `${w.id}:${w.rev}:${w.epoch}`;
    if (visited.has(key)) return;
    if (visited.size + visiting.size > 1024 || visiting.size > 32) throw new WorkspaceInputError('依据清单太长。');
    const fact = await read.fact(w.id, { mode: 'following' });
    if (fact.accessEpoch !== w.epoch || fact.ref.rev !== w.rev) throw new WorkspaceInputError('来源版本或用途已经变化，请重新读取。');
    if (fact.type === workspaceEntryType) {
      visiting.add(w.id);
      for (const source of workspaceEntry(fact.value).basis) await visit(source);
      visiting.delete(w.id);
    }
    visited.add(key);
  }
  for (const witness of basis) await visit(witness);
}

export async function verifyWorkspaceEntry(
  ctx: CommandContext,
  id: FactId,
  entry: WorkspaceEntryFields,
  basis: readonly WorkspaceEntryBasis[],
): Promise<void> {
  await verifyWorkspaceEntryBasis(ctx.read, id, basis);
  const sources = new Set(basis.map(w => w.id));
  let hasAttempt = false;
  for (const link of entry.links) {
    if (!sources.has(link))
      throw new WorkspaceInputError('links 中的记录尚未读取。请用 read_workspace 打开要关联的 id，或从本轮新建条目的回执复制 id。');
    const fact = await ctx.read.fact(link, { mode: 'following' });
    if (!workspaceShareableTypes.includes(fact.type)) throw new WorkspaceInputError('这条记录不能作为关联。');
    if (entry.kind === 'relation' && (fact.type !== workspaceEntryType || workspaceEntry(fact.value).kind !== 'concept'))
      throw new WorkspaceInputError('关系两端必须是两个概念。');
    hasAttempt ||= workspaceAttemptTypes.includes(fact.type);
  }
  if ((entry.kind === 'observation' || entry.kind === 'annotation') && !hasAttempt)
    throw new WorkspaceInputError('请在 links 中关联实际读取的原始作答。');
}
