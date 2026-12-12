import { expect, vi } from 'vitest';
import { acknowledgeStartedWork, commandId, createCommandReadContext, listWorkRows, relayPending, type Revision } from '@mangekyo/kernel/host-api';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { openIntakeObjects } from '../../core/intake-lifecycle.ts';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { mutateFactAccess, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import type { PaperProcessExtractor } from '../paper-return-vision.ts';
import { openCapturePapers } from '../capture-papers.ts';
import { paperVisionDeriver } from '../paper-return-vision.ts';
import { sourceEnvelope } from '@mangekyo/module-capture/views/source';
import { id, makeReadyProcess, sampleBytes, sampleOriginal, sampleSha, seedIssuedPaper } from './fixtures/paper-return.ts';

async function queuedVision(db: Parameters<typeof openCapturePapers>[0], sourceId: string) {
  const route = { deriver: paperVisionDeriver };
  const ids: string[] = [];
  await relayPending(db, async (_, executionRef) => { ids.push(executionRef); }, route);
  expect(ids).toHaveLength(1);
  const ref = await acknowledgeStartedWork(db, ids[0]!, route);
  const [work] = await db.snapshot({ learner: studioLearner }, tx =>
    listWorkRows(tx, { slotKey: sourceId, states: ['ready'], outboxState: 'routed_delivered' }));
  expect(ref?.workId).toBe(work?.id);
  if (!ref) throw new Error('投递回执未关联任务');
  return ref;
}

studioPgTest('MAN-216 fences provider changes, terminal delivery and revoked uploads', async db => {
  const { activity, capture, issuanceId } = await seedIssuedPaper(db);
  const settings = openStudioTestConfig('man216-paper-', {}, { intake: true });
  const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unexpected send'));
  try {
    let model = 'original';
    const sourceId = id('revoked');
    const extractPaperProcess = vi.fn<PaperProcessExtractor>(async ({ bytes }, options) => {
      expect(bytes).toEqual(sampleBytes);
      if (model === 'replacement') {
        model = 'changed-before-send';
        await options.fetch!('http://mock.vision');
      } else {
        await mutateFactAccess(db, sourceId, { purpose: ['storage'], bumpEpoch: true });
      }
      return makeReadyProcess(sampleSha);
    });
    const papers = openCapturePapers(db, capture, activity, createStudioCommandHooks(), {
      resolveVisionConfig: async () => ({ baseUrl: 'http://mock.vision', model }),
      extractPaperProcess,
    });
    await openIntakeObjects(db).withOriginal(sourceId, sampleBytes, sampleOriginal, (_, install) => papers.upload(
      { issuanceId, page: 1, original: 0, purpose: 'teaching', source: { id: sourceId, rev: 1 as Revision } },
      { command: commandId(stableId('revoked-page')), title: '授权变化', original: sampleOriginal,
        deletionWatermark: '0', install, bytes: sampleBytes },
    ));
    const worker = openCapturePapers(db, capture, activity, createStudioCommandHooks(), {
      resolveVisionConfig: async () => ({ baseUrl: 'http://mock.vision', model }), extractPaperProcess,
    });
    const original = await queuedVision(db, sourceId);
    model = 'replacement';
    await worker.executePageVision(original, false);
    expect(extractPaperProcess).not.toHaveBeenCalled();
    await papers.retryPageVision(sourceId);
    const replacement = await queuedVision(db, sourceId);
    expect(replacement.generation).not.toBe(original.generation);
    await worker.executePageVision(replacement, true);
    expect(extractPaperProcess).not.toHaveBeenCalled();
    await papers.retryPageVision(sourceId);
    await worker.executePageVision(await queuedVision(db, sourceId), false);
    expect(extractPaperProcess).toHaveBeenCalledTimes(1);
    expect(model).toBe('changed-before-send');
    expect(send).not.toHaveBeenCalled();
    await papers.retryPageVision(sourceId);
    const latest = await queuedVision(db, sourceId);
    await worker.executePageVision(original, false);
    await worker.executePageVision(latest, false);
    expect(extractPaperProcess).toHaveBeenCalledTimes(2);

    const live = await db.snapshot({ learner: studioLearner }, tx =>
      createCommandReadContext(tx, 'storage').fact(sourceId, { mode: 'following' }));
    expect(live.accessEpoch).toBe('1');
    await expect(db.snapshot({ learner: studioLearner }, tx =>
      createCommandReadContext(tx, 'teaching').fact(sourceId, { mode: 'following' }))).rejects.toThrow();
    expect(live.ref.rev).toBe(1);
    expect(sourceEnvelope(live.value).paperProcess).toBeUndefined();
    await expect(papers.retryPageVision(sourceId)).rejects.toThrow('未授权');
  } finally {
    send.mockRestore();
    settings.close();
  }
});
