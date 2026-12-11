// 保留：待接线功能，勿为行数删除（Owner 2026-12-10 纪律）
import { defineCommand } from '@mangekyo/kernel';
import { parseMergeTextbookPages } from '../views/textbook-writes.ts';
import { mergeTextbookPages } from './textbook/writes.ts';

export default defineCommand({
  type: 'content.mergeTextbookPages',
  destructive: true,
  schema: { parse: parseMergeTextbookPages },
  write: mergeTextbookPages,
});
