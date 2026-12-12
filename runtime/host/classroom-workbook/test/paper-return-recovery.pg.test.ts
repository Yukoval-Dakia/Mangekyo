import { createServer } from 'node:http';
import { handleIntakeRequest, openIntake } from '../../core/intake.ts';
import { closeServer, intakePng, listenLoopback, startMockServer, uploadForm } from '../../companion/test/fixtures/studio-http.ts';
import { loadStudioTestModule } from '../../companion/test/modules.ts';
import { expect, vi } from 'vitest';
import {
  acknowledgeStartedWork, commandId, createCommandReadContext, factId, listWorkRows, readSlotStatus, relayPending, type Revision,
} from '@mangekyo/kernel/host-api';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { openIntakeObjects } from '../../core/intake-lifecycle.ts';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { mutateFactAccess, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import type { PaperProcessExtractor } from '../paper-return-vision.ts';
import { openCapturePapers } from '../capture-papers.ts';
import { paperVisionDeriver, paperVisionSlot } from '../paper-return-vision.ts';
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

studioPgTest('MAN-216 keeps a lost provider reply unresolved across intake replay and explicit retry', async db => {
  const { activity, capture, issuanceId } = await seedIssuedPaper(db);
  const settings = openStudioTestConfig('man216-lost-reply-', {}, { intake: true });
  let received = 0;
  const provider = await startMockServer((_req, res) => {
    received += 1;
    res.destroy();
  });
  const intake = openIntake(db, capture, await loadStudioTestModule('content'));
  const reopen = () => openCapturePapers(db, capture, activity, createStudioCommandHooks(), {
    resolveVisionConfig: async () => ({ baseUrl: provider.origin, model: 'local-control' }),
    async extractPaperProcess(original, options) {
      // Like the production extractor, preserve the original on transport failure.
      const reply = await options.fetch!(provider.origin, { method: 'POST', body: original.sha256 }).catch(() => undefined);
      return reply?.ok ? makeReadyProcess(original.sha256) : undefined;
    },
  });
  let papers = reopen();
  const server = createServer((req, res) => void handleIntakeRequest(intake, req, res, '/api/intake', req.method, papers));
  try {
    const port = await listenLoopback(server);
    const upload = async () => {
      const body = uploadForm({
        requestId: 'return-lost-reply', intent: 'paper-return', issuanceId, page: '1', purpose: 'teaching', deletionWatermark: '0',
      }, [{ filename: 'page.png', mediaType: 'image/png', content: new Uint8Array(intakePng) }]);
      const response = await fetch(`http://127.0.0.1:${port}/api/intake`, { method: 'POST', body });
      return await response.json() as { id: string; retryId: string; visionStatus: string };
    };
    const receipt = await upload();
    expect(receipt).toMatchObject({ visionStatus: 'pending', created: true });
    const source = factId(receipt.id);
    papers = reopen();
    expect(await upload()).toMatchObject({ id: source, retryId: receipt.retryId, visionStatus: 'pending', created: false });
    const ref = await queuedVision(db, source);
    await papers.executePageVision(ref, false);
    await reopen().executePageVision(ref, true);
    expect(received).toBe(1);
    expect(await upload()).toMatchObject({ id: source, retryId: receipt.retryId, visionStatus: 'failed' });
    await expect(reopen().retryPageVision(source, { syncVision: true })).rejects.toThrow('发送结果');
    expect(received).toBe(1);
    const slot = await db.snapshot({ learner: studioLearner }, tx => readSlotStatus(tx, paperVisionSlot, source));
    expect(slot?.lastError).toMatchObject({ status: 'unknown', code: 'effect_outcome_unknown' });
  } finally {
    await closeServer(server);
    await provider.close();
    settings.close();
  }
});
