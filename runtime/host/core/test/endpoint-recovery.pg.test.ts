import { expect, vi } from 'vitest';
import { factId, openDurableJobs } from '@mangekyo/kernel/host-api';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { runWithActivityHeartbeat } from '../../../../executors/temporal/src/activity-heartbeat.ts';
import { textbookGenerateHandler } from '../../knowledge/textbook-job.ts';
import { openTextbook } from '../../knowledge/textbook.ts';
import { mockProviderSettings } from '../../companion/test/fixtures/studio-config.ts';
import { seedStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { createStudioCommandHooks } from '../command-hooks.ts';
import { stableId, studioHost, studioLearner, studioModule } from '../identity.ts';
import { externalSourceRecipient, isRequestError, requestError, runConfirmedEndpointEffect } from '../endpoint-kit.ts';
import { dispatchLockedEffect, runDurableEndpointEffect } from '../http-kit.ts';

const local = { baseUrl: 'http://127.0.0.1:4000/v1', apiKey: '' };
const paid = { baseUrl: 'https://model.example/v1', apiKey: 'fixture' };
const attempt = <T>(number: number, run: () => Promise<T>, scope = 'workflow:activity') =>
  runWithActivityHeartbeat(run, {
    intervalMs: 5000, stallTimeoutMs: 240_000, sendHeartbeat: vi.fn(), attempt: { scope, number },
  });

for (const [route, provider] of Object.entries({ local, paid })) {
  studioPgTest(`MAN-290 user-async textbook retry after ${route} model interruption`, async db => {
    const controller = new AbortController();
    const conceptId = factId(stableId('MAN-290', 'concept'));
    await studioHost(db).lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, conceptId, assetType, {
      kind: 'concept', title: '楞次定律',
      blocks: [{ id: 'summary', parentId: null, body: { kind: 'text', text: '楞次定律的条件、结论与典型边界。' } }],
    }, ['storage', 'teaching'])));
    const calls: string[] = [];
    const textbook = openTextbook(db, await studioModule('content'), createStudioCommandHooks(), undefined, undefined, {
      loadProvider: async () => mockProviderSettings(provider),
      authorTextbook: async (_, options) => {
        calls.push(options!.requestId!);
        if (calls.length === 1) {
          controller.abort(new Error('worker interrupted'));
          options!.signal!.throwIfAborted();
        }
        return {
          draft: {
            mode: 'full', title: '楞次定律', summary: '方向判定。', tags: [], sourceIds: [],
            sections: [{ heading: '变化', kind: 'explanation', body: '先判断穿过线圈的磁通量如何变化。' }],
          },
          usage: { model: 'fixture-model', durationMs: 1 },
        };
      },
    });
    const jobs = openDurableJobs(db, {
      learner: studioLearner,
      handlers: { textbook_generate: textbookGenerateHandler(db, textbook) },
    });
    const input = { requestId: 'man290-textbook', conceptId, mode: 'full' };
    const start = () => jobs.start('textbook_generate', input);
    const job = await start();
    const ref = job.executionRef!;
    await expect(attempt(1, () => jobs.executeByExecutionRef(ref, { signal: controller.signal }))).rejects.toThrow('worker interrupted');
    expect((await jobs.get(job.id))?.status).toBe('running');
    expect((await start()).id).toBe(job.id);
    const retry = await attempt(2, () => jobs.executeByExecutionRef(ref, { signal: new AbortController().signal }));
    if (route === 'local') {
      expect(retry).toMatchObject({ status: 'done', result: { title: '楞次定律' } });
      expect(new Set(calls).size).toBe(2);
    } else {
      expect(retry).toMatchObject({ status: 'failed', error: { status: 409, code: 'effect_outcome_unknown' } });
      expect(retry?.error?.message).not.toMatch(/请求标识|扣费/);
      expect(calls).toHaveLength(1);
      const [manual, duplicate] = await Promise.all([start(), start()]);
      expect(manual.id).not.toBe(job.id);
      expect(manual.requestId).not.toBe(job.requestId);
      expect(duplicate.id).toBe(manual.id);
      expect(await jobs.executeJob(manual.id)).toMatchObject({ status: 'done', result: { title: '楞次定律' } });
      expect((await start()).id).toBe(manual.id);
      expect(calls).toHaveLength(2);
      expect(new Set(calls).size).toBe(2);
    }
  });
}

const endpoint = {
  scope: 'textbook-generate', requestId: 'man290-test', input: { provider: 'fixture-model' },
  purpose: 'teaching', maySend: externalSourceRecipient(undefined), facts: new Map(), missing: () => new Error('missing'),
};

studioPgTest('MAN-290 cancellation during dispatch authorization releases an unsent paid request', async db => {
  const controller = new AbortController();
  const send = vi.fn(async () => 'ok');
  let checks = 0;
  await expect(runConfirmedEndpointEffect(db, {
    ...endpoint, provider: paid, signal: controller.signal,
    authorize: async () => {
      if (++checks === 2) controller.abort(new Error('cancelled before dispatch'));
      controller.signal.throwIfAborted();
    },
  }, send)).rejects.toThrow('cancelled before dispatch');
  expect(send).not.toHaveBeenCalled();
  await expect(runConfirmedEndpointEffect(db, { ...endpoint, provider: paid }, send)).resolves.toBe('ok');
  expect(send).toHaveBeenCalledTimes(1);
});

