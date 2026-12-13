import { expect, it } from 'vitest';
import { adaptWorkspaceResult } from './learning-tools.ts';
import { parseOpenLearningArgs, validateWorkspaceToolArgs } from './workspace-tools.ts';

const id = '01H00000000000000000000000';

it('MAN-284 accepts model reference spellings without weakening other workspace schemas', () => {
  for (const args of [{ id }, { ref: id }, { refs: id }, { refs: [id] }, { refs: JSON.stringify([id]) }]) {
    expect(validateWorkspaceToolArgs('open_learning', args)).toBeUndefined();
    expect(parseOpenLearningArgs(args)).toEqual({ refs: [id], part: { kind: 'whole' }, lens: 'raw' });
  }
  expect(validateWorkspaceToolArgs('open_learning', { bogus: id })).toMatchObject({ code: 'invalid_args' });
  expect(validateWorkspaceToolArgs('search_workspace', { ref: id })).toMatchObject({ code: 'invalid_args' });
  expect(parseOpenLearningArgs({ refs: JSON.stringify(Array(9).fill(id)) })).toMatchObject({ code: 'budget_or_limit' });
});

it('MAN-284 rejects malformed arrays and ambiguous aliases, including in the workspace-v2 error adapter', () => {
  for (const args of [{ refs: [] }, { refs: '[]' }, { refs: '[bad' }, { refs: '[1]' }, { id: [id] }, { id, ref: id }, { ref: ' ' }]) {
    expect(parseOpenLearningArgs(args)).toMatchObject({ code: 'invalid_args', next: { tool: 'search_learning' } });
  }
  const failure = { ok: false, code: 'invalid_args', next: { tool: 'search_workspace', args: {} } };
  const error = adaptWorkspaceResult(JSON.stringify({ ...failure, items: [failure] }), 'open_learning', 'workspace-v2');
  expect(error).toMatchObject({ next: { tool: 'search_learning' }, items: [{ next: { tool: 'search_learning' } }] });
  expect(JSON.stringify(error)).not.toContain('search_workspace');
});
