import { expect, it } from 'vitest';
import { listWorkRows } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { intakePng } from '../../companion/test/fixtures/studio-http.ts';
import { studioLearner } from '../identity.ts';
import { visionIntakeRoute } from '../intake-vision.ts';
import { openIntake } from '../intake.ts';

it('shares one capture across single-file and page replay while binding purpose, order and extraction', { timeout: 15_000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    const config = openStudioTestConfig('intake-replay-', {}, { intake: true });
    try {
      const [capture, content] = await loadStudioTestModules('capture', 'content');
      const intake = openIntake(db, capture, content);
      const input = { requestId: 'capture-01', purposePreset: 'learning', title: '试卷', learnerNote: '复查' };
      const photo = { filename: 'first.png', bytes: Buffer.from(intakePng) };
      const single = await intake.capture({ ...input, ...photo });
      expect(single).toMatchObject({ created: true, requestedExtraction: 'vision_llm' });
      expect(single).not.toHaveProperty('originals');
      await expect(intake.capturePages({ ...input, pages: [photo] })).resolves.toMatchObject({ created: false });
      await expect(intake.capture({ ...input, ...photo, extraction: 'local' })).rejects.toMatchObject({ status: 409 });
      const pages = [photo, { ...photo, filename: 'second.png' }];
      const multi = { ...input, pages, requestId: 'capture-02' };
      await expect(intake.capturePages(multi)).resolves.toMatchObject({
        created: true, requestedExtraction: 'vision_llm', originals: [{ page: 1 }, { page: 2 }],
        pageExtractions: [{ page: 1, status: 'pending' }, { page: 2, status: 'pending' }],
      });
      await expect(intake.capturePages({ ...multi, pages: pages.toReversed() })).rejects.toMatchObject({ status: 409 });
      await expect(intake.capturePages({ ...multi, extraction: 'mineru' })).rejects.toMatchObject({ status: 400 });
      const saved = { ...multi, purposePreset: 'save_only', requestId: 'capture-03' };
      await expect(intake.capturePages(saved)).resolves.toMatchObject({ created: true, purposePreset: 'save_only' });
      await expect(intake.capturePages({ ...saved, purposePreset: 'learning' })).rejects.toMatchObject({ status: 409 });
      const pending = await db.snapshot({ learner: studioLearner }, tx => listWorkRows(tx, { ...visionIntakeRoute, states: ['ready'] }));
      expect(pending).toHaveLength(2);
    } finally {
      config.close();
    }
  }, { postgres: false }));
