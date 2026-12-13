import { describe, expect, it, vi } from 'vitest';
import { commandId, createCommandReadContext, derivationId, listWorkRows, type Revision } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { sourceEnvelope } from '@mangekyo/module-capture/views/source';
import type { PaperProcessPage } from '@mangekyo/module-capture/views/paper-process';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { openCapturePapers } from '../capture-papers.ts';
import { at, id, makeReadyProcess, sampleBytes, sampleOriginal, sampleSha, seedIssuedPaper } from './fixtures/paper-return.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function queuedVision(db: Parameters<typeof openCapturePapers>[0], sourceId: string) {
  const [work] = await db.snapshot({ learner: studioLearner }, tx =>
    listWorkRows(tx, { slotKey: sourceId, states: ['ready'], outboxState: 'routed_pending' }),
  );
  expect(work?.deriver).toBe('capture.paperReturnVision');
  return { learner: studioLearner, workId: work!.id, generation: work!.generation };
}

describe('non-blocking paper capture upload with retryId and single-page retry', () => {
  it('persists original immediately, returns retryId + pending status, survives HTTP close, and updates rev 2 asynchronously', { timeout: 25_000 }, async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const { activity, capture, issuanceId } = await seedIssuedPaper(db);
      const visionGate = deferred<PaperProcessPage | undefined>();
      const entered = deferred<void>();
      const extractPaperProcess = vi.fn(async () => {
        entered.resolve();
        return visionGate.promise;
      });
      const papers = openCapturePapers(db, capture, activity, createStudioCommandHooks(), {
        resolveVisionConfig: async () => ({ baseUrl: 'http://mock.vision', model: 'vision-test' }),
        extractPaperProcess, readPage: async () => sampleBytes,
      });

      const sourceId = id('async-src-1');
      const httpAbort = new AbortController();
      const install = vi.fn(async () => {});
      const upload = (instance: typeof papers) => instance.upload(
        { issuanceId, page: 1, original: 0, purpose: 'teaching', source: { id: sourceId, rev: 1 as Revision } },
        {
          command: commandId(stableId('man56-cmd', 'async-1')), title: '第一页',
          original: sampleOriginal, deletionWatermark: '0', install, bytes: sampleBytes, signal: httpAbort.signal,
        },
      );

      const receipt = await upload(papers);
      expect(receipt.visionStatus).toBe('pending');
      expect(receipt.retryId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
      expect(install).toHaveBeenCalledTimes(1);

      // Simulate HTTP response closing right after receipt is sent — must NOT abort background Vision!
      httpAbort.abort(new Error('http response closed'));
      const beforeVision = await db.snapshot({ learner: studioLearner }, tx =>
        createCommandReadContext(tx, 'storage').fact(sourceId, { mode: 'following' }),
      );
      expect(beforeVision.ref.rev).toBe(1);
      expect(sourceEnvelope(beforeVision.value).paperProcess).toBeUndefined();

      const resumed = openCapturePapers(db, capture, activity, createStudioCommandHooks(), {
        resolveVisionConfig: async () => ({ baseUrl: 'http://mock.vision', model: 'vision-test' }),
        readPage: async () => sampleBytes, extractPaperProcess,
      });
      expect(await upload(resumed)).toMatchObject({ visionStatus: 'pending', retryId: receipt.retryId, created: false });
      expect(install).toHaveBeenCalledTimes(1);
      const ref = await queuedVision(db, sourceId);
      expect(extractPaperProcess).not.toHaveBeenCalled();
      const processing = resumed.executePageVision(ref, false);
      await entered.promise;
      try {
        await expect(papers.executePageVision(ref, false)).rejects.toThrow('发送结果尚未确定');
      } finally {
        visionGate.resolve(makeReadyProcess(sampleSha));
        await processing;
      }
      await resumed.executePageVision(ref, false);
      expect(extractPaperProcess).toHaveBeenCalledTimes(1);
      expect(await upload(papers)).toMatchObject({ visionStatus: 'ready', retryId: receipt.retryId, created: false });

      const afterVision = await db.snapshot({ learner: studioLearner }, tx =>
        createCommandReadContext(tx, 'storage').fact(sourceId, { mode: 'following' }),
      );
      expect(afterVision.ref.rev).toBe(2);
      expect(sourceEnvelope(afterVision.value).paperProcess?.[0]?.state).toBe('ready');
      const revisionCommand = (await db.query<{ type: string }>(
        `SELECT c.type FROM fact_revs r JOIN commands c ON (c.learner_id,c.id)=(r.learner_id,r.command_id)
         WHERE r.learner_id=$1 AND r.fact_id=$2 AND r.rev=2`,
        [studioLearner, sourceId],
      )).rows[0];
      expect(revisionCommand?.type).toBe('capture.appendPaperRevision');

      const review = await papers.review({ issuanceId, runId: receipt.runId });
      expect(review.pages).toMatchObject([{ state: 'ready' }]);
    }, { postgres: false });
  });

  it('queues single-page retries and explicit retry IDs on the same durable worker', { timeout: 25_000 }, async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const { activity, capture, issuanceId } = await seedIssuedPaper(db);
      let attempt = 0;
      const extractPaperProcess = vi.fn(async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('transient vision timeout');
        return makeReadyProcess(sampleSha);
      });
      const papers = openCapturePapers(db, capture, activity, createStudioCommandHooks(), {
        resolveVisionConfig: async () => ({ baseUrl: 'http://mock.vision', model: 'vision-test' }),
        extractPaperProcess, readPage: async () => sampleBytes,
      });

      const failedSource = id('retry-src-1');
      const first = await papers.upload(
        { issuanceId, page: 1, original: 0, purpose: 'teaching', source: { id: failedSource, rev: 1 as Revision } },
        {
          command: commandId(stableId('man56-cmd', 'retry-1')), title: '重试页',
          original: sampleOriginal, deletionWatermark: '0', install: async () => {}, bytes: sampleBytes,
        },
      );
      expect(first.visionStatus).toBe('pending');
      await papers.executePageVision(await queuedVision(db, failedSource), false);

      // Single-page retry recovers rev 2 with ready process
      const retried = await papers.retryPageVision(failedSource);
      expect(retried).toMatchObject({ sourceId: failedSource, page: 1, visionStatus: 'pending' });
      expect(retried.retryId).toBe(first.retryId);
      await papers.executePageVision(await queuedVision(db, failedSource), false);
      const afterRetry = await db.snapshot({ learner: studioLearner }, tx =>
        createCommandReadContext(tx, 'storage').fact(failedSource, { mode: 'following' }),
      );
      expect(afterRetry.ref.rev).toBe(2);
      expect(sourceEnvelope(afterRetry.value).paperProcess?.[0]?.state).toBe('ready');

      const source = id('explicit-retry-page');
      const retryId = id('explicit-retry-run');
      const upload = await papers.upload(
        { issuanceId, page: 1, original: 0, purpose: 'teaching', retryId, source: { id: source, rev: 1 as Revision } },
        {
          command: commandId(stableId('man56-cmd', 'explicit-1')), title: '指定场次',
          original: sampleOriginal, deletionWatermark: '0', install: async () => {}, bytes: sampleBytes,
        },
      );
      expect(upload).toMatchObject({ visionStatus: 'pending', retryId, runId: retryId });
      expect(extractPaperProcess).toHaveBeenCalledTimes(2);
      await papers.executePageVision(await queuedVision(db, source), false);
      expect(await papers.retryPageVision(source)).toMatchObject({ visionStatus: 'ready', retryId });
      expect(extractPaperProcess).toHaveBeenCalledTimes(3);
    }, { postgres: false });
  });

  it('issues a paper pinned to the authorized layered extraction through the host read binding', { timeout: 25_000 }, async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const [activity, capture] = await loadStudioTestModules('activity', 'capture');
      const { send } = studioTestCommands(db, [capture], 'man219-paper', 'storage');
      const sourceId = id('layered-source');
      const layeredOriginal = { ...sampleOriginal, blobRef: 'layered-fixture' };
      await send('capture.ingest', 'layered-source', {
        id: sourceId, purpose: ['storage', 'teaching'],
        envelope: {
          kind: 'photo', occurredAt: at, recordedAt: at, retentionPolicy: 'retained', originals: [layeredOriginal],
          unit: { kind: 'capture', title: '分层卷', blocks: [] },
        },
      });
      const clock = (await db.query<{ clock: string }>(
        'SELECT clock::text FROM learners WHERE id=$1', [studioLearner])).rows[0]!.clock;
      const slotId = derivationId(stableId('man219-paper', 'layered-slot'));
      const block = {
        id: 'q1-prompt', parentId: null,
        body: {
          kind: 'capture', layer: 'prompt', itemId: 'q1', status: 'known', text: '1 + 1 = ?',
          crop_ref: { original: 0, page: 1, bbox: [0.1, 0.1, 0.9, 0.9] },
        },
      };
      const extraction = {
        kind: 'value', value: {
          basis: {
            target: { id: sourceId, rev: 1 }, learner: studioLearner, accessEpoch: '0', modelMethod: 'fixture-v1',
          },
          originals: [layeredOriginal], blocks: [block],
        },
      };
      const manifest = {
        version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: clock,
        inputs: [{ kind: 'fact', mode: 'pinned', id: sourceId, rev: 1, accessEpoch: '0' }],
      };
      await db.query(
        `INSERT INTO derivations(learner_id,slot_type,slot_key,id,deriver,scope_keys,value,lifecycle,freshness,gather_tick,effective_tick,manifest)
         VALUES ($1,$2,$3,$4,$5,'{}',$6,'effective','current',$7,$7,$8)`,
        [studioLearner, 'capture.layeredExtraction', sourceId, slotId, 'capture/layered-extraction-v1',
          JSON.stringify(extraction), clock, JSON.stringify(manifest)],
      );
      await db.query(
        `INSERT INTO slot_state(learner_id,slot_type,slot_key,current_id,scope_keys) VALUES ($1,$2,$3,$4,'{}')`,
        [studioLearner, 'capture.layeredExtraction', sourceId, slotId],
      );
      const papers = openCapturePapers(db, capture, activity, createStudioCommandHooks());
      const issued = await papers.issue({
        source: { id: sourceId, rev: 1 }, epoch: '0', layout: { lines: 60, columns: 80 },
        extraction: { derivationId: slotId, sourceRev: 1, modelMethod: 'fixture-v1' },
      });
      expect(issued.title).toBe('分层卷');
      expect(issued.issuanceId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    }, { postgres: false });
  });
});
