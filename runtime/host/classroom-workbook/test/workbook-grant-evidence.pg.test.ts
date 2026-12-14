import { expect } from 'vitest';
import { factId, isFactUnavailable, revisionsOnlyChangeGrants, type Db, type Revision } from '@mangekyo/kernel/host-api';
import { readConceptAttemptEvidence } from '@mangekyo/module-activity/views/concept-evidence';
import { createPythonDeriverHost } from '@mangekyo/python-deriver';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { displayPaperItems, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';
import { openTransparency } from '../../research/transparency.ts';
import { openWorkbook } from '../workbook.ts';

const id = (key: string) => factId(stableId('man337', key));
const paperId = id('paper');
const conceptId = id('concept');
const topic = '方程移项';

async function fixture(db: Db) {
  const [activity, content, plan] = await loadStudioTestModules('activity', 'content', 'plan');
  const { send } = studioTestCommands(db, [activity, content, plan], 'man337-command', 'storage');
  const host = studioHost(db);
  const workbook = openWorkbook(db, activity);
  const now = new Date().toISOString();
  await send('activity.saveWorkspaceEntry', 'note', {
    id: id('note'), entry: { kind: 'page', title: '代数笔记', body: topic, tags: [], links: [] }, basis: [],
  }, 'teaching');
  await send('content.createKnowledgeEntity', 'concept', {
    id: conceptId, purpose: 'teaching', entity: { kind: 'concept', canonicalName: topic, aliases: [], merged_into: null },
    resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [{ id: id('note'), rev: 1, accessEpoch: '0' }] },
  }, 'teaching');
  const question = { id: 'q1', kind: 'exact', prompt: '解方程 x+4=6', answers: ['2'], selfCheck: false, conceptIds: [conceptId] };
  const savedAt = new Date(Date.parse(now) - 600_000).toISOString();
  const paper = { title: '代数练习', materialId: null, savedAt, questions: [question] };
  await send('activity.saveWorkbookPaper', 'paper', { id: paperId, data: paper });
  const submit = (key: string, target = paperId, answer = '1', submittedAt = now) => send('activity.submitWorkbookAttempt', key, {
    id: id(key), data: { paperId: target, requestId: id(key), submittedAt, answers: { q1: answer } },
  });
  const evidence = (purpose = 'storage') => host.snapshot(tx =>
    readConceptAttemptEvidence(tx, host.read(tx, purpose), [], isFactUnavailable));
  return { activity, plan, send, host, workbook, now, question, paper, submit, evidence };
}

studioPgTest('MAN-337 同伴授权开关和研究用途变更保留首次独立错答、概念脉络及考前留神盘', async db => {
  const { activity, plan, send, workbook, now, submit, evidence } = await fixture(db);
  const date = new Date(Date.parse(now) + 86_400_000).toISOString().slice(0, 10);
  await send('plan.saveRule', 'exam', {
    id: id('exam'), expectedRev: null, data: { kind: 'exam', date, scope: [topic], weights: [] },
  });
  await displayPaperItems(workbook, paperId, 1, ['q1']);
  await submit('first');
  const attemptId = id('first');
  const python = createPythonDeriverHost();
  try {
    const organizer = openOrganizer(db, activity, plan, undefined, undefined, undefined, () => now, python);
    const transparency = openTransparency(db, { python, backtrace: () => async () => null });
    const assertPreserved = async (paperRev: number, attemptRev: number) => {
      expect((await evidence()).attempts).toMatchObject([{
        submission: { id: attemptId, rev: attemptRev }, conceptId, itemId: 'q1', exposure: 'independent', outcome: 'incorrect',
        basisRefs: expect.arrayContaining([expect.objectContaining({ id: paperId, rev: paperRev })]),
      }]);
      const graph = await transparency.knowledgeGraph();
      expect(graph.nodes.find(node => node.id === conceptId)?.mastery).toMatchObject({ independentCount: 1 });
      const { memoryNetwork, weaknessSummary } = await transparency.memoryOverview();
      expect(memoryNetwork.threads.find(thread => thread.conceptId === conceptId)).toMatchObject({
        status: 'fragile', attempts: [{ verdict: 'incorrect', occurredAt: now }],
        companionHref: `/companion?record=attempt&id=${attemptId}&rev=${attemptRev}`,
      });
      expect(weaknessSummary.sampleCount).toBe(1);
      const today = await organizer.today(new URLSearchParams({ timeZone: 'UTC' }));
      expect(today.steadyStateNote?.lines[1]).toContain(`留神盘：${topic}`);
      expect(today.examTaper?.pocketTopics).toContain(topic);
    };
    await assertPreserved(1, 1);
    await workbook.setTeaching(paperId, attemptId, { paperRev: 1, attemptRev: 1, enabled: true });
    await assertPreserved(2, 2);
    expect((await evidence('teaching')).attempts).toMatchObject([{ exposure: 'independent' }]);
    await workbook.setTeaching(paperId, attemptId, { paperRev: 2, attemptRev: 2, enabled: false });
    await assertPreserved(3, 3);
    expect((await evidence('teaching')).attempts).toEqual([]);
    for (const [revision, allowed] of [[3, true], [4, false]] as const) {
      await send('activity.setWorkbookResearchUse', `research-${revision}`, { paperId, attemptId, revision, allowed });
      await assertPreserved(3, revision + 1);
    }
    await displayPaperItems(workbook, paperId, 3, ['q1']);
    await submit('retry');
    const afterRetry = await evidence();
    expect(afterRetry.attempts).toMatchObject([{ submission: { id: attemptId }, exposure: 'independent' }]);
    expect(afterRetry.unassistedRetries?.has(`${id('retry')}:1:q1`)).toBe(true);
  } finally {
    await python.close();
  }
}, { timeout: 30_000 });

