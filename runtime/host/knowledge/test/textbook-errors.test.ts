import { expect, it, vi } from 'vitest';
import { openDurableJobs } from '@mangekyo/kernel/host-api';
import { AuthoringError } from '@mangekyo/teaching/authoring-shared';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { mockProviderSettings } from '../../companion/test/fixtures/studio-config.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { studioLearner, studioModule } from '../../core/identity.ts';
import { textbookGenerateHandler } from '../textbook-job.ts';
import { openTextbook } from '../textbook.ts';

it('MAN-325 sanitizes durable generation failures and replayed assist HTTP errors', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const fail = vi.fn(async () => {
      throw new AuthoringError('model_failed', '「双杆」mkx 校验失败：Invalid mkx attribute: <Line stroke>');
    });
    const textbook = openTextbook(db, await studioModule('content'), createStudioCommandHooks(), undefined, undefined, {
      loadProvider: async () => mockProviderSettings({ model: 'test', apiKey: '', baseUrl: 'http://127.0.0.1:3425/v1' }),
      authorTextbook: fail, assistBlock: fail,
    });
    const page = await textbook.create({
      learner: studioLearner, requestId: 'man325-page', clientEditSeq: 1, purpose: ['storage', 'teaching'],
      page: { title: '双杆', blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '两杆的速度差逐渐减小。' } }] },
    });
    const concept = await textbook.linkConcept({
      learner: studioLearner, id: page.id, requestId: 'man325-concept', title: '动量守恒', summary: '两杆组成的系统合外力为零。',
    });
    const jobs = openDurableJobs(db, {
      learner: studioLearner,
      handlers: {
        textbook_generate: textbookGenerateHandler(db, textbook),
      },
    });
    const job = await jobs.start('textbook_generate', { requestId: 'man325-generate', conceptId: concept.id });
    await jobs.executeByExecutionRef(job.executionRef!);
    expect(await jobs.get(job.id)).toMatchObject({
      status: 'failed', error: { status: 502, code: 'model_failed', message: '这一章没能生成，请稍后重试。' },
    });
    const input = { requestId: 'man325-direct', conceptId: concept.id };
    await expect(textbook.generate(input)).rejects.toMatchObject({ status: 502 });
    await expect(textbook.generate(input)).rejects.toMatchObject({ status: 502 });
    expect(fail).toHaveBeenCalledTimes(2);
    const orphanRetry = await jobs.start('textbook_generate', input);
    expect(orphanRetry.requestId).not.toBe(input.requestId);
    await jobs.cancel(orphanRetry.id);
    const next = await jobs.start('textbook_generate', input);
    expect(next.requestId).not.toBe(orphanRetry.requestId);
    expect((await jobs.start('textbook_generate', input)).id).toBe(next.id);
    const { origin, close } = await startStudioHttp(db, { textbook });
    try {
      const api = studioJsonApi(origin, { strict: true });
      const assist = () => api('POST', `/api/textbooks/${page.id}/assist`, {
        requestId: 'man325-assist', blockId: 'b1', action: 'interactive_lab',
      });
      for (const response of [await assist(), await assist()]) {
        expect(response).toMatchObject({ status: 502, body: { code: 'model_failed', error: '这次没能写好这一段，请稍后重试。' } });
        expect(JSON.stringify(response.body)).not.toMatch(/mkx|Invalid|stroke/);
      }
      expect(fail).toHaveBeenCalledTimes(3);
    } finally {
      await close();
    }
  }, { postgres: false });
}, 20_000);
