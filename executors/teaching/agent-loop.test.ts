import { expect, it } from 'vitest';
import { executeToolBatch, runUnifiedAgentLoop } from './agent-loop.ts';

it('runs read batches concurrently and queues writes sharing any target', async () => {
  const bothRead = Promise.withResolvers<void>(), bothWriting = Promise.withResolvers<void>();
  const started: string[] = [], appended: string[] = [];
  const calls = ['read-a', 'read-b', 'write-a', 'write-b', 'write-c'];
  const outcome = await runUnifiedAgentLoop({
    maxRounds: 2,
    prepareRound: round => round,
    transformContext: round => round ? [...appended] : [],
    streamModel: async (round, _, context) => round ? context.join(',') : '',
    async executeToolBatch(round, _, reply) {
      if (round) return {done: true, value: reply};
      await executeToolBatch(calls, {
        access: call => call.startsWith('read') ? 'read' : [call === 'write-c' ? 'other' : 'shared'],
        async execute(call) {
          started.push(call);
          if (call === 'read-a') await bothRead.promise;
          if (call === 'read-b') bothRead.resolve();
          if (call === 'write-a') await bothWriting.promise;
          if (call === 'write-c') {
            expect(started).not.toContain('write-b');
            bothWriting.resolve();
          }
          return call;
        },
        append: (_, result) => appended.push(result),
      });
      return {done: false};
    },
    finishTurn: result => result?.value,
  });
  expect(started).toEqual(['read-a', 'read-b', 'write-a', 'write-c', 'write-b']);
  expect(outcome).toBe(calls.join(','));
});
