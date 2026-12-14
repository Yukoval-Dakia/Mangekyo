import { expect, it } from 'vitest';
import { factId, stableId } from '@mangekyo/kernel/host-api';
import { indexRecordFlowSnapshot, collectGraphConceptSources } from '@mangekyo/module-learner/views/record-flow';
import { filterCandidatesByC5Refusals, matchesC5Refusal, type TodayC5Signals } from '@mangekyo/module-plan/views/today-c5-signals';
import { projectGraphAndBankCandidates } from '@mangekyo/module-plan/views/today';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { prepareWorkspace } from '../../core/onboarding-workspace.ts';
import { examDisciplines } from '../exam-disciplines.ts';
import { openOrganizer } from '../organizer.ts';

it('MAN-334 物化生建档写中文范围，旧英文范围只召回本科的未订正错因与防雷卡', { timeout: 30000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    const [activity, plan, content, companion] = await Promise.all([
      studioModule('activity'), studioModule('plan'), studioModule('content'), studioModule('companion'),
    ]);
    const subjects = ['physics', 'chemistry', 'biology'];
    const scope = ['物理', '化学', '生物'];
    const date = '2026-12-08';
    const now = '2026-12-07T08:00:00.000Z';
    const disciplines = [...subjects, 'history'].map((key, i) => ({
      key, title: scope[i] ?? '历史', learningScope: '高中', mastery: '基础', assessment: [], boundaries: [],
    }));
    const concepts = [
      { key: 'salt', subject: 'chemistry', title: '盐类水解平衡' },
      { key: 'reform', subject: 'history', title: '商鞅变法' },
    ].map(c => ({ ...c, semesterTag: '高二', summary: c.title }));
    const hooks = createStudioCommandHooks();
    const send = host.boundHandler([activity, plan, content, companion], hooks);
    const { commands } = await host.snapshot(tx => prepareWorkspace(host, tx, { plan, content, companion }, 'man334', {
      goalText: '复习物化生', campaign: 'steady', dailyMinutes: 60, disciplines, concepts,
      exams: [{ date, title: '选考', subjects: [...subjects, '物理', 'CHEMISTRY'] }],
      edges: [], starterQuestions: [], companionMemo: '', honestyNote: '', source: 'llm',
    }, true));
    const rules = commands.filter(({ command }) => command.type === 'plan.saveRule');
    expect(rules.at(-1)?.command.input).toMatchObject({ data: {
      kind: 'exam', scope, weights: [{ topic: '物理', weight: 33 }, { topic: '化学', weight: 33 }, { topic: '生物', weight: 34 }],
    } });
    for (const { command } of commands) {
      if (command.type !== 'plan.saveRule') await send(command);
    }
    const organizer = openOrganizer(db, activity, plan, hooks, undefined, undefined, () => now);
    await organizer.rule({
      requestId: 'man334-legacy', expectedRev: null, data: { kind: 'exam', date, scope: subjects, weights: [] },
    });
    const paperId = factId(stableId('man334', 'paper'));
    const attemptId = factId(stableId('man334', 'attempt'));
    await send({
      type: 'activity.saveWorkbookPaper', purpose: 'storage', requestId: 'man334-paper',
      input: { id: paperId, data: {
        title: '综合练习', savedAt: now,
        questions: concepts.map(({ key, title }) => ({
          id: key, kind: 'exact', prompt: title, answers: ['是'], explanation: title,
          conceptIds: [stableId('onboarding', 'man334', 'concept', key)],
        })),
      } },
    });
    const grant = (id: string) => send({
      type: 'activity.setWorkspaceTeaching', purpose: 'storage', requestId: 'grant-' + id, input: { id, expectedRev: 1, enabled: true },
    });
    await grant(paperId);
    const presentation = { kind: 'question', paper: { id: paperId, rev: 2 }, items: ['salt', 'reform'] };
    const permit = stableId('man334', 'permit');
    await send({
      type: 'activity.recordWorkbookPresentation', purpose: 'storage', requestId: 'man334-permit',
      input: { id: permit, data: { ...presentation, phase: 'permit' } },
    });
    await send({
      type: 'activity.recordWorkbookPresentation', purpose: 'storage', requestId: 'man334-show',
      input: { id: stableId('man334', 'display'), data: { ...presentation, phase: 'displayed', permit } },
    });
    await send({
      type: 'activity.submitWorkbookAttempt', purpose: 'storage', requestId: 'man334-attempt',
      input: { id: attemptId, data: { paperId, requestId: 'man334-answers', submittedAt: now, answers: { salt: '否', reform: '否' } } },
    });
    await grant(attemptId);
    const today = await organizer.today(new URLSearchParams({ timeZone: 'Asia/Shanghai' }));
    expect(today.examTaper).toMatchObject({ stage: 'quiet', pocketTopics: ['盐类水解平衡'] });
    expect(today.c5Summary.mistakeCrystalCount).toBe(1);
    expect(today.steadyStateNote?.lines.join('')).toContain('盐类水解平衡');
    expect(today.examTaper?.pocketNotes[0]).toMatchObject({ tag: '错因结晶', title: '盐类水解平衡' });
    expect(JSON.stringify(today.examTaper?.pocketNotes)).not.toContain('商鞅变法');
    const sheet = await organizer.pocketCheatsheet(new URLSearchParams({ timeZone: 'Asia/Shanghai' }));
    expect(sheet.data.panels[0].items[0]?.title).toBe('盐类水解平衡');
    const audio = await organizer.commuteAudio(new URLSearchParams({ timeZone: 'Asia/Shanghai' }));
    const mistake = audio.segments.find(segment => segment.sourceFactId);
    expect(mistake?.retrievalCue?.promptText).toContain('盐类水解平衡');
    expect(JSON.stringify(mistake)).not.toContain('商鞅变法');
    const cards = sheet.data.panels.flatMap(panel => panel.items).filter(item => item.tag === '考前防雷');
    expect(cards.map(item => item.title)).toEqual(['盐类水解平衡']);
  }, { postgres: Boolean(testDatabaseUrl) }));

