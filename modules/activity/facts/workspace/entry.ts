import { parseFactRevisionBasis, type FactId, type FactRevisionBasis } from '@mangekyo/kernel';
import { parseUniqueList, recordParser, textValue, tryFactId } from '../../views/validation.ts';
import { WorkspaceInputError, workspaceEntryKinds, workspaceTagLimit } from '../../views/workspace-catalog.ts';

type WorkspaceEntryKind = (typeof workspaceEntryKinds)[number];
export type WorkspaceEntry = {
  readonly kind: WorkspaceEntryKind; readonly title: string; readonly body: string;
  readonly tags: readonly string[]; readonly links: readonly FactId[];
  readonly answer?: string; readonly rubric?: string; readonly basis: readonly FactRevisionBasis[];
};
type WorkspaceEntryFields = Omit<WorkspaceEntry, 'basis'>;

const err = (msg: string) => () => new WorkspaceInputError(msg);
const record = recordParser(err('工作区条目格式无效。'));
const text = (value: unknown, label: string, limit: number): string =>
  textValue(
    value,
    reason => new WorkspaceInputError(
      reason === 'type' ? `${label}必须是文字。` : reason === 'storage' ? `${label}包含无效字符。` : `${label}超过 ${limit} 字。`,
    ),
    { limit, requireNonempty: false, preserveWhitespace: true, storageBeforeLength: true },
  );
const optionalText = (value: unknown, label: string, limit: number): string | undefined =>
  value == null ? undefined : text(value, label, limit).trim() || undefined;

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
  const tags = value.tags == null ? [] : parseUniqueList(
    value.tags, 32,
    (item, i) => {
      const tag = text(item, `第 ${i + 1} 个标签`, workspaceTagLimit).trim();
      if (!tag) throw new WorkspaceInputError('标签不能为空。');
      return tag;
    },
    tag => tag, err('tags 须为字符串数组，最多 32 个。'), err('标签不能重复。'),
  );
  const links = value.links == null ? [] : parseUniqueList(
    value.links, 32,
    (item, i) => {
      const id = tryFactId(item);
      if (!id) throw new WorkspaceInputError(`links[${i}] 需要记录 id。请复制 search_workspace 结果或保存回执中的 id。`);
      return id;
    },
    id => id, err('links 须为记录 id 数组，最多 32 个。'), err('链接不能重复。'),
  );
  if (kind === 'relation' && links.length !== 2) {
    throw new WorkspaceInputError('kind=relation 时 links 需要两个不同的 concept id，按起点、终点排列。');
  }
  const [answer, rubric] = [optionalText(value.answer, 'answer', 4000), optionalText(value.rubric, 'rubric', 8000)];
  if (kind === 'question') {
    if (answer === undefined && rubric === undefined) {
      throw new WorkspaceInputError('kind=question 时请在 answer 填写参考解，或在 rubric 填写评分标准；body 只放题面。');
    }
  } else if (answer !== undefined || rubric !== undefined) {
    throw new WorkspaceInputError('answer 和 rubric 仅用于 question。保存其他类型时请省略这两个字段。');
  }
  return {
    kind, title, body: rawBody.trim() ? rawBody : '', tags, links,
    ...(answer === undefined ? {} : { answer }), ...(rubric === undefined ? {} : { rubric }),
  };
}

export const workspaceEntryBasis = (input: unknown): FactRevisionBasis[] =>
  parseUniqueList(
    input, 256,
    item => {
      try { return parseFactRevisionBasis(item); }
      catch (error) { throw new WorkspaceInputError(error instanceof Error ? error.message : '依据清单无效。'); }
    },
    item => `${item.id}:${item.rev}`, err('依据清单无效。'), err('依据不能重复。'),
  );

export const workspaceEntry = (input: unknown): WorkspaceEntry => {
  const value = record(input);
  return { ...workspaceEntryFields(value), basis: workspaceEntryBasis(value.basis) };
};
