import { expect } from 'vitest';
import { commandId, eraseOriginal, factId } from '@mangekyo/kernel/host-api';
import { interventionLiftType, playbookLiftMethod, playbookLiftSlotKey } from '@mangekyo/module-learner/views/playbook';
import { openCarePause } from '../../core/care-pause.ts';
import { createHostCoreRoutePack } from '../../core/routes.ts';
import { studioLearner, stableId } from '../../core/identity.ts';
import { createExportRoutePack } from '../../research/study-folio.ts';
import { createHostCoreHttp } from '../http.ts';
import { closeServer, freePort, listenLoopback } from './fixtures/studio-http.ts';
import { seedDerivationSlot, seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';

studioPgTest('MAN-138 手账复核当前用途、作者、实证及墓碑，归档仍可取回仅保存记录', async db => {
  const id = (key: string) => factId(stableId('folio', key));
  const scope = { learner: studioLearner };
  const page = (text: string) => ({
    title: '不应导出整本教材', updatedAt: '2026-03-01T10:00:00.000Z',
    blocks: [{ id: 'block-x', parentId: null, body: { kind: 'text', text: `[pin:${text}] 不导出普通段落` } }],
  });
  const allUse = ['storage', 'teaching', 'background-research'];
  const [activity, companion] = await loadStudioTestModules('activity', 'companion');
  const { send } = studioTestCommands(db, [activity], 'folio', 'storage');
  await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
    for (const [key, text, purpose] of [
      ['ok', '选择参照系', allUse], ['save', '仅保存教材', ['storage']], ['turn', '私密回合', ['teaching', 'turn_only']],
      ['temp', '临时保留', ['teaching', 'ephemeral_24h']], ['tomb', '墓碑正文', allUse], ['ai', '同伴生成批注', allUse],
    ] as const) {
      await seedStudioFact(tx, tick, id(key), 'content.textbookPage', page(text), [...purpose], {
        author: key === 'ai' ? 'companion' : 'learner',
      });
    }
    const marked = page('提炼条件');
    marked.blocks[0]!.body.text += ` [margin:要先看量纲]`;
    marked.blocks.push({ id: 'secret', parentId: null, body: { kind: 'text', text: `[margin:${id('tomb')}]` } });
    await seedStudioFact(tx, tick, id('margin'), 'content.textbookPage', marked, allUse);
    await tx.insert('tombstones', { learner_id: studioLearner, id: id('tomb'), kind: 'fact', generation: tick });
    const directive = { text: '先让我复述一遍', status: 'active' };
    await seedStudioFact(tx, tick, id('rule'), 'companion.standingDirective', directive, ['storage', 'background-research']);
    await seedStudioFact(tx, tick, id('paused'), 'companion.standingDirective', { text: '暂停的嘱托', status: 'paused' }, allUse);
    for (const key of ['note', 'verify']) {
      const markdown = key === 'note' ? '先列出守恒条件' : '不导出验证原文';
      await seedStudioFact(tx, tick, id(key), 'activity.organizerNote', { title: '笔记', markdown, source: null }, allUse, {
        sticky: key === 'note',
      });
    }
    const identity = { version: 1, polarity: 'effective', strategyId: 'strategy-private' };
    const ref = (key: string) => ({ id: id(key), rev: 1, accessEpoch: '0' });
    const at = '2026-04-04T00:00:00.000Z';
    const summary = { verdict: 'verified', muHat: 0.2, probPositive: 0.95, nEff: 10, distinctDays: 5, computedAt: at, lastEvidenceAt: at };
    await seedStudioFact(tx, tick, id('pb'), 'learner.playbook', {
      ...identity, scope: {}, status: 'verified', lift: summary, preconditions: ['条件'], counterexamples: [],
      action_how: ['验算时做量纲检查'], exit_conditions: ['已验算'],
      reflection: { rationale: '内部记录', metric: '内部指标', evidence_refs: [ref('note')] },
    }, allUse);
    await seedDerivationSlot(tx, tick, {
      id: id('lift'), slotType: interventionLiftType, slotKey: playbookLiftSlotKey(id('pb'), 1), deriver: playbookLiftMethod,
      value: { kind: 'value', value: { ...identity, playbookId: id('pb'), summary, verificationRefs: [ref('verify')] } },
      manifest: { version: 1, learner: studioLearner, purpose: 'background-research', gatherTick: tick,
        inputs: [{ kind: 'fact', ...ref('verify'), mode: 'following' }] },
    });
    const teachId = { version: 1, polarity: 'effective', strategyId: 'strategy-teach' };
    await seedStudioFact(tx, tick, id('pbTeach'), 'learner.playbook', {
      ...teachId, scope: {}, status: 'verified', lift: summary, preconditions: ['条件'], counterexamples: [],
      action_how: ['画图前先标定正方向'], exit_conditions: ['已验算'],
      reflection: { rationale: '内部记录', metric: '内部指标', evidence_refs: [ref('note')] },
    }, allUse);
    await seedDerivationSlot(tx, tick, {
      id: id('liftTeach'), slotType: interventionLiftType, slotKey: playbookLiftSlotKey(id('pbTeach'), 1),
      deriver: playbookLiftMethod,
      value: { kind: 'value', value: { ...teachId, playbookId: id('pbTeach'), summary, verificationRefs: [ref('verify')] } },
      manifest: { version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick,
        inputs: [{ kind: 'fact', ...ref('verify'), mode: 'following' }] },
    });
  }));
  const port = await freePort();
  const core = createHostCoreRoutePack({ db, carePause: openCarePause(db, companion) });
  const server = createHostCoreHttp({ port, routePacks: [core, createExportRoutePack(db)] });
  await listenLoopback(server, port);
  const get = (path = '/api/export?format=folio') => fetch(`http://127.0.0.1:${port}${path}`);
  try {
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/markdown; charset=utf-8');
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    const text = await response.text();
    for (const excerpt of ['选择参照系', '先列出守恒条件', '验算时做量纲检查', '画图前先标定正方向', '先让我复述一遍']) {
      expect(text).toContain(excerpt);
    }
    expect(text).toContain('要先看量纲');
    expect(text).not.toContain(id('tomb').slice(0, 20));
    expect(text).not.toMatch(/仅保存教材|私密回合|临时保留|墓碑正文|同伴生成批注|不导出|内部|暂停|strategy|[a-z\d]{26}/i);
    expect(decodeURIComponent(response.headers.get('Content-Disposition')!)).toContain('学习手账-2026-03-01至2026-04-04.md');
    await send('activity.setWorkspaceTeaching', 'withdraw', { id: id('verify'), expectedRev: 1, enabled: false });
    const withdrawnText = await (await get()).text();
    expect(withdrawnText).not.toContain('验算时做量纲检查');
    expect(withdrawnText).not.toContain('画图前先标定正方向');
    await eraseOriginal(db, scope, {
      actor: 'learner', confirmed: true, requestId: commandId(stableId('folio-erase')), root: id('ok'), expectedRev: 1,
    }, async () => ({ ids: [id('ok')], commandTypes: [] }), async () => {});
    const erased = await get();
    expect(await erased.text()).not.toContain('选择参照系');
    expect(erased.headers.get('X-Deletion-Watermark')).not.toBe(response.headers.get('X-Deletion-Watermark'));
    for (const path of ['/api/data/export', '/api/export']) {
      const archive = await get(path);
      expect(archive.headers.get('Content-Type')).toContain('application/json');
      const name = path === '/api/export' ? /mangekyo-archive\.json/ : /mangekyo-export-\d{4}-\d\d-\d\d\.json/;
      expect(archive.headers.get('Content-Disposition')).toMatch(name);
      const content = await archive.text();
      expect(JSON.parse(content).schemaVersion).toBe('mangekyo.learner-archive.v1');
      expect(content).toContain('仅保存教材');
      expect(content).not.toMatch(/选择参照系|墓碑正文|临时保留/);
    }
  } finally {
    await closeServer(server);
  }
});
