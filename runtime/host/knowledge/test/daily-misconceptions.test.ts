import { expect, it, vi } from 'vitest';
import { factId, stableId } from '@mangekyo/kernel/host-api';
import { planTodayDeriver } from '@mangekyo/module-plan/views/today';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { mutateFactAccess, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { loadedDeriver, studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { openOrganizer } from '../organizer.ts';

const id = (key: string) => factId(stableId('MAN-343', key));
const purpose = ['storage', 'teaching'];
const params = new URLSearchParams({ timeZone: 'UTC' });

it('MAN-343 日常串讲和口袋卡按 C5 事实回填概念，撤权后只保留规则，暂停或暂缓后移除错因', () =>
  withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    const conceptId = id('momentum');
    const check = id('check');
    const cause = id('cause');
    const title = '动量守恒';
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, conceptId, 'content.asset', { kind: 'concept', title, blocks: [] }, purpose);
      await seedStudioFact(tx, tick, check, 'activity.interactiveCheck', {
        conceptIds: [conceptId], outcome: 'incorrect', errorStage: 'modeling',
      }, purpose);
      await seedStudioFact(tx, tick, cause, 'learner.misconception', {
        conceptId, itemId: check, origin: 'activity.interactiveCheck', source: { id: check, rev: 1, accessEpoch: '0' },
      }, purpose);
    }));
    let paused = false;
    const plan = await studioModule('plan');
    const api = openOrganizer(db, await studioModule('activity'), plan, undefined, { paused: async () => paused });
    const derive = vi.spyOn(loadedDeriver(plan, `${planTodayDeriver}@1`, 'plan.today'), 'derive');
    try {
      await api.today(params);
      expect(derive.mock.calls[0]?.[0]).toMatchObject({
        c5Signals: { mistakeCrystals: [{ factId: cause, conceptTitle: title }] },
      });
    } finally {
      derive.mockRestore();
    }
    async function read() {
      const audio = await api.commuteAudio(params);
      const { data } = await api.pocketCheatsheet(params);
      return { audio, data, segment: audio.segments.find(s => s.sourceFactId), cards: data.panels[0].items };
    }
    const daily = await read();
    expect(daily.segment).toMatchObject({
      sourceFactId: cause, title: '错因串讲 · 动量守恒', retrievalCue: { promptText: expect.stringContaining(title), pauseSec: 4 },
    });
    expect(daily.cards).toMatchObject([{ id: cause, title, tag: '错因结晶' }]);

    await mutateFactAccess(db, conceptId, { purpose: ['storage'], bumpEpoch: true });
    const privateConcept = await read();
    expect(JSON.stringify(privateConcept)).not.toContain(title);
    expect(privateConcept.segment).toMatchObject({ sourceFactId: cause, title: '错因串讲 1' });
    expect(privateConcept.cards).toMatchObject([{ id: cause, title: '错因 #1', detail: daily.cards[0]!.detail }]);

    await mutateFactAccess(db, conceptId, { purpose, bumpEpoch: true });
    paused = true;
    expect(await read()).toMatchObject({ segment: undefined, cards: [] });
    paused = false;
    await host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, id('hold'), 'companion.memoryHold', { target: conceptId, held: true }, ['storage'])));
    const held = await read();
    expect(held).toMatchObject({ segment: undefined, cards: [] });
    expect(JSON.stringify(held)).not.toContain(title);
  }, { postgres: false }), 30000);

it('MAN-343 旧结晶与旧断言各自保留具体错因，暂缓旧断言后同概念退出，C5 暂停时清空其余错因', () =>
  withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    const api = openOrganizer(db, await studioModule('activity'), await studioModule('plan'));
    const attempts = ['first', 'second', 'third'].map(id);
    const crystal = id('crystal');
    const assertion = id('assertion');
    const rule = '先判断合外力是否为零。';
    const text = '先标出电压表的两个接线点。';
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, id('momentum'), 'content.asset', { kind: 'concept', title: '动量守恒', blocks: [] }, purpose);
      await seedStudioFact(tx, tick, id('voltage'), 'content.asset', { kind: 'concept', title: '并联电路', blocks: [] }, purpose);
      for (const attempt of attempts) {
        await seedStudioFact(tx, tick, attempt, 'activity.workbookAttempt', {
          paperId: id('paper'), submittedAt: new Date().toISOString(), feedback: [{ questionId: 'q', result: 'incorrect' }],
        }, purpose);
      }
      await seedStudioFact(tx, tick, crystal, 'companion.mistakeCrystal', {
        conceptId: id('momentum'), patternKey: 'external-force', rule,
        sourceRefs: attempts.map(id => ({ id, rev: 1, accessEpoch: '0', itemId: 'q' })),
      }, purpose);
      await seedStudioFact(tx, tick, assertion, 'companion.memoryAssertion', {
        kind: 'misconception', scope: { kind: 'object', object: id('voltage') }, text,
        evidence_refs: [{ id: attempts[0], rev: 1, accessEpoch: '0', direction: 'support', anchor: 'q' }],
      }, purpose);
    }));
    const cards = async () => (await api.pocketCheatsheet(params)).data.panels[0].items;
    const audio = async () => (await api.commuteAudio(params)).segments.filter(s => s.sourceFactId);
    expect(await cards()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: crystal, title: '动量守恒', detail: rule }),
      expect.objectContaining({ id: assertion, title: '并联电路', detail: text }),
    ]));
    expect((await audio()).map(s => s.title).sort()).toEqual(['错因串讲 · 动量守恒', '错因串讲 · 并联电路']);

    await host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, id('hold-assertion'), 'companion.memoryHold', { target: assertion, held: true }, ['storage'])));
    expect(JSON.stringify(await api.pocketCheatsheet(params))).not.toContain('并联电路');
    expect(JSON.stringify(await api.commuteAudio(params))).not.toContain('并联电路');
    expect(await cards()).toMatchObject([{ id: crystal, title: '动量守恒' }]);
    await host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, id('pause'), 'companion.carePause', { active: true }, purpose)));
    expect(await audio()).toEqual([]);
    expect(await cards()).toEqual([]);
  }, { postgres: false }), 30000);
