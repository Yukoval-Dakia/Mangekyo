import { expect, it, vi } from 'vitest';
import { factId, stableId, type Revision, type Tick } from '@mangekyo/kernel/host-api';
import * as pulse from '@mangekyo/module-activity/views/textbook-pulse-evidence';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { studioHost, studioLearner as learner, studioModule } from '../../core/identity.ts';
import { openTextbook } from '../textbook.ts';

const campaign = vi.hoisted(() => ({ phase: 'explore', policy: { calmShield: false } }));
vi.mock('../strategic-alignment.ts', () => ({
  openStrategicAlignment: () => ({ getAlignment: async () => ({ campaignArc: campaign }) }),
}));

it('按授权、页修订和块回读真实追问，三次独立稳过才淡出，考前采纳战役阶段', async () => {
  await withLearnerDatabase(learner, async db => {
    const [content, activity] = await Promise.all([studioModule('content'), studioModule('activity')]);
    const hooks = createStudioCommandHooks();
    const textbook = openTextbook(db, content, hooks, { python: { derive: vi.fn() }, backtrace: () => async () => null });
    const text = '[pin:先看系统] 自己写的推导';
    const page = await textbook.create({
      learner, requestId: 'create-man139-page', clientEditSeq: 1, purpose: ['storage', 'teaching'],
      page: { title: '动量守恒', blocks: [{ id: 'a', parentId: null, body: { kind: 'text', text } }] },
    });
    const handle = studioHost(db).boundHandler([activity, content], hooks);
    const get = async (rev?: number) => {
      const view = await textbook.get({ learner, id: page.id, ...(rev && { rev }) });
      if (view.kind !== 'textbook') throw new Error('教材读取失败');
      expect(view.blocks[0]?.body).toMatchObject({ text });
      return view;
    };
    const now = Date.now();
    const ago = (seconds: number) => new Date(now - seconds * 1000).toISOString();
    const ask = (kind: string, seconds: number, answer: string, accessEpoch = '0', question?: string) => {
      const id = factId(stableId('ask', answer, question ?? ''));
      return handle({
        type: 'activity.submitTurn', purpose: 'teaching', requestId: 'ask-' + id,
        input: { id, data: {
          caseId: 'companion', sessionId: id, parentId: null, answer, model: 'test', baseUrl: 'https://example.invalid',
          textbookAsk: {
            kind, purpose: 'learning', pageId: page.id, rev: page.rev, blockId: 'a', accessEpoch, occurredAt: ago(seconds),
            ...(question ? { question } : {}),
          },
        } },
      });
    };
    const conceptId = factId(stableId('man139-concept'));
    const revision = 1 as Revision;
    const accessEpoch = '0' as Tick;
    const results: ('correct' | 'incorrect' | 'exposed' | 'hint' | 'repeat')[] = [];
    // 用确定的观察序列替代 Python 评估，保留生产脉冲富化、事实读取和弹性投影。
    const spy = vi.spyOn(pulse, 'projectTextbookPulse').mockImplementation(async context => {
      const asOf = new Date().toISOString();
      return pulse.enrichTextbookPulseBlocks({
        ...context, pageId: page.id, scope: { clockWatermark: '100' as Tick, asOf },
        edgeRows: [], complete: true, unwitnessed: new Set(),
        mastery: { asOf, blocks: [{
          page: { id: factId(page.id), rev: revision, accessEpoch }, blockId: 'a', concepts: [{ conceptId, state: 'steady' }],
        }] },
        observations: results.map((result, i) => ({
          conceptIds: [conceptId], itemId: 'q1', submissionAccessEpoch: accessEpoch,
          question: {
            id: factId(stableId('question', String(result === 'repeat' ? i - 1 : i))), rev: revision, accessEpoch,
          },
          observation: {
            submission: { id: factId(stableId('submission', String(i))), rev: revision },
            admittedAt: String(i + 1) as Tick, submittedAt: ago(15 - i),
            result: result === 'incorrect' ? 'incorrect' : 'correct',
            exposure: { kind: result === 'exposed' ? 'exposed' : 'independent' },
          },
          process: { helpLevel: result === 'hint' ? 'hint_l1' : 'independent' },
        })),
      });
    });
    try {
      const first = async () => (await get()).elastic!.blocks[0]!.personalSediments;
      await ask('ink_ask', 31 * 86400, '超期圈问');
      expect(await first()).toEqual([]);
      await expect(ask('ink_ask', 30, '过期授权', '9')).rejects.toThrow();
      await ask('ink_ask', 30, '这一步能约掉吗？');
      expect(await first()).toMatchObject([{ kind: 'ink_ask', text: '这一步能约掉吗？' }]);
      await ask('voice_ask', 25, '引用原文\n\n为什么可以忽略摩擦力？\n\n我觉得它会改变总动量。');
      expect(await first()).toMatchObject([{ kind: 'voice_ask', text: '为什么可以忽略摩擦力？ 我觉得它会改变总动量。' }]);
      await ask(
        'voice_ask', 20, '引用上段\n\n引用下段\n\n为什么守恒？\n\n再举个反例。', '0',
        '为什么守恒？\n\n再举个反例。',
      );
      expect(await first()).toMatchObject([{ kind: 'voice_ask', text: '为什么守恒？ 再举个反例。' }]);
      expect((await get(page.rev)).elastic!.blocks[0]!.personalSediments).toEqual([]);
      results.push('correct', 'correct', 'repeat');
      expect(await first()).toHaveLength(1);
      results.push('correct');
      expect(await first()).toEqual([]);
      for (const interruption of ['incorrect', 'exposed', 'hint'] as const) {
        results.push(interruption, 'correct', 'correct');
        expect(await first()).toHaveLength(1);
      }
      for (const phase of ['converge', 'shield']) {
        campaign.phase = phase;
        expect((await get()).elastic!.recommendedZoom).toBe(2);
      }
      await handle({
        type: 'content.setTextbookTeaching', purpose: 'storage', requestId: 'revoke-page-man139',
        input: { id: page.id, expectedRev: page.rev, enabled: false },
      });
      expect(await first()).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  }, { postgres: false });
}, 20_000);
