import { contentInvalid, fields, key, list, pageId, record, revision, text } from '../../views/parse.ts';
import { parseTextbookRevision } from '../../views/textbook-edits.ts';

export function parseTextbookHead(input: unknown) {
  const value = record(input);
  fields(value, 'id', 'expectedRev');
  return { id: pageId(value.id), expectedRev: revision(value.expectedRev) };
}

// 保留：待接线功能，勿为行数删除（Owner 2026-12-10 纪律）
export function parseMergeTextbookPages(input: unknown) {
  const value = record(input);
  fields(value, 'target', 'sources');
  const target = parseTextbookHead(value.target);
  const sources = list(value.sources).map(parseTextbookHead);
  if (!sources.length || new Set([target.id, ...sources.map(source => source.id)]).size !== sources.length + 1) {
    throw contentInvalid('教材合并需要至少一个不同的来源页。');
  }
  return { target, sources };
}

export function parseSplitTextbookPage(input: unknown) {
  const value = record(input);
  fields(value, 'source', 'newId', 'title', 'blockIds');
  const source = parseTextbookHead(value.source);
  const newId = pageId(value.newId);
  const blockIds = list(value.blockIds).map(key);
  if (newId === source.id || !blockIds.length || new Set(blockIds).size !== blockIds.length) {
    throw contentInvalid('教材拆分需要一个新页与不同的块标识。');
  }
  return { source, newId, title: text(value.title, '标题'), blockIds };
}

export function parseTextbookDraft(input: unknown) {
  const value = record(input);
  fields(value, 'id', 'draftId', 'base_rev', 'clientEditSeq', 'edits');
  const draft = parseTextbookRevision({
    id: value.id, expectedRev: value.base_rev, clientEditSeq: value.clientEditSeq, edits: value.edits,
  });
  const draftId = pageId(value.draftId);
  if (draftId === draft.id) throw contentInvalid('教材草稿需要独立标识。');
  return { draftId, draft };
}

export function parseTextbookPurpose(input: unknown) {
  const value = record(input);
  fields(value, 'id', 'expectedRev', 'enabled');
  if (typeof value.enabled !== 'boolean') throw contentInvalid('教材用途开关无效。');
  return { id: pageId(value.id), expectedRev: revision(value.expectedRev), enabled: value.enabled };
}
