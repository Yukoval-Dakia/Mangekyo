import { describe, expect, it } from 'vitest';
import { commandId as cmdId, factId, type Db, type Revision, type Tick, recordCompletedEffect } from '@mangekyo/kernel/host-api';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { researchSettingsId, stableId, studioLearner } from '../../core/identity.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { OVERNIGHT_WINDOW_MS, openOvernightDigest } from '../overnight-digest.ts';

const NOW = Date.parse('2026-12-09T08:00:00.000Z');
const fid = (tag: string) => factId(stableId('man112', tag));

async function seedEffect(db: Db, spec: { readonly label: string; readonly ownerId: string; readonly at: number; readonly usd?: number }) {
  await db.tx({ learner: studioLearner }, tx =>
    tx.withLearnerWrite((tick: Tick) =>
      recordCompletedEffect(tx, tick, {
        ownerKind: 'session', ownerId: spec.ownerId, stepKey: spec.label, label: spec.label, input: {},
        result: { at: spec.at },
        ...(spec.usd === undefined ? {} : { budgetRoute: 'test-route', reservedUsdMicros: spec.usd, actualUsdMicros: spec.usd }),
      })));
}

async function seedCompanionTextbook(
  send: (type: string, key: string, input: unknown, actor?: 'learner' | 'companion') => Promise<{ state: string; commandId: string }>,
  tag: string, title: string,
) {
  const id = fid(tag);
  const receipt = await send('content.createTextbookPage', tag, {
    id, clientEditSeq: 0, purpose: ['storage', 'teaching'],
    page: { title, blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: `${title} 正文` } }] },
  }, 'companion');
  expect(receipt.state).toBe('done');
  // 与生产一致：background-textbook-created-v1 效果的 ownerId 即落库命令 ID。
  return { id, commandId: receipt.commandId };
}

const open = (db: Db, now = NOW) => openOvernightDigest({ db, learner: studioLearner, now: () => now });

