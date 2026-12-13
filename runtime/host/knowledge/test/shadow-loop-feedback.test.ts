import { expect, it, vi } from 'vitest';
import { factId, parseManifest, type AssembleLearnerContextInput } from '@mangekyo/kernel/host-api';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { carePauseScope } from '@mangekyo/module-companion/views/care-pause';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
import { createPythonDeriverHost } from '@mangekyo/python-deriver';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { mountArtifact, openShadowAudio } from '../../classroom-workbook/presentation-store.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { purpose, slotType, stableId, studioLearner } from '../../core/identity.ts';
import { openTransparency } from '../../research/transparency.ts';
import { createLearnerContextAssembler } from '../learner-context.ts';
import { openOrganizer } from '../organizer.ts';
import { openTextbook } from '../textbook.ts';

const sentence = 'The river is cold.';
const dayMs = 86_400_000;

it('MAN-164 同一次自评可溯源、按时回温、连续三次收薄，并服从同伴记忆授权', { timeout: 45_000 }, async () => {
  const python = createPythonDeriverHost();
  const derive = vi.fn(python.derive);
  try {
    await withLearnerDatabase(studioLearner, async db => {
      const [activity, content, plan] = await loadStudioTestModules('activity', 'content', 'plan');
      const hooks = createStudioCommandHooks();
      const concept = factId(stableId('man-164', 'concept'));
      const session = factId(stableId('man-164', 'session'));
      const manifest = await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
        await seedStudioFact(tx, tick, concept, assetType, {
          kind: 'concept', title: '句中停顿',
          blocks: [{ id: 'intro', parentId: null, body: { kind: 'text', text: '分句之间可以停顿。' } }],
        }, ['storage', 'teaching']);
        await seedStudioFact(tx, tick, session, 'activity.studyTurn', {
          caseId: 'companion', model: 'm', baseUrl: 'http://x', sessionId: session, parentId: null, answer: '跟读一句',
        });
        await tx.insert('slot_state', { learner_id: studioLearner, slot_type: slotType, slot_key: session, scope_keys: '{}' });
        return parseManifest({
          version: 1, learner: studioLearner, purpose, gatherTick: tick,
          inputs: [{ kind: 'fact', id: concept, rev: 1, accessEpoch: '0', mode: 'pinned' }],
        });
      }));
      const mounted = await mountArtifact(db, session, 1, { view: {
        version: 1, id: 'shadow', revision: 'r1', title: '跟读', fallback: sentence,
        sections: [{ id: 's', title: '示范', layout: 'stack', nodes: [{ kind: 'shadow', id: 'line', label: sentence }] }],
      } }, async () => manifest);
      expect(mounted).toMatchObject({ state: 'done' });
      const { mountId } = mounted as { mountId: string };
      const shadow = openShadowAudio(db, [activity], hooks);
      let now = new Date().toISOString();
      const organizer = openOrganizer(db, activity, plan, hooks, undefined, undefined, () => now, python);
      const transparency = openTransparency(db, { python: { derive }, backtrace: () => async () => null });
      const textbook = openTextbook(db, content, hooks);
      const page = await textbook.create({
        learner: studioLearner, requestId: 'man-164-textbook', clientEditSeq: 1, purpose: ['storage', 'teaching'],
        page: { title: '跟读摘句', blocks: [{ id: 'line', parentId: null, body: { kind: 'text', text: sentence } }] },
      });
      const { origin, close } = await startStudioHttp(db, { organizer, transparency, textbook, routePacks: [shadow.routes] });
      const api = studioJsonApi<{
        shadowWarmup?: { href: string };
        observation: { id: string; rev: number; selfAssessment: { recordedAt: string; consecutiveCorrect: number } };
      }>(origin, { strict: true });
      const save = (requestId: string, rating: 'correct' | 'needs_work') =>
        api('POST', '/api/activities/shadow-observations', { requestId, mountId, nodeId: 'line', rating });
      const today = async () => {
        const response = await api('GET', '/api/today?timeZone=UTC');
        expect(response.status, JSON.stringify(response.body)).toBe(200);
        return response.body.shadowWarmup;
      };
      const reading = () => api('GET', `/api/textbooks/${page.id}`);
      const cite = (
        recipientCheck = async () => true, purposeMask: AssembleLearnerContextInput['purposeMask'] = [purpose],
      ) =>
        db.snapshot({ learner: studioLearner }, tx => createLearnerContextAssembler(tx, {
          externalCheck: async () => {},
        }).assemble({
          surface: 'copilot', privacyProfile: 'standard', purposeMask, now, timeZone: 'UTC', recipientCheck, query: '我上次跟读怎样？',
        }));
      try {
        expect(await today()).toBeUndefined();
        const needsWork = await save('man-164-shaky', 'needs_work');
        expect(needsWork.status).toBe(201);
        expect(needsWork.body).not.toHaveProperty('difference');
        const markedAt = Date.parse(needsWork.body.observation.selfAssessment.recordedAt);
        now = new Date(markedAt + dayMs - 1).toISOString();
        expect(await today()).toBeUndefined();
        now = new Date(markedAt + dayMs).toISOString();
        expect(await today()).toEqual({ href: `/companion?session=${session}#shadow-${mountId}-line` });
        expect((await cite()).blocks.find(block => block.id === 'B7')?.items).toEqual(expect.arrayContaining([
          expect.objectContaining({ text: expect.stringContaining('自评「还差口气」') }),
        ]));
        expect((await cite(async () => false)).witnesses).toEqual([]);
        expect((await cite(undefined, ['storage'])).witnesses).toEqual([]);

        for (const index of [1, 2, 3]) {
          const requestId = `man-164-correct-${index}`;
          const result = await save(requestId, 'correct');
          expect(result.body.observation.selfAssessment.consecutiveCorrect).toEqual(index);
          if (index === 2) {
            expect((await save(requestId, 'correct')).body.observation.rev).toBe(result.body.observation.rev);
            expect(await reading()).toMatchObject({ body: { elastic: { blocks: [{ depth: 'expanded' }] } } });
          }
        }
        expect(await today()).toBeUndefined();
        expect(await reading()).toMatchObject({
          body: { elastic: { recommendedZoom: 1, blocks: [{ depth: 'collapsed', collapsedInvariantLine: sentence }] } },
        });
        const overview = await api('GET', '/api/memory/overview');
        expect(overview).toMatchObject({
          status: 200, body: {
            shadowSources: [{ label: '跟读自评', sentence, rating: '这句我读对了' }], beliefState: { [concept]: 'unknown' },
            conceptProfiles: expect.arrayContaining([expect.objectContaining({ conceptId: concept, independentCount: 0 })]),
          },
        });
        expect(await api('GET', '/api/knowledge/graph')).toMatchObject({
          body: { nodes: expect.arrayContaining([
            expect.objectContaining({ id: concept, mastery: expect.objectContaining({ status: 'unknown', independentCount: 0 }) }),
          ]) },
        });
        expect(derive).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
          events: [expect.objectContaining({
            concept_ids: [concept], help_level: 'hinted', method: 'shadow_self_assessment', outcome: 'correct',
          })],
        }));

        const again = await save('man-164-shaky-again', 'needs_work');
        expect(again.body.observation.selfAssessment.consecutiveCorrect).toBe(0);
        expect(await reading()).toMatchObject({ body: { elastic: { blocks: [{ depth: 'expanded' }] } } });
        const observationId = again.body.observation.id;
        const pausedThrough = new Date(Date.parse(now) + 60_000).toISOString();
        await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
          seedStudioFact(tx, tick, stableId('care-pause', studioLearner), 'companion.carePause',
            { active: true, scope: carePauseScope, expiresAt: pausedThrough }, ['storage']),
        ));
        expect((await cite()).witnesses.find(w => w.id === observationId)).toBeUndefined();
        now = pausedThrough;
        expect((await cite()).witnesses.find(w => w.id === observationId)).toBeDefined();
        await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
          seedStudioFact(tx, tick, stableId('man-164', 'hold'), memoryHoldType, { target: observationId, held: true }, ['storage']),
        ));
        expect((await cite()).witnesses.find(w => w.id === observationId)).toBeUndefined();
        expect(await today()).toBeUndefined();
      } finally { await close(); }
    }, { postgres: Boolean(testDatabaseUrl) });
  } finally { await python.close(); }
});
