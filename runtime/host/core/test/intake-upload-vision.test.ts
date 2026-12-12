import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { expect, it, vi } from 'vitest';
import { acknowledgeStartedWork, relayPending, type WorkRef } from '../../../../kernel/src/work/index.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { intakePng, uploadForm } from '../../companion/test/fixtures/studio-http.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { studioLearner } from '../identity.ts';
import { openVisionIntakeWork, visionIntakeRoute } from '../intake-vision.ts';
import { handleIntakeRequest, openIntake } from '../intake.ts';

it('queues a multipart upload with its watermark and preserves each local fallback on replay', { timeout: 15_000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    const config = openStudioTestConfig('intake-upload-vision-', {}, { intake: true });
    const socket = new Socket();
    try {
      const [capture, content] = await loadStudioTestModules('capture', 'content');
      const intake = openIntake(db, capture, content);
      const capturePages = vi.spyOn(intake, 'capturePages');
      const form = uploadForm({ requestId: 'offline-upload', deletionWatermark: '0', purposePreset: 'learning' },
        ['a.png', 'b.png'].map(filename => ({ filename, content: new Uint8Array(intakePng), mediaType: 'image/png' })));
      const body = new Response(form);
      const request = new IncomingMessage(socket);
      request.headers['content-type'] = body.headers.get('content-type')!;
      request.push(Buffer.from(await body.arrayBuffer()));
      request.push(null);
      const response = new ServerResponse(request);
      expect(await handleIntakeRequest(intake, request, response, '/api/intake', 'POST')).toBe(true);
      expect(response.statusCode).toBe(202);
      expect(response.getHeader('X-Deletion-Watermark')).toBe('0');
      const { id } = await capturePages.mock.results[0]!.value;
      let work: WorkRef | undefined;
      await relayPending(db, async (_, intent) => {
        work = await acknowledgeStartedWork(db, intent, visionIntakeRoute) ?? undefined;
      }, visionIntakeRoute);
      if (!work) throw new Error('missing vision work');
      const worker = openVisionIntakeWork(db, intake, {
        resolveVisionConfig: () => null,
        fallbackExtractLocal: async () => ({
          status: 'ok', method: 'vision', text: '已识别', error: null, warnings: [], pages: 1, truncated: false, characterCount: 3,
        }),
      });
      await worker.execute(work);
      await worker.execute(work, true);
      expect((await intake.metadata(id)).extraction.pageExtractions).toMatchObject([
        { page: 1, status: 'fallback', text: '已识别' }, { page: 2, status: 'fallback', text: '已识别' },
      ]);
    } finally {
      socket.destroy();
      config.close();
    }
  }, { postgres: false }));
