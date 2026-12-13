import { expect, it } from 'vitest';
import { factId, readLearnerClock } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { mutateFactAccess, seedStudioFact, simpleQuestionAsset } from '../../companion/test/fixtures/studio-pg.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { openTransparency } from '../transparency.ts';

const id = (key: string) => factId(stableId('man118', key));
const scope = { learner: studioLearner };
const endpoint = (kind: string, key: string, blockId?: string) => ({
  kind, sourceUse: { id: id(key), rev: 1, accessEpoch: '0' }, ...(blockId ? { blockId } : {}),
});
const grant = ['storage', 'teaching'];
const block = (text: string) => ({ id: 'main', parentId: null, body: { kind: 'text', text } });

it('MAN-118 checks learner authorship, teaching grants on the entire path, and retraction on every graph read', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
      const put = (key: string, type: string, value: object, purpose = grant, sticky = false) =>
        seedStudioFact(tx, tick, id(key), type, value, purpose, { sticky });
      const to = endpoint('concept', 'speed');
      const connect = (from: ReturnType<typeof endpoint>, purpose = grant) =>
        put('edge-' + from.sourceUse.id, 'content.knowledgeEdge', {
          from, to, kind: from.kind === 'question' ? 'targets_concept' : 'explains',
          scope: '运动', sourceUses: [from.sourceUse, to.sourceUse],
        }, purpose);
      await put('speed', 'content.asset', { kind: 'concept', title: '速度', blocks: [] });
      for (const [key, text] of [
        ['a', '速度（v）：位移与时间之比。考纲：必考。'],
        ['b', '速度（u）：位移与时间之比。考纲：选考。'],
        ['c', '[pin:先看方向。再看大小。] 速度有方向。'],
        ['secret', '[pin:未授权原话] 仅保存。'],
        ['hidden', '[pin:未授权关联] 仅保存关联。'],
      ] as const) {
        await put(key, 'content.textbookPage', { title: key, blocks: [block(text)] }, key === 'secret' ? ['storage'] : grant);
        await connect(endpoint('chapter', key, 'main'), key === 'hidden' ? ['storage'] : grant);
      }
      await put('q', 'content.asset', simpleQuestionAsset('计算速度'));
      await connect(endpoint('question', 'q'));
      for (const purposePreset of ['turn_only', 'save_only', 'ephemeral_24h']) {
        await put(purposePreset, 'activity.organizerNote', { title: '私密', text: '不要投影', purposePreset }, grant, true);
        await connect(endpoint('note', purposePreset));
      }
    }));
    const api = openTransparency(db);
    const read = async () => (await api.knowledgeGraph()).nodes.find(node => node.id === id('speed'))?.evolution;
    const before = await db.snapshot(scope, readLearnerClock);
    const card = await read();
    expect(card).toMatchObject({
      mode: 'compressed',
      idea: { text: '先看方向。', target: { id: id('c'), blockId: 'main', rev: 1 }, canEditInPlace: true },
      steps: [{ kind: 'notation' }, { kind: 'scope' }],
    });
    expect(JSON.stringify(card)).not.toMatch(/未授权|私密|不要投影/);
    if (card?.mode !== 'compressed') throw new Error('未压缩');
    expect(card.active.map(item => item.id).sort()).toEqual(['a', 'b', 'c', 'q'].map(id).sort());
    expect(await db.snapshot(scope, readLearnerClock)).toBe(before);
    await mutateFactAccess(db, id('c'), { purpose: ['storage'] });
    expect(await read()).toEqual({ mode: 'compact' });
    await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
      const from = endpoint('note', 'sticky');
      const to = endpoint('concept', 'speed');
      await seedStudioFact(tx, tick, id('sticky'), 'activity.organizerNote', {
        title: '自留笔记', markdown: '位移先定正方向。保留后一句。', source: null,
      }, grant, { sticky: true });
      await seedStudioFact(tx, tick, id('sticky-link'), 'content.knowledgeEdge', {
        kind: 'explains', from, to, scope: '运动', sourceUses: [from.sourceUse, to.sourceUse],
      }, grant);
    }));
    expect(await read()).toMatchObject({ mode: 'compressed', idea: { text: '位移先定正方向。', canEditInPlace: true } });
    await mutateFactAccess(db, id('sticky'), { retract: true });
    await mutateFactAccess(db, id('c'), { purpose: grant });
    expect(await read()).toMatchObject({ mode: 'compressed' });
    await mutateFactAccess(db, id('edge-' + id('a')), { retract: true });
    expect(await read()).toEqual({ mode: 'compact' });
  }, { postgres: false });
});

