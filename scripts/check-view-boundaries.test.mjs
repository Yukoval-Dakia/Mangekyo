import ts from 'typescript';
import { expect, it } from 'vitest';
import { checkExplicitExports, checkViewBoundaries } from './check-view-boundaries.mjs';

function check(source) {
  const file = 'modules/demo/views/read.ts';
  const failures = [];
  checkViewBoundaries(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true), file, failures);
  return failures;
}

it.each([
  "import type { FactWrite as Item } from '@mangekyo/kernel';",
  "export type { CommandContext as Read } from '@mangekyo/kernel';",
  "import * as k from '@mangekyo/kernel'; type Tx = k.DbTransaction;",
  "const publish = kernel['storeSettledValue'];",
  "type Input = import('@mangekyo/kernel').GatherContext;",
  "const append = { kind: 'create' as const, id, factType, data };",
  "const plan = { kind: 'input', effects: [], data };",
  "function correct(recordCorrection: (id: string) => Promise<void>) {}",
  "interface Input { save(value: Value): void }",
  "type Failure = { readonly status: 422 };",
  "const error = { ['status']: 409 as const };",
  "const restore = { kind: 'restore', id, data, expectedRev, purpose, sticky };",
  "type Change = { kind: 'revise' | 'correct', id: string, expectedRev: number };",
  "type Save = (id: string) => void; type Do = Save; function show(writeValue: Do) {}",
  "interface Input { status: 403 | 404 }",
  "class Missing extends Error { readonly status = 409 }",
  "const submit = kernel['submit' + 'Candidate'];",
  "import { 'CommandContext' as Ctx } from '@mangekyo/kernel';",
  "new Response('failed')",
  "function read(params: URLSearchParams) {}",
])('rejects view capabilities in %s', source => {
  expect(check(source)).toContainEqual(expect.stringContaining('modules/demo/views/read.ts:1: read-only view'));
});

it('allows authorized reads, sealed receipts, links and domain states', () => {
  expect(check(`
    import type { ReadTransaction, EffectReceipt } from '@mangekyo/kernel';
    function project(tx: ReadTransaction, read: (id: string) => Promise<EffectReceipt>) {
      const link = new URLSearchParams({ ref: 'a' });
      return { kind: 'create', status: 'pending', href: link.toString() };
    }
  `)).toEqual([]);
});

it('exports real paths individually and rejects redirects, aliases and wildcards', () => {
  const failures = [];
  checkExplicitExports('demo', { '.': './module.ts', './facts/x': './facts/x.ts', './views/a-b': './views/a-b.ts' }, failures);
  expect(failures).toEqual([]);
  for (const [key, value] of [
    ['./views/*', './views/*.ts'], ['./views/x', './commands/save.ts'], ['./views/a', './views/b.ts'],
    ['./facts/private/a', './facts/private/a.ts'], ['.', { default: './module.ts' }], ['./slots/a', ['./slots/a.ts']],
  ]) {
    const hits = [];
    checkExplicitExports('demo', { [key]: value }, hits);
    expect(hits).toHaveLength(1);
  }
});
