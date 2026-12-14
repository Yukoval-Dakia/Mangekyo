import { expect, it, vi } from 'vitest';
import { FactReadDeniedError, stableId } from '@mangekyo/kernel/host-api';
import { indexRecordFlowSnapshot } from '@mangekyo/module-learner/views/record-flow';
import { resolveThreadHoldTarget } from '../memory-overview.ts';

it('MAN-335 只从当前快照解析事实，拒绝未授权、类型不符与残缺的错因来源', async () => {
  const concept = stableId('concept'), attempt = stableId('attempt'), mistake = stableId('mistake');
  const assertion = stableId('assertion');
  const meta = { rev: 1, author: 'learner', createdTick: '1', purpose: ['storage'] };
  const snap = indexRecordFlowSnapshot([
    { ...meta, id: concept, type: 'content.asset', data: { kind: 'concept' } },
    { ...meta, id: attempt, type: 'activity.workbookAttempt', data: {} },
    { ...meta, id: assertion, type: 'companion.memoryAssertion', data: {} },
    { ...meta, id: mistake, type: 'learner.misconception', data: {} },
  ], []);
  const fact = vi.fn(async () => { throw new FactReadDeniedError('purpose', '不可读取'); });
  const resolve = (id: string, held = new Set<string>()) => resolveThreadHoldTarget({ fact }, snap, held, concept, id);
  for (const target of [mistake, assertion]) {
    expect(await resolve(target)).toBe(concept);
    expect(await resolve(target, new Set([target]))).toBe(target);
    expect(await resolve(target, new Set([concept, target]))).toBe(concept);
  }
  expect(await resolve(`error:${mistake}:q1`, new Set([mistake]))).toBe(concept);
  expect(await resolve(`error:${attempt}:`, new Set([attempt]))).toBe(concept);
  expect(await resolve('error:unknown:q1', new Set([attempt]))).toBe(concept);
  expect(fact).not.toHaveBeenCalled();
  expect(await resolve(`error:${attempt}:q1`, new Set([attempt]))).toBe(concept);
  expect(fact).toHaveBeenCalledWith(attempt, { mode: 'following' });
});
