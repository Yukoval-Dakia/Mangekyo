import { describe, expect, it } from 'vitest';
import { extractLocalDocument, identifyLocalDocument } from './local.ts';

describe('local document extraction', () => {
  it('identifies documents and decodes bounded UTF-8 text without spawning a process', async () => {
    expect(identifyLocalDocument(Buffer.from('%PDF-1.7'), 'pdf', undefined)).toMatchObject({ kind: 'pdf' });
    expect(identifyLocalDocument(Buffer.from('hello'), 'md', undefined)).toMatchObject({ kind: 'text', mediaType: 'text/markdown' });
    const result = await extractLocalDocument('text', '-', Buffer.from('\uFEFFhello\r\nworld'), 4);
    expect(result).toMatchObject({
      status: 'ok', method: 'utf8', text: 'hell', truncated: true, characterCount: 4,
      warnings: ['文本超过本地抽取上限，已保存前 200 万字。'],
    });
  });
});
