import { describe, expect, it, vi } from 'vitest';
import { digest } from '../../../../executors/document-extraction/original.ts';
import { commandId, createCommandReadContext, factId, type Revision } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { sourceEnvelope } from '../../../../modules/capture/source.ts';
import type { PaperProcessPage } from '../../../../modules/capture/paper-process.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { openCapturePapers } from '../capture-papers.ts';

const at = '2026-12-01T12:00:00.000Z';
const id = (name: string) => factId(stableId('man56-paper-async', name));
const sampleBytes = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 \x18\x00\x00\x00fake-paper-image', 'binary');
const sampleSha = digest(sampleBytes);
const sampleOriginal = { name: 'page-1.webp', mediaType: 'image/webp' as const, size: sampleBytes.length, sha256: sampleSha };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeReadyProcess(sha256: string): PaperProcessPage {
  return {
    page: 1, sha256, width: 400, height: 300, state: 'ready',
    questions: [{
      index: 1, number: '1', audits: [],
      steps: [{
        text: '2', ink: 'student', trace: 'clear', changesConclusion: false, downstreamResolves: false,
        evidenceCropRef: { sha256, page: 1, bbox: [10, 10, 80, 80] },
      }],
    }],
  };
}

async function seedIssuedPaper(db: Parameters<typeof openCapturePapers>[0]) {
  const [activity, capture] = await loadStudioTestModules('activity', 'capture');
  const { send } = studioTestCommands(db, [activity, capture], 'man56-paper', 'storage');
  const paper = id('workbook');
  await send('activity.saveWorkbookPaper', 'workbook', {
    id: paper,
    data: {
      title: '异步拍回试卷', materialId: null, savedAt: at,
      questions: [{ id: 'q1', kind: 'numeric', prompt: '1 + 1 = ?', answer: 2, tolerance: 0, unit: null }],
    },
  });
  const issued = await send('capture.issuePaper', 'issue', {
    source: { id: paper, rev: 1 }, epoch: '0', layout: { lines: 60, columns: 80 },
  });
  return { activity, capture, issuanceId: issued.wrote[0]!.id };
}

describe('non-blocking paper capture upload with retryId and single-page retry', () => {
  it('persists original immediately, returns retryId + pending status, survives HTTP close, and updates rev 2 asynchronously', { timeout: 25_000 }, async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const { activity, capture, issuanceId } = await seedIssuedPaper(db);
      const visionGate = deferred<PaperProcessPage | undefined>();
      const extractPaperProcess = vi.fn(async () => visionGate.promise);
      const papers = openCapturePapers(db, capture, activity, createStudioCommandHooks(), {
        resolveVisionConfig: async () => ({ baseUrl: 'http://mock.vision', model: 'vision-test' }),
        extractPaperProcess,
      });

      const sourceId = id('async-src-1');
      const httpAbort = new AbortController();
      const install = vi.fn(async () => {});
      const receipt = await papers.upload(
        { issuanceId, page: 1, original: 0, purpose: 'teaching', source: { id: sourceId, rev: 1 as Revision } },
        {
          command: commandId(stableId('man56-cmd', 'async-1')), title: '第一页',
          original: sampleOriginal, deletionWatermark: '0', install, bytes: sampleBytes, signal: httpAbort.signal,
        },
      );

      // Upload returns immediately while Vision is still pending!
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

      // Now Vision resolves in background
      visionGate.resolve(makeReadyProcess(sampleSha));
      await papers.waitForPendingVision(sourceId);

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

  it('supports single-page retryPageVision after a failed Vision pass and syncVision compatibility mode', { timeout: 25_000 }, async () => {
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
        extractPaperProcess,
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
      await papers.waitForPendingVision(failedSource);

      // Single-page retry recovers rev 2 with ready process
      const retried = await papers.retryPageVision(failedSource, { bytes: sampleBytes, syncVision: true });
      expect(retried).toMatchObject({ sourceId: failedSource, page: 1, visionStatus: 'ready' });
      expect(retried.retryId).toBe(first.retryId);
      const afterRetry = await db.snapshot({ learner: studioLearner }, tx =>
        createCommandReadContext(tx, 'storage').fact(failedSource, { mode: 'following' }),
      );
      expect(afterRetry.ref.rev).toBe(2);
      expect(sourceEnvelope(afterRetry.value).paperProcess?.[0]?.state).toBe('ready');

      // Sync compatibility mode with explicit retryId awaits Vision inline
      const syncSource = id('sync-src-1');
      const explicitRetryId = id('explicit-retry-run');
      const synced = await papers.upload(
        { issuanceId, page: 1, original: 0, purpose: 'teaching', retryId: explicitRetryId, source: { id: syncSource, rev: 1 as Revision } },
        {
          command: commandId(stableId('man56-cmd', 'sync-1')), title: '同步兼容页',
          original: sampleOriginal, deletionWatermark: '0', install: async () => {}, bytes: sampleBytes, syncVision: true,
        },
      );
      expect(synced.visionStatus).toBe('ready');
      expect(synced.retryId).toBe(explicitRetryId);
      expect(synced.runId).toBe(explicitRetryId);
    }, { postgres: false });
  });
});