studioPgTest('MAN-290 only a newer attempt may reclaim a stranded local reservation and the old owner cannot settle it', async db => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<string>();
  const send = vi.fn(async () => 'new');
  const run = (number: number, scope?: string) =>
    attempt(number, () => runConfirmedEndpointEffect(db, { ...endpoint, provider: local }, send), scope);
  const jobs = openDurableJobs(db, {
    learner: studioLearner,
    handlers: {
      demo: {
        lane: 'user-async',
        run: ctx => runConfirmedEndpointEffect(db, { ...endpoint, provider: local, signal: ctx.signal }, async () => {
          started.resolve();
          return finish.promise;
        }),
      },
    },
  });
  const job = await jobs.start('demo', { requestId: endpoint.requestId });
  const old = runWithActivityHeartbeat(signal => jobs.executeJob(job.id, { signal: signal! }), {
    intervalMs: 5000, stallTimeoutMs: 240_000, sendHeartbeat: vi.fn(), attempt: { scope: 'workflow:activity', number: 1 },
  });
  await started.promise;
  await expect(run(1)).rejects.toMatchObject({ responseCode: 'effect_outcome_unknown' });
  await expect(run(2, 'other:activity')).rejects.toMatchObject({ responseCode: 'effect_outcome_unknown' });
  await expect(run(2)).resolves.toBe('new');
  finish.resolve('old');
  await expect(old).rejects.toThrow('Effect reservation no longer active');
  expect((await jobs.get(job.id))?.status).toBe('running');
  await expect(run(3)).resolves.toBe('new');
  expect(send).toHaveBeenCalledTimes(1);
});

studioPgTest('MAN-290 switching to a local route never reclaims a previously paid started effect', async db => {
  const controller = new AbortController();
  const send = vi.fn(async () => {
    controller.abort(new Error('lost response'));
    throw controller.signal.reason;
  });
  await expect(attempt(1, () => runConfirmedEndpointEffect(db, {
    ...endpoint, provider: paid, signal: controller.signal, authorize: async () => controller.signal.throwIfAborted(),
  }, send))).rejects.toThrow('lost response');
  await expect(attempt(2, () => runConfirmedEndpointEffect(db, { ...endpoint, provider: local }, send)))
    .rejects.toMatchObject({ responseCode: 'effect_outcome_unknown' });
  expect(send).toHaveBeenCalledTimes(1);
});

studioPgTest('MAN-290 pre-dispatch takeover aborts displaced attempt without failing the shared job', async db => {
  const reserved = Promise.withResolvers<void>();
  const resumeOld = Promise.withResolvers<void>();
  const finishNew = Promise.withResolvers<string>();
  const sendOld = vi.fn(async () => 'old');
  const sendNew = vi.fn(async () => finishNew.promise);
  let calls = 0;
  const jobs = openDurableJobs(db, {
    learner: studioLearner,
    handlers: {
      demo: {
        lane: 'user-async',
        run: ctx => {
          const isOld = ++calls === 1;
          return runDurableEndpointEffect(
            db,
            { ownerId: stableId('studio-endpoint-effects'), stepKey: 'pre-dispatch:man290', label: 'demo', input: {}, learner: studioLearner },
            async (_effectId, checkDispatch) => {
              if (isOld) {
                reserved.resolve();
                await resumeOld.promise;
                return dispatchLockedEffect(db, studioLearner, checkDispatch, async () => {}, sendOld, async outcome => outcome);
              }
              return dispatchLockedEffect(db, studioLearner, checkDispatch, async () => {}, sendNew, async outcome => outcome);
            },
            {
              makeError: requestError, mapError: () => undefined, isKnownRequestError: isRequestError,
              localZeroCost: true, signal: ctx.signal,
            },
          );
        },
      },
    },
  });
  const job = await jobs.start('demo', { requestId: 'man290-pre-dispatch' });
  const old = runWithActivityHeartbeat(signal => jobs.executeJob(job.id, { signal: signal! }), {
    intervalMs: 5000, stallTimeoutMs: 240_000, sendHeartbeat: vi.fn(), attempt: { scope: 'workflow:pre-dispatch', number: 1 },
  });
  await reserved.promise;
  const newer = runWithActivityHeartbeat(signal => jobs.executeJob(job.id, { signal: signal! }), {
    intervalMs: 5000, stallTimeoutMs: 240_000, sendHeartbeat: vi.fn(), attempt: { scope: 'workflow:pre-dispatch', number: 2 },
  });
  await vi.waitFor(() => expect(sendNew).toHaveBeenCalledTimes(1));
  resumeOld.resolve();
  await expect(old).rejects.toThrow('Effect reservation no longer active');
  expect(sendOld).not.toHaveBeenCalled();
  expect((await jobs.get(job.id))?.status).toBe('running');
  finishNew.resolve('ok');
  await expect(newer).resolves.toMatchObject({ status: 'done', result: 'ok' });
});
