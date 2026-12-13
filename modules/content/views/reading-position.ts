import { factId, readable, stableId, type FactId, type FactSnapshot, type ReadContext } from '@mangekyo/kernel';
import { fields, pageId, record, text } from './parse.ts';

export const readingPositionType = 'content.readingPosition';
export const saveReadingPositionCommand = 'content.saveReadingPosition';
export const readingPositionId = (sourceId: FactId) => factId(stableId(readingPositionType, sourceId));

export function readingPosition(value: unknown) {
  const row = record(value);
  fields(row, 'sourceId', 'paragraphAnchor', 'sectionHeading', 'updatedAt');
  const sourceId = pageId(row.sourceId);
  const paragraphAnchor = text(row.paragraphAnchor, '段落定位');
  if (!/^[\w-]{0,80}p\d{2,8}$/u.test(paragraphAnchor)) throw new Error('段落定位无效。');
  const updatedAt = text(row.updatedAt, '阅读位置更新时间');
  const time = Date.parse(updatedAt);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== updatedAt) throw new Error('阅读位置更新时间无效。');
  const sectionHeading = row.sectionHeading === undefined ? undefined : text(row.sectionHeading, '章节标题').trim();
  if (sectionHeading && sectionHeading.length > 120) throw new Error('章节标题太长。');
  return { sourceId, paragraphAnchor, updatedAt, ...(sectionHeading === undefined ? {} : { sectionHeading }) };
}

export async function readReadingPosition(
  read: { fact(...args: Parameters<ReadContext['fact']>): Promise<FactSnapshot> }, sourceId: FactId,
) {
  const fact = await readable(() => read.fact(readingPositionId(sourceId), { mode: 'following' }));
  if (fact?.type !== readingPositionType) return null;
  const position = readingPosition(fact.value);
  return position.sourceId === sourceId ? position : null;
}