studioPgTest('MAN-337 同日错答后连续答对三卷，授权后仍提示集中突击风险', async db => {
  const { send, workbook, question, paper, submit, now } = await fixture(db);
  const at = (index: number) => new Date(Date.parse(now) - (3 - index) * 60_000).toISOString();
  await displayPaperItems(workbook, paperId, 1, ['q1']);
  await submit('first', paperId, '1', at(0));
  for (const i of [1, 2, 3]) {
    const target = id(`paper-${i}`);
    await send('activity.saveWorkbookPaper', `paper-${i}`, {
      id: target, data: { ...paper, questions: [{ ...question, prompt: `解方程 x-${i}=${2 - i}` }] },
    });
    await displayPaperItems(workbook, target, 1, ['q1']);
    await submit(`correct-${i}`, target, '2', at(i));
  }
  const python = createPythonDeriverHost();
  try {
    const transparency = openTransparency(db, { python, backtrace: () => async () => null });
    const assertRisk = async () => {
      const graph = await transparency.knowledgeGraph();
      expect(graph.nodes.find(node => node.id === conceptId)?.mastery).toMatchObject({ independentCount: 4, crammingRisk: true });
    };
    await assertRisk();
    await workbook.setTeaching(paperId, id('first'), { paperRev: 1, attemptRev: 1, enabled: true });
    await assertRisk();
  } finally {
    await python.close();
  }
});

studioPgTest('MAN-337 第二版的提示在第三版收权后仍阻断独立掌握度', async db => {
  const { send, workbook, submit, evidence } = await fixture(db);
  await send('activity.setWorkspaceTeaching', 'grant', { id: paperId, expectedRev: 1, enabled: true });
  await displayPaperItems(workbook, paperId, 2, ['q1']);
  const issuance = { id: paperId, rev: 2 };
  await send('activity.recordHelpExposure', 'hint', {
    id: id('hint'), data: {
      kind: 'displayed', mount: { activityId: paperId, issuance, item: { itemId: 'q1' } },
      alsoAppliesTo: [], content: issuance, step: { kind: 'hint_l1', order: 1 },
    },
  });
  await submit('helped');
  await send('activity.setWorkspaceTeaching', 'revoke', { id: paperId, expectedRev: 2, enabled: false });
  expect((await evidence()).attempts).toMatchObject([{ exposure: 'exposed', helpLevel: 'hint_l1' }]);
  const graph = await openTransparency(db).knowledgeGraph();
  expect(graph.nodes.find(node => node.id === conceptId)?.mastery.independentCount).toBe(0);
});

studioPgTest('MAN-337 展示后改题再交卷，不能用旧版见证证明新版作答独立', async db => {
  const { host, workbook, question, paper, submit, evidence } = await fixture(db);
  await displayPaperItems(workbook, paperId, 1, ['q1']);
  const write = factWriter(db, { learner: studioLearner, purpose: 'storage' });
  await write([{
    kind: 'correct', id: paperId, expectedRev: 1 as Revision,
    data: { ...paper, questions: [{ ...question, prompt: '解方程 x+5=7' }] },
  }], 337);
  expect(await host.snapshot(tx => revisionsOnlyChangeGrants(tx, paperId, 1 as Revision, 2 as Revision))).toBe(false);
  await submit('edited');
  const attempt = await host.snapshot(tx => host.read(tx, 'storage').fact(id('edited'), { mode: 'following' }));
  expect(attempt.value).toMatchObject({
    paper: { questions: [{ prompt: '解方程 x+5=7' }] }, feedback: [{ result: 'incorrect' }],
  });
  expect((await evidence()).attempts).toEqual([]);
});
