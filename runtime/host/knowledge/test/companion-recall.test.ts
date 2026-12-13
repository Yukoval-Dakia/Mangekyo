import { expect, it } from 'vitest';
import { factId } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { openMemoryManagement } from '../../companion/memory-management.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { mutateFactAccess, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { createRecallTimeHorizon, permitsCompanionRecall } from '../companion-recall.ts';
import { createLearnerContextAssembler } from '../learner-context.ts';
import { readRecallPreview } from '../recall-preview.ts';

const now = '2026-12-07T10:00:00Z';
const id = (key: string) => factId(stableId('MAN-128', key));
const input = { surface: 'copilot', purposeMask: ['teaching'], now, timeZone: 'Asia/Shanghai' } as const;
const enabled = ['storage', 'teaching'];
const recalls = (context: Awaited<ReturnType<ReturnType<typeof createLearnerContextAssembler>['assemble']>>) =>
  context.blocks.filter(block => block.id === 'B6' || block.id === 'B7');

it('MAN-128 使用本地日历和注入的时间判断记忆距离', () => {
  const soften = createRecallTimeHorizon(Date.parse(now), 'Asia/Shanghai');
  expect(soften('2026-12-06T16:30:00Z、2026-12-04、2026-11-29、2026-11-21、2026-11-12、2026-08-03'))
    .toBe('今天、前几天、上周、两周前、上个月、几个月前');
  expect(soften('2026-11-12T10:20:30.123+08:00 那道方程题')).toBe('上个月 那道方程题');
  expect(permitsCompanionRecall('companion.memoryAssertion', {
    text: '可回忆的旧记忆断言', scope: { subject: '物理', validUntil: '2026-12-20T00:00:00Z' },
  }, enabled)).toBe(true);
  expect(permitsCompanionRecall('companion.memoryAssertion', {
    version: 2, kind: 'state', text: '只在今天生效的临时状态', ttl: '2026-12-08T00:00:00Z',
  }, enabled)).toBe(false);
});

it('MAN-128 同伴动态记忆自然呈现，保留见证并在每轮复验授权、暂停和暂不带入', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    const old = '2026-11-12T10:20:30Z';
    const attempts = ['first', 'second', 'third'].map(key => id(key));
    const attempt = {
      submittedAt: old, answers: { q: '先画向量图' },
      paper: { questions: [{ id: 'q', prompt: '画出物体的受力图' }] },
      feedback: [{ questionId: 'q', result: 'incorrect' }],
    };
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      for (const attemptId of attempts) await seedStudioFact(tx, tick, attemptId, 'activity.workbookAttempt', attempt, enabled);
      await seedStudioFact(tx, tick, id('crystal'), 'companion.mistakeCrystal', {
        conceptId: id('concept'), patternKey: 'vectors',
        sourceRefs: attempts.map(id => ({ id, rev: 1, accessEpoch: '0', itemId: 'q' })),
        rule: `${old} learner.errorCrystallization ${id('rule')}：列受力方程先选正方向`,
      }, enabled);
    }));
    const analogy = '我把分数类比成披萨，分母告诉我切成几份';
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      const entries = [
        ['analogy', { answer: analogy, submittedAtMs: Date.parse(old) }, enabled],
        ['mood', { answer: '那道方程题让我陷入情绪低谷' }, enabled],
        ['parents', { answer: '爸妈逼我考第一，分数题做不下去' }, enabled],
        ['exam-breakdown', { answer: '考前崩溃，做不出积分题' }, enabled],
        ['temporary', { answer: '先画数轴', ttl: '2026-12-08T10:00:00Z' }, enabled],
        ['ephemeral', { answer: '一次性分数类比', purposePreset: 'ephemeral_24h' }, enabled],
        ['turn-only', { answer: '私下分数类比', turnOnly: true }, enabled],
        ['saved-only', { answer: '仅留存的分数类比' }, ['storage']],
      ] as const;
      for (const [key, data, purposes] of entries)
        await seedStudioFact(tx, tick, id(key), 'activity.studyTurn', data, [...purposes]);
    }));
    const assemble = (privacyProfile: 'standard' | 'turn_only' | 'ephemeral_24h' = 'standard', carePaused = false) =>
      host.snapshot(tx => createLearnerContextAssembler(tx, { companionRecall: { carePaused } }).assemble({
        ...input, privacyProfile, query: '这道分数题怎么做？', recipientCheck: async () => true,
      }));
    const first = await assemble();
    const blocks = recalls(first);
    expect(blocks.map(b => [b.id, b.cache])).toEqual([['B6', 'dynamic'], ['B7', 'dynamic']]);
    const text = blocks.map(b => b.renderedText).join('\n');
    expect(text).toContain('上个月');
    expect(text).toContain('列受力方程先选正方向');
    expect(text).toContain(analogy);
    expect(text).not.toMatch(/2026-11-12|learner\.errorCrystallization|[0-7][0-9A-HJKMNP-TV-Z]{25}/);
    expect(first.witnesses.map(w => w.id)).toEqual([...attempts, id('crystal'), id('analogy')]);
    expect(recalls(await assemble('turn_only'))).toEqual([]);
    expect(recalls(await assemble('ephemeral_24h'))).toEqual([]);
    expect(recalls(await assemble('standard', true))).toEqual([]);

    const preview = (key: string, epoch = '0') => host.snapshot(tx => readRecallPreview(tx, id(key), 1, epoch, new Date(now)));
    expect(await preview('crystal')).toEqual({ excerpt: '画出物体的受力图' });
    expect(await preview('analogy')).toEqual({ excerpt: analogy });
    expect(await preview('analogy', '1')).toBeUndefined();
    expect(await preview('parents')).toBeUndefined();
    await mutateFactAccess(db, attempts[0]!, { purpose: ['storage'], bumpEpoch: true });
    expect(await preview('crystal')).toBeUndefined();
    expect((await assemble()).witnesses.map(w => w.id)).toEqual([id('analogy')]);

    const [activity, companion] = await loadStudioTestModules('activity', 'companion');
    const memory = openMemoryManagement(db, activity, companion);
    expect(await memory.manage(id('analogy'), { action: 'hold', requestId: 'man128-hold-01' })).toMatchObject({ status: 'held' });
    expect(await preview('analogy')).toBeUndefined();
    expect(recalls(await assemble())).toEqual([]);
  }, { postgres: false });
});
