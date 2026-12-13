import { commandId, eraseOriginal, factId, turnOnlyPurpose, type Revision } from '@mangekyo/kernel/host-api';
import { expect, it } from 'vitest';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { studioJsonApi, startStudioHttp } from '../../companion/test/fixtures/studio-http.ts';
import { mutateFactAccess, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { createBusSurfaceRoutePack, encodePassageRef, issueBusCitation } from '../bus-surface.ts';

const id = (name: string) => factId(stableId('man92-bus-asset', name));
const revision = 1 as Revision;

it('MAN-92 查找六模块资产、保留默认集合和历史事实见证', { timeout: 20_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const cases = [
      ['activity.intakeDocument', 'capture.intakeDocument', 'intake', { title: '摄入材料' }],
      ['capture.source', 'capture.source', 'source', { kind: 'text', unit: { title: '识别原件' } }],
      ['content.asset', 'content.asset', 'concept', { kind: 'concept', title: '概念' }],
      ['content.textbookPage', 'content.textbookPage', 'textbook', { title: '教材' }],
      ['activity.textMaterial', 'content.textMaterial', 'material', { title: '文本材料' }],
      ['activity.organizerNote', 'content.organizerNote', 'note', { title: '复习笔记', markdown: '新笔记' }],
      ['activity.workbookPaper', 'activity.workbookPaper', 'paper', { title: '试卷' }],
      ['activity.workbookAttempt', 'activity.workbookAttempt', 'attempt', {}],
      ['activity.studyTurn', 'activity.studyTurn', 'turn', { question: '伴学提问' }],
      ['learner.playbook', 'learner.playbook', 'playbook', { action_how: ['主动回忆'] }],
      ['learner.preference', 'learner.preference', 'preference', { text: '少给提示' }],
      ['learner.studyMark', 'learner.studyMark', 'studyMark', { head: '检索标词' }],
      ['learner.vocabCue', 'learner.vocabCue', 'vocabCue', { word: 'retrieve' }],
      ['activity.studyGoal', 'plan.goal', 'goal', { text: '期末目标' }],
      ['plan.goal', 'activity.studyGoal', 'goal', { text: '历史目标' }],
      ['plan.rule', 'plan.rule', 'rule', { title: '冲刺节奏' }],
      ['activity.organizerTask', 'plan.organizerTask', 'task', { title: '复习任务' }],
      ['companion.claim', 'companion.claim', 'claim', { category: 'directive', text: '长期嘱托' }],
      ['companion.memoryAssertion', 'companion.memoryAssertion', 'memoryAssertion', { text: '佐证结论' }],
      ['companion.mistakeCrystal', 'companion.mistakeCrystal', 'mistake', { rule: '先验证单位' }],
    ] as const;
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      for (const [type, , , data] of cases) await seedStudioFact(tx, tick, id(type), type, data);
      await seedStudioFact(tx, tick, id('private'), 'learner.preference', { text: '绝密偏好' }, ['storage']);
      await seedStudioFact(tx, tick, id('turn-grant-only'), 'capture.source', { title: '仅有本轮授权' }, [
        'storage', turnOnlyPurpose(id('turn')),
      ]);
      for (const purposePreset of ['turn_only', 'ephemeral_24h']) {
        await seedStudioFact(tx, tick, id(purposePreset), 'capture.source', { title: purposePreset, purposePreset });
      }
    }));
    const http = await startStudioHttp(db, { routePacks: [createBusSurfaceRoutePack(db)] });
    try {
      const api = studioJsonApi<{ items: { id: string }[] }>(http.origin, { strict: true });
      const query = (params: Record<string, string> = {}) =>
        api('GET', `/api/bus/query?${new URLSearchParams({ actions: '0', ...params })}`);
      const resolve = (key: string) => api('GET', `/api/bus/resolve?id=${id(key)}`);
      const expectedDefault = cases.filter(([, , kind]) => ['concept', 'textbook', 'material', 'paper', 'mistake'].includes(kind));
      expect((await query()).body.items.map(x => x.id).sort()).toEqual(expectedDefault.map(([type]) => id(type)).sort());
      for (const [type, alias, kind] of cases) {
        expect((await query({ kinds: alias })).body.items).toContainEqual(expect.objectContaining({ id: id(type), kind }));
        expect((await resolve(type)).body).toMatchObject({
          id: id(type), hidden: false, kind, witnesses: [{ id: id(type), type, rev: 1 }],
        });
      }
      const preferences = await query({ kinds: 'learner.preference', q: '少给提示' });
      expect(preferences.body.items).toMatchObject([{ id: id('learner.preference') }]);
      expect((await query({ kinds: 'learner.preference', q: '绝密偏好' })).body.items).toEqual([]);
      expect((await query({ kinds: 'source' })).body.items).toMatchObject([{ id: id('capture.source') }]);
      for (const key of ['private', 'turn_only', 'ephemeral_24h', 'turn-grant-only']) expect((await resolve(key)).body).toMatchObject({ hidden: true });
    } finally {
      await http.close();
    }
  }, { postgres: false });
});

