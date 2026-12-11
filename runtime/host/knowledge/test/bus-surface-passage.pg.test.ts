import pg from 'pg';
import { factId, type Revision } from '@mangekyo/kernel/host-api';
import { expect, vi } from 'vitest';
import { openLibrary } from '../../classroom-workbook/library.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId } from '../../core/identity.ts';
import { encodePassageRef } from '../bus-surface.ts';

studioPgTest('passage routes preserve overlapping offsets, pinned text and purpose boundaries', async db => {
  const [capture, content, plan, learner] = await loadStudioTestModules('capture', 'content', 'plan', 'learner');
  const library = openLibrary(db, capture, content, plan, learner);
  const { send } = studioTestCommands(db, [content], 'man220-passage', 'storage');
  const id = stableId('man220-passage', 'textbook');
  await send('content.createTextbookPage', 'create', {
    id, clientEditSeq: 0, purpose: ['storage', 'teaching'],
    page: { title: '旧版本教材', blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: 'ababa!' } }] },
  });
  const saved = await library.capture({ requestId: 'man220-own', title: '仅保存', text: 'ababa!' }, '0');
  const http = await startStudioHttp(db, {}, { library });
  const api = studioJsonApi<{ ref: string }>(http.origin, { strict: true });
  const issue = (input: Record<string, unknown>) => api('POST', '/api/bus/citations/issue', input);
  const own = (input: Record<string, unknown>) => api('POST', '/api/bus/own-anchors', input);
  const resolve = (ref: string, route = 'resolve') => api('GET', `/api/bus/${route}?${new URLSearchParams({ ref })}`);
  const offsets = { start: 2, end: 5, quote: 'aba' };
  const target = { id, rev: 1, blockId: 'b1', ...offsets };
  try {
    expect(await issue({ id, quote: 'aba', occurrenceIndex: 1 })).toMatchObject({ status: 422 });
    expect(await issue({ ...target, blockId: 'missing' })).toMatchObject({ status: 422 });
    const issued = await issue(target);
    expect(issued).toMatchObject({ status: 201, body: { rev: 1, anchor: { blockId: 'b1', start: 2, end: 5, occurrenceIndex: 0 } } });

    await send('content.reviseTextbookPage', 'rewrite', {
      id, expectedRev: 1, clientEditSeq: 1,
      edits: [{ kind: 'rewrite', blockId: 'b1', body: { kind: 'text', text: 'new version' } }],
    });
    const ref = issued.body.ref;
    expect(await issue(target)).toEqual(issued);
    expect(await resolve(ref)).toMatchObject({ status: 200, body: {
      hidden: false, kind: 'textbook', rev: 2, pinnedRev: 1,
      passage: { ref, blockId: 'b1', ...offsets, prefix: 'ab', suffix: '!', staleRevision: true, latestRev: 2 },
    } });
    await send('content.setTextbookTeaching', 'revoke', { id, expectedRev: 2, enabled: false });
    const queries = vi.spyOn(pg.Client.prototype, 'query');
    try {
      const revoked = await resolve(ref);
      expect(revoked.status).toBe(200);
      expect(revoked.body).toEqual({ hidden: true, reason: 'revoked' });
      const revisions = await Promise.all(queries.mock.calls.flatMap(([sql], index) =>
        typeof sql === 'string' && sql.includes('AS revision_purpose') ? [queries.mock.results[index]!.value] : [],
      )) as pg.QueryResult<{ data: unknown }>[];
      expect(revisions.map(result => result.rows.map(row => row.data))).toEqual([[null]]);
    } finally {
      queries.mockRestore();
    }

    expect(await own({ id: saved.id, ...offsets, granularity: 'page', page: 1 })).toMatchObject({ status: 422 });
    const absentPage = 'own:' + encodePassageRef({ v: 1, id: factId(saved.id), rev: 1 as Revision, g: 'page', p: 1 });
    const missingPage = await resolve(absentPage, 'own-anchors');
    expect(missingPage.status).toBe(200);
    expect(missingPage.body).toEqual({ hidden: true, reason: 'not_found' });
    expect(await own({ id: saved.id, start: 2, end: 5 })).toMatchObject({ status: 422 });
    const privateRef = await own({ id: saved.id, ...offsets });
    expect(privateRef.status).toBe(201);
    expect(await resolve(privateRef.body.ref, 'own-anchors')).toMatchObject({ status: 200, body: {
      hidden: false, pinnedRev: 1, passage: { ...offsets, prefix: 'ab', suffix: '!' },
    } });
    expect(await resolve(privateRef.body.ref)).toMatchObject({ status: 200, body: { hidden: true, reason: 'not_found' } });
  } finally {
    await http.close();
  }
});