it('uses only linked passages across months and never attributes an authored suggestion to the learner', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
      const to = endpoint('concept', 'speed');
      await seedStudioFact(tx, tick, id('speed'), 'content.asset', { kind: 'concept', title: '速度', blocks: [] }, grant);
      for (const month of ['01', '02']) {
        const from = endpoint('chapter', month, 'main');
        await seedStudioFact(tx, tick, id(month), 'content.textbookPage', {
          title: month + ' 月讲义', updatedAt: `2026-${month}-10T12:00:00Z`,
          blocks: [
            { ...block('[pin:其他概念的图钉] 无关联段落。'), id: 'other' },
            block(month === '01' ? '先比较位移。' : '[pin:模型的建议] 再比较时间。第二句。'),
          ],
        }, grant, { author: month === '01' ? 'learner' : 'companion' });
        await seedStudioFact(tx, tick, id('link-' + month), 'content.knowledgeEdge', {
          kind: 'explains', from, to, scope: '运动', sourceUses: [from.sourceUse, to.sourceUse],
        }, grant);
      }
    }));
    const api = openTransparency(db);
    const card = (await api.knowledgeGraph()).nodes[0]?.evolution;
    expect(card).toMatchObject({
      mode: 'compressed', idea: { text: '再比较时间。', target: { id: id('02'), blockId: 'main' } },
      steps: [{ month: '2026-01' }, { month: '2026-02' }],
      active: [{ id: id('02') }], settled: [{ id: id('01') }],
    });
    expect(JSON.stringify(card)).not.toMatch(/其他概念|模型的建议|第二句/);
    await mutateFactAccess(db, id('01'), { bumpEpoch: true });
    expect((await api.knowledgeGraph()).nodes[0]?.evolution).toEqual({ mode: 'compact' });
  }, { postgres: false });
});

it('reads and targets learner thought-pin child blocks saved under linked non-text blocks', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
      const to = endpoint('concept', 'momentum');
      await seedStudioFact(tx, tick, id('momentum'), 'content.asset', { kind: 'concept', title: '动量', blocks: [] }, grant);
      for (const month of ['01', '02']) {
        const from = endpoint('chapter', 'f-' + month, 'eq');
        await seedStudioFact(tx, tick, id('f-' + month), 'content.textbookPage', {
          title: month + ' 月公式页', updatedAt: `2026-${month}-10T12:00:00Z`,
          blocks: [
            { id: 'eq', parentId: null, body: { kind: 'formula', latex: 'p = mv' } },
            ...(month === '02'
              ? [{ id: 'eq-pin', parentId: 'eq', body: { kind: 'text', text: '[pin:动量是矢量注意正方向]' } }]
              : []),
          ],
        }, grant, { author: 'learner' });
        await seedStudioFact(tx, tick, id('link-f-' + month), 'content.knowledgeEdge', {
          kind: 'explains', from, to, scope: '力学', sourceUses: [from.sourceUse, to.sourceUse],
        }, grant);
      }
    }));
    const api = openTransparency(db);
    const card = (await api.knowledgeGraph()).nodes.find(node => node.id === id('momentum'))?.evolution;
    expect(card).toMatchObject({
      mode: 'compressed',
      idea: { text: '动量是矢量注意正方向', target: { id: id('f-02'), blockId: 'eq-pin', rev: 1 }, canEditInPlace: true },
    });
  }, { postgres: false });
});

