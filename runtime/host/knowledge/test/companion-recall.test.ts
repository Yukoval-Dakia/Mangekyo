import { expect, it } from 'vitest';
import { factId, listLiveFactRows, parseManifest, readLearnerClock, type FactSnapshot } from '@mangekyo/kernel/host-api';
import { structuredClaim } from '@mangekyo/module-companion/views/claim';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { openMemoryManagement } from '../../companion/memory-management.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { mutateFactAccess, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { createRecallTimeHorizon, permitsCompanionRecall } from '../companion-recall.ts';
import { createLearnerContextAssembler } from '../learner-context.ts';
import { readCurrentLearningObject } from '../current-learning-object.ts';
import { readRecallPreview } from '../recall-preview.ts';
import { explicitTurnFocus, teachingMemoryBasis } from '../teaching-memory-basis.ts';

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

it('MAN-128 同伴动态记忆自然呈现，保留见证并在每轮复验授权、暂停和暂不带入', { timeout: 20_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    const modules = await loadStudioTestModules('activity', 'companion', 'content');
    const [activity, companion] = modules;
    const { send } = studioTestCommands(db, modules, 'man128', 'teaching');
    const old = '2026-11-12T10:20:30.000Z';
    const paperId = id('paper');
    const attempts = ['first', 'second', 'third'].map(key => id(key));
    await send('activity.saveWorkbookPaper', 'paper', {
      id: paperId,
      data: {
        title: '受力分析练习', materialId: null, savedAt: old,
        questions: [{ id: 'q', kind: 'numeric', prompt: '画出物体的受力图', answer: 2, tolerance: 0, unit: null, explanation: null }],
      },
    }, 'storage');
    await send('activity.setWorkspaceTeaching', 'paper-use', { id: paperId, expectedRev: 1, enabled: true }, 'storage');
    for (const [idx, attemptId] of attempts.entries()) {
      await send('activity.submitWorkbookAttempt', `att-${idx}`, {
        id: attemptId, data: { paperId, requestId: `man128-att-${idx}`, submittedAt: old, answers: { q: '1' } },
      }, 'storage');
      await send('activity.setWorkspaceTeaching', `att-use-${idx}`, { id: attemptId, expectedRev: 1, enabled: true }, 'storage');
    }
    const attemptRows = await host.snapshot(tx => listLiveFactRows(tx, { types: ['activity.workbookAttempt'] }));
    const attemptRefs = attempts.map(aid => {
      const row = attemptRows.find(r => r.id === aid)!;
      return { id: aid, rev: row.currentRev, accessEpoch: String(row.accessEpoch), itemId: 'q' };
    });
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, id('crystal'), 'companion.mistakeCrystal', {
        conceptId: id('concept'), patternKey: 'vectors',
        sourceRefs: attemptRefs,
        rule: `2026-11-12T10:20:30Z learner.errorCrystallization ${id('rule')}：列受力方程先选正方向`,
      }, enabled);
    }));
    const analogy = '我把分数类比成披萨，分母告诉我切成几份';
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      const entries = [
        ['analogy', { answer: analogy, sessionId: id('analogy'), submittedAtMs: Date.parse(old) }, enabled],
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

    const preview = (key: string, rev = 1, epoch = '0') =>
      host.snapshot(tx => readRecallPreview(tx, id(key), rev, epoch, new Date(now)));
    expect(await preview('crystal')).toEqual({ excerpt: '画出物体的受力图' });
    expect(await preview('analogy')).toEqual({ excerpt: analogy });
    expect(await preview('analogy', 1, '1')).toBeUndefined();
    expect(await preview('parents')).toBeUndefined();
    await mutateFactAccess(db, attempts[0]!, { purpose: ['storage'], bumpEpoch: true });
    expect(await preview('crystal')).toBeUndefined();
    expect((await assemble()).witnesses.map(w => w.id)).toEqual([id('analogy')]);

    const memory = openMemoryManagement(db, activity!, companion!);
    expect(await memory.manage(id('analogy'), { action: 'hold', requestId: 'man128-hold-01' })).toMatchObject({ status: 'held' });
    expect(await preview('analogy')).toBeUndefined();
    expect(recalls(await assemble())).toEqual([]);
    const turnManifest = await host.snapshot(async tx => parseManifest({
      version: 1, learner: tx.learner, purpose: 'teaching', gatherTick: await readLearnerClock(tx),
      inputs: [{ kind: 'fact', id: id('analogy'), rev: 1, accessEpoch: '0', mode: 'following' }],
    }));
    expect(await host.snapshot(tx => teachingMemoryBasis(
      tx, turnManifest, id('other-turn'), () => true, explicitTurnFocus({ sessionId: id('other-session') }),
    ))).toBeUndefined();
    expect(await host.snapshot(tx => teachingMemoryBasis(
      tx, turnManifest, id('followup-turn'), () => true, explicitTurnFocus({ sessionId: id('analogy') }),
    ))).toBeDefined();
  }, { postgres: false });
});

