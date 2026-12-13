import { expect, it, vi } from 'vitest';
import { type Db, runEffect } from '@mangekyo/kernel/host-api';
import { runDurableEndpointEffect } from '../http-kit.ts';
import { requestError } from '../endpoint-kit.ts';
import { studioLearner } from '../identity.ts';

vi.mock('@mangekyo/kernel/host-api', async original => ({
  ...await original<object>(), runEffect: vi.fn(),
}));

it('MAN-292 生成结果未确认时保留冲突状态和错误码，不推断费用', async () => {
  vi.mocked(runEffect).mockResolvedValueOnce({ kind: 'unknown', providerEffectId: null });
  const result = runDurableEndpointEffect(
    {} as Db,
    { learner: studioLearner, ownerId: 'session', stepKey: 'generate', label: 'generate', input: {} },
    vi.fn(),
    { makeError: requestError, mapError: () => undefined, isKnownRequestError: () => false },
  );
  await expect(result).rejects.toMatchObject({
    status: 409, responseCode: 'effect_outcome_unknown', message: '刚才这次生成没确认成功，请重新试一次。',
  });
});
