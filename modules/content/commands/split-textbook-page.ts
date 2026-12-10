// 保留：待接线功能，勿为行数删除（Owner 2026-12-10 纪律）
import { defineCommand } from '@mangekyo/kernel';
import { parseSplitTextbookPage, splitTextbookPage } from '../views/textbook-writes.ts';

export default defineCommand({
  type: 'content.splitTextbookPage',
  destructive: true,
  schema: { parse: parseSplitTextbookPage },
  write: splitTextbookPage,
});