it('attributes each block thought pin to the revision that wrote it rather than the page latest author', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
      const to = endpoint('concept', 'impulse');
      await seedStudioFact(tx, tick, id('impulse'), 'content.asset', { kind: 'concept', title: '冲量', blocks: [] }, grant);
      // 1) Companion authors rev 1 with a pin; learner edits another block in rev 2 -> companion pin must NOT become learner idea.
      const p1 = {
        title: '同伴草稿', updatedAt: '2026-03-10T12:00:00Z',
        blocks: [
          block('[pin:同伴建议的图钉] 冲量等于力乘时间。'),
          { id: 'side', parentId: null, body: { kind: 'text', text: '旧旁注。' } },
        ],
      };
      await seedStudioFact(tx, tick, id('p-comp'), 'content.textbookPage', p1, grant, { author: 'companion' });
      const p1Rev2 = {
        ...p1, updatedAt: '2026-03-12T12:00:00Z',
        blocks: [p1.blocks[0]!, { id: 'side', parentId: null, body: { kind: 'text', text: '本人改了另一段。' } }],
      };
      await tx.insert('fact_revs', {
        learner_id: studioLearner, fact_id: id('p-comp'), rev: 2, kind: 'value', author: 'learner',
        purpose: grant, sticky: false, command_id: id('p-comp-r2'), tick, data: JSON.stringify(p1Rev2),
      });
      await tx.query(
        'UPDATE facts SET current_rev=2, changed_tick=$2 WHERE learner_id=$1 AND id=$3',
        [studioLearner, tick, id('p-comp')],
      );
      // 2) Learner authors rev 1 with a pin; companion edits another block in rev 2 -> learner pin must STAY attributed to learner.
      const p2 = {
        title: '本人笔记', updatedAt: '2026-02-10T12:00:00Z',
        blocks: [
          block('[pin:先看合外力方向再算冲量] 冲量是矢量。'),
          { id: 'side', parentId: null, body: { kind: 'text', text: '旧旁注。' } },
        ],
      };
      await seedStudioFact(tx, tick, id('p-mine'), 'content.textbookPage', p2, grant, { author: 'learner' });
      const p2Rev2 = {
        ...p2, updatedAt: '2026-02-12T12:00:00Z',
        blocks: [p2.blocks[0]!, { id: 'side', parentId: null, body: { kind: 'text', text: '同伴补了另一段。' } }],
      };
      await tx.insert('fact_revs', {
        learner_id: studioLearner, fact_id: id('p-mine'), rev: 2, kind: 'value', author: 'companion',
        purpose: grant, sticky: false, command_id: id('p-mine-r2'), tick, data: JSON.stringify(p2Rev2),
      });
      await tx.query(
        'UPDATE facts SET current_rev=2, changed_tick=$2 WHERE learner_id=$1 AND id=$3',
        [studioLearner, tick, id('p-mine')],
      );
      for (const key of ['p-comp', 'p-mine'] as const) {
        const from = endpoint('chapter', key, 'main');
        await seedStudioFact(tx, tick, id('link-' + key), 'content.knowledgeEdge', {
          kind: 'explains', from, to, scope: '力学', sourceUses: [from.sourceUse, to.sourceUse],
        }, grant);
      }
    }));
    const api = openTransparency(db);
    const card = (await api.knowledgeGraph()).nodes.find(node => node.id === id('impulse'))?.evolution;
    expect(card).toMatchObject({
      mode: 'compressed',
      idea: { text: '先看合外力方向再算冲量', target: { id: id('p-mine'), blockId: 'main', rev: 2 }, canEditInPlace: true },
    });
    expect(JSON.stringify(card)).not.toContain('同伴建议的图钉');
  }, { postgres: false });
});