it('MAN-334 学科元数据中的自定义 key、slug 和标题等价，重名别名不按顺序猜测', () => {
  const fact = { type: 'content.asset', rev: 1, author: 'learner', createdTick: '1' };
  const snap = indexRecordFlowSnapshot([
    { ...fact, id: 'a', data: { kind: 'discipline', title: '天文学', key: 'astro', slug: 'astronomy' } },
    { ...fact, id: 'b', data: { kind: 'discipline', title: '文学', key: 'lit' } },
    { ...fact, id: 'c', data: { kind: 'discipline', title: '文学鉴赏', key: 'lit' } },
    { ...fact, id: 'd', data: { kind: 'concept', title: '星等', tags: ['subject:astronomy'] } },
  ], []);
  const disciplines = examDisciplines(snap);
  expect(collectGraphConceptSources(snap).map(disciplines.concept)).toMatchObject([{ subject: '天文学' }]);
  expect(disciplines.rule({
    kind: 'exam', date: '2026-12-08', scope: ['ASTRO', '天文学', 'lit'],
    weights: [{ topic: 'ASTRO', weight: 20 }, { topic: '天文学', weight: 30 }],
  })).toMatchObject({ scope: ['天文学', 'lit'], weights: [{ topic: '天文学', weight: 50 }] });
});

it('MAN-334 归一化学科时同步归一化普通今天候选的拒绝主题（含英文内置名与自定义别名）', () => {
  const fact = { type: 'content.asset', rev: 1, author: 'learner', createdTick: '1' };
  const snap = indexRecordFlowSnapshot([
    { ...fact, id: 'disc-astro', data: { kind: 'discipline', title: '天文学', key: 'astro', slug: 'astronomy' } },
    { ...fact, id: 'c-phys', data: { kind: 'concept', title: '动量守恒', discipline: 'physics' } },
    { ...fact, id: 'c-astro', data: { kind: 'concept', title: '星等', tags: ['subject:astronomy'] } },
    { ...fact, id: 'c-keep', data: { kind: 'concept', title: '原电池', discipline: 'chemistry' } },
  ], []);
  const disciplines = examDisciplines(snap);
  const sources = collectGraphConceptSources(snap).map(disciplines.concept);
  const candidates = projectGraphAndBankCandidates(sources, []);
  const refusedTopics = disciplines.refused(['physics', 'astro']);
  expect(refusedTopics).toEqual(expect.arrayContaining(['physics', '物理', 'astro', '天文学']));
  const signals: TodayC5Signals = {
    carePaused: false, refusedTopics, refusalNotices: [], preferredFormat: null, preferRoam: false, eveningCutoffHour: null,
    goalText: null, ruleDirectives: [], rubricTopics: [], mistakeCrystals: [], cognitionCues: [],
    optimalStopMinutes: null, fatigue: null, totalEstimatedTokens: 0,
  };
  const kept = filterCandidatesByC5Refusals(candidates, signals);
  expect(kept.map(c => c.title)).toEqual(['了解概念：原电池']);
  const matched = candidates.filter(c => matchesC5Refusal(c, refusedTopics)).map(c => c.title).sort();
  expect(matched).toEqual(['了解概念：动量守恒', '了解概念：星等']);
  const normalizedRecipe = disciplines.rule({
    kind: 'recipe',
    recipe: {
      recipeId: 'r1', subjectLabel: '物理', totalBudgetMinutes: 30,
      inScopeTopics: ['physics · 动量守恒', 'astro · 星等'],
      tracks: [{ track: 'fluency', maxMinutes: 30, revisitDays: 1, enabled: true }],
    },
  });
  expect(normalizedRecipe.kind).toBe('recipe');
  const recipeScope = new Set(normalizedRecipe.kind === 'recipe' ? normalizedRecipe.recipe.inScopeTopics : []);
  const physCandidate = candidates.find(c => c.title === '了解概念：动量守恒')!;
  const astroCandidate = candidates.find(c => c.title === '了解概念：星等')!;
  const chemCandidate = candidates.find(c => c.title === '了解概念：原电池')!;
  expect(recipeScope.has(physCandidate.topic)).toBe(true);
  expect(recipeScope.has(astroCandidate.topic)).toBe(true);
  expect(recipeScope.has('physics · 动量守恒')).toBe(true);
  expect(recipeScope.has(chemCandidate.topic)).toBe(false);
  expect(disciplines.rule({ kind: 'progress', topic: 'physics · 动量守恒', stage: 'current' }))
    .toEqual({ kind: 'progress', topic: '物理 · 动量守恒', stage: 'current' });
});