describe('MAN-112 overnight digest: green tier-1 outcomes, real effects spend, 24h persistent undo, pause', () => {
  it('returns no outcomes when nothing substantive was produced off-screen (tool-call spend is still reported honestly)', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const mods = await loadStudioTestModules('activity', 'companion', 'content');
      const { sendAs } = studioTestCommands(db, mods, 'man112-empty', 'storage');
      const mine = await sendAs('content.createTextbookPage', 'mine', {
        id: fid('mine'), clientEditSeq: 0, purpose: ['storage', 'teaching'],
        page: { title: '我自己写的章节', blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '本人原创' } }] },
      });
      await seedEffect(db, { label: 'background-textbook-created-v1', ownerId: mine.commandId, at: NOW - 1_000 });
      // 纯工具调用流水（无实质产物）不计入成果，但其真实花费仍如实汇总。
      await seedEffect(db, { label: 'research-worker-v1', ownerId: 'todo', at: NOW - 1_000, usd: 30_000 });
      await seedEffect(db, { label: 'teaching-model', ownerId: 'foreground', at: NOW - 500, usd: 50_000 });
      await seedEffect(db, { label: 'research-worker-v1', ownerId: 'future', at: NOW + 1, usd: 100_000 });
      const digest = await open(db).read();
      expect(digest.outcomes).toEqual([]);
      expect(digest.spentUsd).toBeCloseTo(0.03, 6);
      expect(digest.paused).toBe(false);
    }, { postgres: Boolean(testDatabaseUrl) });
  }, 20_000);

  it('links a maintenance note to the companion command that created it', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const mods = await loadStudioTestModules('activity');
      const { sendAs } = studioTestCommands(db, mods, 'man112-prep', 'storage');
      const id = fid('prep');
      const receipt = await sendAs('activity.saveWorkspaceEntry', 'prep', {
        id, purpose: 'storage', basis: [],
        entry: { kind: 'page', title: '课前笔记', body: '先回顾导数定义', links: [], tags: ['maintenance', 'prep-note'] },
      }, 'companion');
      await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
        recordCompletedEffect(tx, tick, {
          ownerKind: 'session', ownerId: 'maintenance', stepKey: 'prep', label: 'knowledge-maintenance-v1',
          input: {}, result: { ranAtMs: NOW, prepNoteId: id },
        })));
      expect((await open(db).read()).outcomes).toMatchObject([{
        kind: 'prep_note', title: '课前笔记', href: `/materials/records/${id}`, undoToken: receipt.commandId,
      }]);
    }, { postgres: Boolean(testDatabaseUrl) });
  }, 20_000);

  it('caps outcomes at 2 ranked by value and sums only 24h settled effects spend', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const mods = await loadStudioTestModules('activity', 'companion', 'content');
      const { sendAs } = studioTestCommands(db, mods, 'man112-cap', 'storage');
      let firstToken: string | undefined;
      for (const [i, title] of ['第一 chapter', '第二 chapter', '第三 chapter'].entries()) {
        const { commandId } = await seedCompanionTextbook(sendAs, `tb${i}`, title);
        await seedEffect(db, { label: 'background-textbook-created-v1', ownerId: commandId, at: NOW - (3 - i) * 60_000 });
        if (i === 0) firstToken = (await open(db).read()).outcomes[0]?.undoToken;
      }
      await seedEffect(db, { label: 'research-worker-v1', ownerId: 'recent', at: NOW - 30_000, usd: 12_345 });
      await seedEffect(db, { label: 'research-worker-v1', ownerId: 'stale', at: NOW - OVERNIGHT_WINDOW_MS - 1, usd: 99_000 });
      const digest = await open(db).read();
      expect(digest.outcomes).toHaveLength(2);
      // 三章同价，按价值排序后最近的在前，硬顶只返回 2 条。
      expect(digest.outcomes.map(o => o.title)).toEqual(['第三 chapter', '第二 chapter']);
      expect(digest.outcomes[0]).toMatchObject({
        did: '备好了一章活教材', href: `/textbooks/page#textbook=${digest.outcomes[0]!.id}`,
      });
      expect(digest.outcomes.every(o => o.undoToken && o.changedAt && o.rev === 1)).toBe(true);
      expect(digest.spentUsd).toBeCloseTo(0.012345, 6);
      await expect(open(db).undo({ undo_token: firstToken })).resolves.toMatchObject({ status: 'undone' });
    }, { postgres: Boolean(testDatabaseUrl) });
  }, 20_000);

  it('undoes atomically via kernel undoCommand from a fresh instance (survives refresh), and enforces the 24h window', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const mods = await loadStudioTestModules('activity', 'companion', 'content');
      const { sendAs } = studioTestCommands(db, mods, 'man112-undo', 'storage');
      const { id, commandId } = await seedCompanionTextbook(sendAs, 'tbundo', '可撤回章节');
      await seedEffect(db, { label: 'background-textbook-created-v1', ownerId: commandId, at: NOW - 1_000 });
      const token = (await open(db).read()).outcomes[0]!.undoToken;
      await expect(open(db, NOW + OVERNIGHT_WINDOW_MS).undo({ undo_token: token })).rejects.toMatchObject({ status: 404 });
      const state = async () => (await db.query<{ state: string }>(
        'SELECT state FROM commands WHERE learner_id=$1 AND id=$2', [studioLearner, token],
      )).rows[0]!.state;
      expect(await state()).toBe('done');
      await expect(open(db).undo({ undo_token: 'not-a-command' })).rejects.toMatchObject({ status: 400 });
      await expect(open(db).undo({ undo_token: cmdId(stableId('foreign')) })).rejects.toMatchObject({ status: 404 });
      // 跨页面刷新 / 进程重启：全新实例仅凭持久化 undo_token 原子撤销。
      const receipt = await open(db, NOW + 3_600_000).undo({ undo_token: token, requestId: 'man112-undo-1' });
      expect(receipt).toMatchObject({ status: 'undone', ref: { id, rev: 2 } });
      expect(await state()).toBe('undone');
      expect((await open(db, NOW + 3_600_000).read()).outcomes).toEqual([]);
      const retracted = await db.query<{ kind: string }>(
        'SELECT kind FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND rev=2', [studioLearner, id],
      );
      expect(retracted.rows[0]!.kind).toBe('retraction');
      await expect(open(db, NOW + 3_600_000).undo({ undo_token: token, requestId: 'man112-undo-2' }))
        .rejects.toMatchObject({ status: 404 });
      const late = await seedCompanionTextbook(sendAs, 'tblate', '过期章节');
      await seedEffect(db, { label: 'background-textbook-created-v1', ownerId: late.commandId, at: NOW - 500 });
      expect((await open(db, NOW + OVERNIGHT_WINDOW_MS + 2_000).read()).outcomes).toEqual([]);
    }, { postgres: Boolean(testDatabaseUrl) });
  }, 20_000);

  it('maps a later revision to a friendly 409 instead of a bare kernel conflict', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const mods = await loadStudioTestModules('activity', 'companion', 'content');
      const { sendAs } = studioTestCommands(db, mods, 'man112-conflict', 'storage');
      const { id, commandId } = await seedCompanionTextbook(sendAs, 'tbconflict', '将被后续修订');
      await seedEffect(db, { label: 'background-textbook-created-v1', ownerId: commandId, at: NOW - 1_000 });
      const token = (await open(db).read()).outcomes[0]!.undoToken;
      await factWriter(db, { learner: studioLearner, purpose: 'storage' })([{
        kind: 'correct', id, expectedRev: 1 as Revision,
        data: { title: '本人改写后的标题', blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '本人改写后的正文' } }] },
      }], 1);
      await expect(open(db).undo({ undo_token: token })).rejects.toMatchObject({ status: 409 });
    }, { postgres: Boolean(testDatabaseUrl) });
  }, 20_000);

  it('mirrors research settings pause and honours disable→enable round trips through the existing configure command', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const [companion] = await loadStudioTestModules('companion');
      const { send } = studioTestCommands(db, [companion], 'man112-pause', 'background-research');
      expect((await open(db).read()).paused).toBe(false);
      const care = openOvernightDigest({ db, learner: studioLearner, carePaused: async () => true });
      expect(await care.read()).toMatchObject({ paused: true, carePaused: true });
      await send('companion.configureResearch', 'off', { id: researchSettingsId, revision: 0, enabled: false });
      expect((await open(db).read()).paused).toBe(true);
      await send('companion.configureResearch', 'on', { id: researchSettingsId, revision: 1, enabled: true });
      expect((await open(db).read()).paused).toBe(false);
    }, { postgres: Boolean(testDatabaseUrl) });
  }, 20_000);
});
