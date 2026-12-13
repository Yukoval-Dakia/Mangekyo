import { expect, it } from 'vitest';
import { createToolResultArchive } from '@mangekyo/executor-agent-platform';
import { teachingToolResult } from './tool-result.ts';

it('classifies errors before publishing and preserves legacy receipts, previews and delivery offsets', () => {
  const archive = createToolResultArchive();
  const publish = { archive, name: 'run_sandbox', step: 7 };
  for (const value of [{ ok: false, message: 'x'.repeat(10_000) }, { error: 'failed' }, { state: 'rejected' }, { isError: true }]) {
    expect(teachingToolResult(value, {}, publish)).toEqual({ content: JSON.stringify(value), isError: true });
  }
  expect(archive.snapshot()).toEqual({});
  const content = '  {"ok":true,"data":{"count":0}}';
  const delivery = { start: 0, end: content.length };
  expect(teachingToolResult(content, { delivery }, publish)).toEqual({ content, isError: false, delivery });
  const archived = teachingToolResult('a'.repeat(10_000), { summary: 'ok' }, publish);
  expect(archived).toMatchObject({ summary: 'ok', isError: false, preview: expect.any(String) });
  expect(JSON.parse(archived.content)).toMatchObject({ handle: expect.stringMatching(/^@calc_/) });
});
