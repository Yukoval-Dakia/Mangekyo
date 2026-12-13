import { expect, it } from 'vitest';
import { factId } from '@mangekyo/kernel/host-api';
import { createPythonDeriverHost } from '../../../../executors/python-deriver/host.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { openTransparency } from '../transparency.ts';

type Transparency = ReturnType<typeof openTransparency>;
type Overview = Awaited<ReturnType<Transparency['memoryOverview']>>;
type Graph = Awaited<ReturnType<Transparency['knowledgeGraph']>>;

it('MAN-244 学情与图谱透出 cognition@6.1 的参数适配状态', { timeout: 30_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const [activity, content] = await loadStudioTestModules('activity', 'content');
    const { send } = studioTestCommands(db, [activity!, content!], 'man244', 'teaching');
    const noteId = factId(stableId('man244', 'note'));
    const conceptId = factId(stableId('man244', 'concept'));
    await send('activity.saveWorkspaceEntry', 'note', {
      id: noteId, entry: { kind: 'page', title: '整数笔记', body: '加法', tags: [], links: [] }, basis: [],
    });
    await send('content.createKnowledgeEntity', 'concept', {
      id: conceptId, purpose: 'teaching',
      entity: { kind: 'concept', canonicalName: '整数加法', aliases: [], merged_into: null },
      resolution: {
        decision: 'no-match', reason: '新概念', candidates: [],
        sourceUses: [{ id: noteId, rev: 1, accessEpoch: '0' }],
      },
    });
    let carePaused = false;
    const python = createPythonDeriverHost();
    try {
      const transparency = openTransparency(db, { python, backtrace: () => async () => null }, studioLearner, {
        carePaused: async () => carePaused,
      });
      const { origin, close } = await startStudioHttp(db, { workbook: openWorkbook(db, activity!), transparency });
      const api = studioJsonApi<{ id: string; permit: string }>(origin, { strict: true });
      const readOverview = studioJsonApi<Overview>(origin, { strict: true });
      const readGraph = studioJsonApi<Graph>(origin, { strict: true });
      try {
        for (const [size, fitStatus] of [[1, 'prior_locked'], [7, 'intercept_adapted']] as const) {
          const questions = Array.from({ length: size }, (_, i) => ({
            id: `q${i + 1}`, kind: 'exact', prompt: `${size} + ${i} = ?`, answers: [String(size + i)], conceptIds: [conceptId],
          }));
          const saved = await api('POST', '/api/papers', { requestId: `man244-paper-${size}`, title: '加法练习', questions });
          expect(saved.status, JSON.stringify(saved.body)).toBe(201);
          const paper = { id: saved.body.id, rev: 1 };
          const presentation = { kind: 'question', paper, items: questions.map(q => q.id) };
          const path = `/api/papers/${paper.id}`;
          const permit = await api('POST', `${path}/presentation`, { ...presentation, phase: 'permit' });
          expect(permit.status, JSON.stringify(permit.body)).toBe(200);
          const displayed = await api('POST', `${path}/presentation`, {
            ...presentation, phase: 'displayed', permit: permit.body.permit,
          });
          expect(displayed.status, JSON.stringify(displayed.body)).toBe(200);
          const submitted = await api('POST', `${path}/attempts`, {
            requestId: `man244-attempt-${size}`, answers: Object.fromEntries(questions.map(q => [q.id, q.answers[0]])),
          });
          expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);

          const overview = await readOverview('GET', '/api/memory/overview');
          expect(overview.status).toBe(200);
          expect(overview.body.conceptProfiles.find(profile => profile.conceptId === conceptId)).toMatchObject({
            stabilityDays: expect.any(Number), fitStatus,
          });
          const graph = await readGraph('GET', '/api/knowledge/graph');
          expect(graph.status).toBe(200);
          expect(graph.body.nodes.find(node => node.id === conceptId)?.mastery).toMatchObject({
            retrievability: expect.any(Number), fitStatus,
          });
        }

        carePaused = true;
        const paused = await readOverview('GET', '/api/memory/overview');
        expect(paused.body).toMatchObject({ carePaused: true, calmShieldActive: false });

        carePaused = false;
        await studioHost(db).lockedTx(tx => tx.withLearnerWrite(tick =>
          seedStudioFact(tx, tick, factId(stableId('man244', 'campaign')), 'plan.campaignArc',
            { manualOverride: 'shield' }, ['storage'])));
        const shielded = await readOverview('GET', '/api/memory/overview');
        expect(shielded.body).toMatchObject({ carePaused: false, calmShieldActive: true });
      } finally {
        await close();
      }
    } finally {
      await python.close();
    }
  }, { postgres: Boolean(testDatabaseUrl) });
});
