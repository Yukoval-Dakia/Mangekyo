import { factId, type FactId } from '@mangekyo/kernel';
import { recordParser, textValue } from '../../views/validation.ts';

export type OrganizerNoteSource = { readonly id: FactId; readonly title: string };
export type OrganizerNote = { readonly title: string; readonly markdown: string; readonly source: OrganizerNoteSource | null };

const record = recordParser(() => new Error('安排格式无效。'));
const text = (input: Record<string, unknown>, key: string, limit: number, label: string): string =>
  textValue(input[key], () => new Error(`${label}无效。`), { limit, preserveWhitespace: true });
const title = (input: Record<string, unknown>): string => text(input, 'title', 240, '标题').trim();

const parsedSource = (value: unknown): OrganizerNoteSource | null => {
  if (value === null) return null;
  const source = record(value);
  if (typeof source.id !== 'string') throw new Error('笔记来源无效。');
  return { id: factId(source.id), title: title(source) };
};

export const noteBody = (value: Record<string, unknown>) => ({ title: title(value), markdown: text(value, 'markdown', 8000, '笔记正文') });
export const organizerNote = (input: unknown): OrganizerNote => {
  const value = record(input);
  return { ...noteBody(value), source: parsedSource(value.source) };
};
