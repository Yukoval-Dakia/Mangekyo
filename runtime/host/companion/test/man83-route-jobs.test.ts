import { parseSseText } from '@mangekyo/kernel';
import { openDurableJobs } from '@mangekyo/kernel/host-api';
import { expect, it, vi } from 'vitest';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { studioLearner } from '../../core/identity.ts';
import { parseAuthorRequest } from '../../knowledge/iqdb.ts';
import { parseTextbookGenerateRequest } from '../../knowledge/textbook.ts';
import type { openKnowledgeMaintenance } from '../../research/research-maintenance.ts';
import { jsonBody, startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';

type DurableJobRecord = Awaited<ReturnType<ReturnType<typeof openDurableJobs>['start']>>;

it('queues the three long requests before work starts and publishes their receipts through the job API', { timeout: 20_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const run = vi.fn(async () => ({ ran: true }));
    const jobs = openDurableJobs(db, {
      learner: studioLearner,
      handlers: {
        textbook_generate: { prepare: async input => ({ requestId: parseTextbookGenerateRequest(input).requestId, input }), run },
        iqdb_author: { prepare: async input => ({ requestId: parseAuthorRequest(input).requestId, input }), run },
        research_maintenance: { run },
      },
    });
    const maintenance = { run: vi.fn() } as unknown as ReturnType<typeof openKnowledgeMaintenance>;
    const { origin, close } = await startStudioHttp(db, { jobs, maintenance });
    const api = studioJsonApi<{ job: DurableJobRecord; code?: string; field?: string }>(origin, { strict: true });
    try {
      expect(await api('POST', '/api/textbooks/generate', { requestId: 'generate-invalid', conceptIds: ['invalid'] }))
        .toMatchObject({ status: 400, body: { code: 'invalid_field', field: 'conceptIds.0' } });
      expect(await api('POST', '/api/iqdb/author', { requestId: 'author-invalid' }))
        .toMatchObject({ status: 400, body: { error: '出题模式无效。', code: 'missing_field', field: 'mode' } });

      const requestId = 'man83-job-001';
      const started: DurableJobRecord[] = [];
      for (const [path, kind, input] of [
        ['/api/textbooks/generate', 'textbook_generate', { topic: '代数' }],
        ['/api/iqdb/author', 'iqdb_author', { mode: 'concept_gap' }],
        ['/api/research/maintenance/run?automatic=1', 'research_maintenance', {}],
      ] as const) {
        const response = await fetch(origin + path, {
          method: 'POST', ...jsonBody({ requestId, ...input }), signal: AbortSignal.timeout(3_000),
        });
        expect(response.status).toBe(202);
        const { job } = await response.json() as { job: DurableJobRecord };
        expect(job).toMatchObject({ kind, requestId, status: 'running' });
        expect(await api('POST', path, { requestId, ...input })).toMatchObject({ status: 202, body: { job: { id: job.id } } });
        started.push(job);
      }
      const path = '/api/research/maintenance/run';
      expect(await api('POST', path, { retryBootstrap: 'true' })).toMatchObject({ status: 400 });
      expect(await api('POST', path + '?automatic=1', { retryBootstrap: true })).toMatchObject({ status: 400 });
      const retry = await api('POST', path, { requestId: 'man278-retry', retryBootstrap: true });
      expect(retry).toMatchObject({ status: 202, body: { job: { kind: 'research_maintenance', requestId: 'man278-retry' } } });
      expect((await jobs.get(retry.body.job.id))?.input).toMatchObject({ force: false, retryBootstrap: true });
      expect(run).not.toHaveBeenCalled();
      expect(maintenance.run).not.toHaveBeenCalled();

      for (const job of started) {
        await jobs.executeJob(job.id);
        expect(await api('GET', `/api/jobs/${job.id}`)).toMatchObject({ body: { job: { status: 'done', result: { ran: true } } } });
      }
      expect(run.mock.calls).toHaveLength(3);
      const events = await fetch(`${origin}/api/jobs/${started[0]!.id}/events`, { signal: AbortSignal.timeout(3_000) });
      expect(parseSseText(await events.text())).toContainEqual(expect.objectContaining({ event: 'done', data: '{"ran":true}' }));
    } finally {
      jobs.stop();
      await close();
    }
  }, { postgres: false });
});

it('rejects reads and offline writes to the retired starter route', { timeout: 20_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const { origin, close } = await startStudioHttp(db, {});
    const api = studioJsonApi(origin, { strict: true });
    try {
      const path = '/api/practice/riding';
      expect((await api('GET', path)).status).toBe(404);
      expect((await api('POST', path, { requestId: 'retired-001' })).status).toBe(404);
      expect((await api('GET', '/api/cases')).status).toBe(404);
    } finally {
      await close();
    }
  }, { postgres: false });
});