it('MAN-128 召回冻结题面前复验题源与接收人授权并将依赖纳入见证', { timeout: 20_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    const modules = await loadStudioTestModules('activity', 'content');
    const { send } = studioTestCommands(db, modules, 'man128-src', 'teaching');
    const old = '2026-11-12T10:20:30.000Z';
    const matId = id('src-mat'), paperId = id('src-paper'), attemptId = id('src-attempt');
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, matId, 'activity.textMaterial', {
        title: '力学讲义', text: '受力分析例题',
      }, enabled);
    }));
    await send('activity.saveWorkbookPaper', 'src-paper', {
      id: paperId,
      data: {
        title: '讲义配套卷', materialId: matId, savedAt: old,
        questions: [{ id: 'q1', kind: 'numeric', prompt: '求斜面滑块加速度', answer: 5, tolerance: 0, unit: null, explanation: null }],
      },
    }, 'storage');
    await send('activity.setWorkspaceTeaching', 'src-paper-use', { id: paperId, expectedRev: 1, enabled: true }, 'storage');
    await send('activity.submitWorkbookAttempt', 'src-att', {
      id: attemptId, data: { paperId, requestId: 'man128-src-att', submittedAt: old, answers: { q1: '3' } },
    }, 'storage');
    await send('activity.setWorkspaceTeaching', 'src-att-use', { id: attemptId, expectedRev: 1, enabled: true }, 'storage');
    const [attRow] = await host.snapshot(tx => listLiveFactRows(tx, { types: ['activity.workbookAttempt'] }));

    const assembleWith = (denyId?: string) => host.snapshot(tx => {
      const maySend = Object.assign((fact: FactSnapshot) => fact.ref.id !== denyId, { recipientId: 'model:companion-test' });
      return createLearnerContextAssembler(tx, { companionRecall: { carePaused: false, maySend } }).assemble({
        ...input, privacyProfile: 'standard', query: '斜面滑块怎么做？',
        recipientCheck: async fact => maySend(fact),
      });
    });
    const ok = await assembleWith();
    expect(recalls(ok).map(b => b.renderedText).join('\n')).toContain('求斜面滑块加速度');
    expect(ok.witnesses.map(w => w.id)).toEqual(expect.arrayContaining([attemptId, paperId, matId]));
    expect(await host.snapshot(tx => readRecallPreview(tx, attemptId, attRow!.currentRev, String(attRow!.accessEpoch), new Date(now))))
      .toEqual({ excerpt: '求斜面滑块加速度' });

    const deniedByRecipient = await assembleWith(matId);
    expect(recalls(deniedByRecipient).map(b => b.renderedText).join('\n')).not.toContain('求斜面滑块加速度');

    await mutateFactAccess(db, matId, { purpose: ['storage'], bumpEpoch: true });
    expect(recalls(await assembleWith()).map(b => b.renderedText).join('\n')).not.toContain('求斜面滑块加速度');
    expect(await host.snapshot(tx => readRecallPreview(tx, attemptId, attRow!.currentRev, String(attRow!.accessEpoch), new Date(now))))
      .toBeUndefined();

    await mutateFactAccess(db, matId, { purpose: enabled, bumpEpoch: true });
    const [activity, companion] = await loadStudioTestModules('activity', 'companion');
    const memory = openMemoryManagement(db, activity!, companion!);
    expect(await memory.manage(attemptId, { action: 'hold', requestId: 'man128-hold-att' })).toMatchObject({ status: 'held' });
    expect(recalls(await assembleWith()).map(b => b.renderedText).join('\n')).not.toContain('求斜面滑块加速度');
    const opened = await host.snapshot(tx => readCurrentLearningObject(tx, {
      kind: 'attempt', id: attemptId, rev: attRow!.currentRev,
    }, () => true));
    expect(opened?.root.id).toBe(attemptId);
    const manifest = await host.snapshot(async tx => parseManifest({
      version: 1, learner: tx.learner, purpose: 'teaching', gatherTick: await readLearnerClock(tx),
      inputs: opened!.basis.map(w => ({ kind: 'fact' as const, id: w.id, rev: w.rev, accessEpoch: w.epoch, mode: w.mode })),
    }));
    expect(await host.snapshot(tx => teachingMemoryBasis(tx, manifest, id('turn-auto')))).toBeUndefined();
    expect(await host.snapshot(tx => teachingMemoryBasis(
      tx, manifest, id('turn-focus'), () => true, explicitTurnFocus({ currentObject: { kind: 'attempt', id: attemptId } }),
    ))).toBeDefined();
  }, { postgres: false });
});

it('MAN-128 断言溯源按证据摘录返回原话，覆盖长消息后段与修正链', { timeout: 20_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    const turnId = id('long-turn'), claimId = id('long-claim'), correctedId = id('long-claim-corrected');
    const prefix = '这是一段很长的背景铺垫，用来确保真正的学科类比位于三百六十个字符之后。'.repeat(12);
    const quote = '我把电势差类比成水位差，水流方向由高低决定';
    const answer = `${prefix}${quote}`;
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, turnId, 'activity.studyTurn', {
        caseId: 'companion', answer, memoryVersion: 1, workspaceRevision: 'w1',
      }, enabled);
      await seedStudioFact(tx, tick, claimId, 'companion.claim', structuredClaim({
        action: 'remember', category: 'claim', origin: 'turn',
        text: quote, scope: { kind: 'general' }, valid_until: null, supersedes: null,
        evidence_refs: [{ id: turnId, rev: 1, accessEpoch: '0', start: answer.indexOf(quote), excerpt: quote }],
      }), enabled);
      await seedStudioFact(tx, tick, correctedId, 'companion.claim', structuredClaim({
        action: 'correct', category: 'claim', origin: 'learner',
        text: '用电势差类比水位差更容易记', scope: { kind: 'general' }, valid_until: null,
        supersedes: { id: claimId, rev: 1, accessEpoch: '0' }, evidence_refs: [],
      }), enabled);
    }));
    expect(await host.snapshot(tx => readRecallPreview(tx, correctedId, 1, '0', new Date(now))))
      .toEqual({ excerpt: quote });
  }, { postgres: false });
});
