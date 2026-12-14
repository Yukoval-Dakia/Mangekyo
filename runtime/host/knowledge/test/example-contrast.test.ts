import { afterEach, expect, it, vi } from 'vitest';
import { factId, readLearnerClock, stableId } from '@mangekyo/kernel/host-api';
import { modelCompetitionDeriver, modelCompetitionType } from '@mangekyo/module-learner/views/model-competition';
import { forecastType } from '@mangekyo/module-learner/views/retention';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { openClassrooms } from '../../classroom-workbook/classroom.ts';
import { mutateFactAccess, seedDerivationSlot, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { studioHost, studioLearner as learner, studioModule } from '../../core/identity.ts';
import { examMisconceptions } from '../organizer.ts';
import { readElasticSediments } from '../textbook-sediments.ts';

const id = (key: string) => factId(stableId('MAN-97', key));
const conceptId = id('concept');
const sessionId = id('session');
const text = '> [!example] 相遇\n> 物体以 $v$ 向左运动。\n> ---step---\n> 取向右为正方向。\n> [!step]\n> 位移为 $-vt$。';
const trap = '速度总是正的';
const check = '关键变形多写一步中间量，交卷前用特殊值或量纲反检。';
const purpose = ['teaching', 'storage'];
const now = new Date(2026, 10, 5, 12);
const noon = now.toISOString();
const page = {
  kind: 'textbook' as const, learner, id: id('page'), rev: 1, accessEpoch: '0', purpose, title: '速度', references: [],
  blocks: ['example', 'other', 'prose'].map(key => ({
    id: key, parentId: null, body: { kind: 'text' as const, text: key === 'prose' ? '普通段落' : text },
  })),
};
const target = [{ conceptId, state: 'fragile' as const }];
const mastery = { example: target, other: [{ ...target[0]!, conceptId: id('other') }], prose: target };

afterEach(() => {
  vi.useRealTimers();
});

it.each(['dominant', 'plausible'])('MAN-97 两个阅读入口只投影当前获准的 %s 旧直觉，阅读不推进事实时钟', async state => {
  await withLearnerDatabase(learner, async db => {
    const host = studioHost(db);
    const rooms = openClassrooms(db, await studioModule('activity'), createStudioCommandHooks());
    const book = (asOf = noon, shield = false) =>
      host.snapshot(tx => readElasticSediments(tx, page, mastery, asOf, new Set(), shield));
    const room = () => rooms.get(id('classroom'));
    const reminder = () => host.snapshot(tx => examMisconceptions(tx, [conceptId], async () => {}));
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      const put = (key: string, type: string, data: unknown) => seedStudioFact(tx, tick, id(key), type, data, purpose);
      await put('session', 'activity.studyTurn', {
        sessionId, parentId: null, caseId: 'companion', model: 'm', baseUrl: 'http://x', answer: '开课',
        classroom: { mode: 'start', evidence: [] },
      });
      await put('classroom', 'activity.classroom', {
        topic: '速度', status: 'active', sessionId, lastTurnId: sessionId, plans: [], steps: [],
        handout: { version: 2, rev: 1, blocks: [
          { id: 'example', kind: 'explanation', title: '速度', markdown: text, conceptId, status: 'presented' },
          { id: 'other', kind: 'explanation', title: '其他', markdown: text, status: 'presented' },
        ] },
      });
      await put('concept', 'content.asset', { kind: 'concept', title: '速度' });
      const sources = ['a', 'b'].map(key => ({ id: id(key), rev: 1, accessEpoch: '0', itemId: 'q' }));
      for (const key of ['a', 'b']) {
        await put(key, 'activity.workbookAttempt', {
          submittedAt: noon, feedback: [{ questionId: 'q', result: 'incorrect' }],
        });
      }
      await put('check', 'activity.interactiveCheck', { conceptIds: [conceptId], outcome: 'incorrect', errorStage: 'execution' });
      await put('cause', 'learner.misconception', {
        conceptId, itemId: id('check'), origin: 'activity.interactiveCheck', source: { id: id('check'), rev: 1, accessEpoch: '0' },
      });
      await seedDerivationSlot(tx, tick, {
        id: id('competition'), slotType: modelCompetitionType, slotKey: conceptId, deriver: modelCompetitionDeriver,
        manifest: { version: 1, learner, purpose: 'teaching', gatherTick: tick, inputs: sources.map(({ id, rev, accessEpoch }) =>
          ({ kind: 'fact', id, rev, accessEpoch, mode: 'following' })) },
        value: {
          state: 'observed', evidence_refs: sources.map(({ id, rev }) => ({ id, rev })),
          camouflage_zone: false, low_load_passes: 0, high_load_passes: 0, relapse_state: 'unknown',
          competing_models: [{ model_id: 'stage:execution', label: trap, sprt_state: state, evidence_count: 2, log_likelihood_ratio: 1 }],
        },
      });
    }));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    expect(await book()).not.toHaveProperty('exampleContrasts');
    expect(await room()).not.toHaveProperty('exampleContrasts');
    const addEvidence = (key: string, result: string, hour: number) => host.lockedTx(tx =>
      tx.withLearnerWrite(tick => seedDerivationSlot(tx, tick, {
        id: id(key), deriver: 'learner/cognition@6.1', slotType: forecastType, slotKey: key,
        manifest: { version: 1, learner, purpose: 'teaching', gatherTick: tick, inputs: [] },
        value: { kind: 'value', value: {
          method: { id: 'cognition', version: '6.1' }, input: { target: { itemId: key }, observations: [{
            submission: { id: id('sub-' + key), rev: 1 }, submittedAt: new Date(2026, 10, 5, hour).toISOString(),
            result, exposure: { kind: 'independent' },
          }] },
        } },
      })));
    await addEvidence('pass', 'correct', 8);
    const clock = await host.snapshot(readLearnerClock);
    const { exampleContrasts } = await book();
    expect(Object.keys(exampleContrasts ?? {})).toEqual(['example']);
    expect(exampleContrasts?.example).toMatchObject({ slipIndex: 2, intuition: trap, check });
    expect((await reminder())[0]?.rule).toBe(`留意「${trap}」这个易错点，${check}`);
    expect(exampleContrasts?.example?.lines).toHaveLength(4);
    expect(exampleContrasts?.example?.lines[2]).toContain(trap);
    expect(exampleContrasts?.example?.lines[3]).toContain('$+vt$');
    expect((await room()).exampleContrasts).toEqual(exampleContrasts);
    expect(JSON.stringify(exampleContrasts)).not.toMatch(/dominant|plausible|model_id|evidence|misconception/);
    expect(await book(noon, true)).not.toHaveProperty('exampleContrasts');
    vi.setSystemTime(new Date(2026, 10, 5, 21, 30));
    expect(await room()).not.toHaveProperty('exampleContrasts');
    expect(await book(new Date().toISOString())).not.toHaveProperty('exampleContrasts');
    vi.setSystemTime(now);
    expect(await host.snapshot(readLearnerClock)).toBe(clock);
    await host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, id('exam'), 'plan.goal', { examDate: '2026-11-07' }, ['storage'])));
    expect(await room()).not.toHaveProperty('exampleContrasts');
    expect(await book()).not.toHaveProperty('exampleContrasts');
    await mutateFactAccess(db, id('exam'), { retract: true });
    expect((await book()).exampleContrasts).toEqual(exampleContrasts);
    await mutateFactAccess(db, conceptId, { purpose: ['storage'] });
    expect(await room()).not.toHaveProperty('exampleContrasts');
    await mutateFactAccess(db, conceptId, { purpose });
    expect((await room()).exampleContrasts).toEqual(exampleContrasts);
    if (state === 'dominant') {
      await addEvidence('loss1', 'incorrect', 9);
      expect((await room()).exampleContrasts).toBeDefined();
      await addEvidence('loss2', 'incorrect', 10);
      expect(await room()).not.toHaveProperty('exampleContrasts');
      expect(await book()).not.toHaveProperty('exampleContrasts');
    } else {
      await mutateFactAccess(db, id('a'), { purpose: ['storage'] });
      expect((await reminder())[0]?.rule).toBe(check);
      expect(await room()).not.toHaveProperty('exampleContrasts');
      expect(await book()).not.toHaveProperty('exampleContrasts');
    }
  }, { postgres: false });
}, 30000);