it('MAN-92 阻断题目与冻结试卷的答案查询、摘要和引文，并复核已签发引用', { timeout: 20_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const secret = 'secretanswerxyz';
    const protectedFields = Object.fromEntries(
      ['answer', 'answers', 'expected', 'rubric', 'explanation', 'solution', 'key', 'correctAnswer'].map(key => [key, secret]),
    );
    const keys = ['question', 'paper', 'note'] as const;
    const block = (id: string, text: string, parentId: string | null = null) =>
      ({ id, parentId, body: { kind: 'text', text } });
    const blocks = [block('stem', '公开题干'), block('solution', secret, 'stem'), block('detail', secret, 'solution')];
    const nested = [{ deeper: [{ ...protectedFields, prompt: '可公开内容' }] }];
    const scope = { learner: studioLearner };
    await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, id('question'), 'content.asset', {
        kind: 'question', title: '等待作答', promptBlockId: 'stem', blocks,
        assessment_contract: [{ ...protectedFields, nested }],
      });
      await seedStudioFact(tx, tick, id('paper'), 'activity.workbookPaper', {
        title: '冻结试卷', frozen: true, prompt: '考试说明', questions: [{ prompt: secret, ...protectedFields, nested }],
        blocks, ...protectedFields,
      });
      await seedStudioFact(tx, tick, id('note'), 'content.textbookPage', { title: '讲义', blocks, nested });
      await seedStudioFact(tx, tick, id('revoke'), 'content.asset', {
        kind: 'question', title: '撤权检查', promptBlockId: 'stem', blocks,
      });
    }));
    const http = await startStudioHttp(db, { routePacks: [createBusSurfaceRoutePack(db)] });
    try {
      const api = studioJsonApi<{ items: unknown[] }>(http.origin, { strict: true });
      const query = (q: string) => api('GET', `/api/bus/query?${new URLSearchParams({ q, actions: '0' })}`);
      const resolve = (params: Record<string, string>) => api('GET', `/api/bus/resolve?${new URLSearchParams(params)}`);
      expect((await query(secret)).body.items).toEqual([]);
      expect(JSON.stringify((await query('')).body)).not.toContain(secret);
      for (const key of keys) {
        const response = await resolve({ id: id(key) });
        expect(response.body).toMatchObject({ hidden: false, spoilerProtected: key !== 'note' });
        expect(JSON.stringify(response.body)).not.toContain(secret);
        for (const b of ['solution', 'detail']) {
          const ref = encodePassageRef({ v: 1, id: id(key), rev: revision, g: 'block', b });
          expect((await resolve({ ref })).body).toMatchObject({ hidden: true });
        }
        await expect(issueBusCitation(db, { id: id(key), quote: secret })).rejects.toMatchObject({ status: 422 });
      }
      const issued = await issueBusCitation(db, { id: id('question'), quote: '公开题干' });
      const another = await issueBusCitation(db, { id: id('revoke'), quote: '公开题干' });
      const erased = await issueBusCitation(db, { id: id('note'), quote: '公开题干' });
      expect((await resolve({ ref: issued.ref })).body).toMatchObject({ hidden: false, passage: { quote: '公开题干' } });
      await db.tx(scope, tx => tx.withLearnerWrite(tick =>
        seedStudioFact(tx, tick, id('hold'), 'companion.memoryHold', { target: id('question'), held: true }, ['storage']),
      ));
      await mutateFactAccess(db, id('revoke'), { purpose: ['storage'], bumpEpoch: true });
      await eraseOriginal(db, scope, {
        root: id('note'), requestId: commandId(id('erase-note')), actor: 'learner', confirmed: true, expectedRev: 1,
      }, async () => ({ ids: [id('note')], commandTypes: [], hasObject: false }), async () => {});
      expect((await query('等待作答')).body.items).toEqual([]);
      for (const params of [{ id: id('question') }, { ref: issued.ref }, { ref: another.ref }, { ref: erased.ref }]) {
        expect((await resolve(params)).body).toMatchObject({ hidden: true });
      }
    } finally {
      await http.close();
    }
  }, { postgres: false });
});
