import { describe, expect, it } from 'vitest';
import { commandId as cmdId, factId, type Db, type Revision, recordCompletedEffect } from '@mangekyo/kernel/host-api';
import { createResearchPage, researchDatabase, tbPage } from './fixtures/research-pg.ts';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { researchSettingsId, stableId, studioLearner } from '../../core/identity.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { OVERNIGHT_WINDOW_MS, openOvernightDigest } from '../overnight-digest.ts';

const NOW = Date.parse('2026-12-09T08:00:00.000Z');
const fid = (tag: string) => factId(stableId('man112', tag));

function spend(db: Db, ownerId: string, at: number, usd: number, label = 'research-worker-v1') {
  return db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
    ownerKind: 'session', ownerId, stepKey: label, label, input: {}, result: { at },
    budgetRoute: 'test-route', reservedUsdMicros: usd, actualUsdMicros: usd,
  })));
}

const open = (db: Db, now = NOW) => openOvernightDigest({ db, learner: studioLearner, now: () => now });
const withDigestDatabase = (run: (db: Db) => Promise<void>) =>
  () => researchDatabase(run);
type CreatePage = (tag: string, title: string, at?: number) => ReturnType<typeof createResearchPage>;
const withTextbooks = (key: string, run: (db: Db, create: CreatePage) => Promise<void>) =>
  withDigestDatabase(async db => {
    const mods = await loadStudioTestModules('activity', 'companion', 'content');
    const { sendAs } = studioTestCommands(db, mods, key, 'storage');
    const create: CreatePage = (tag, title, at = NOW - 1_000) =>
      createResearchPage(db, sendAs, tag, fid(tag), title, title + ' 正文', at);
    await run(db, create);
  });

describe('MAN-112 overnight digest: green tier-1 outcomes, real effects spend, 24h persistent undo, pause', () => {
  it('无后台产出时仍按实际调用计费，排除本人原创、前台和未来账单',
    withDigestDatabase(async db => {
      const mods = await loadStudioTestModules('activity', 'companion', 'content');
      const { sendAs } = studioTestCommands(db, mods, 'man112-empty', 'storage');
      await createResearchPage(db, sendAs, 'mine', fid('mine'), '我自己写的章节', '本人原创', NOW - 1_000, 'learner');
      await spend(db, 'todo', NOW - 1_000, 30_000);
      await spend(db, 'foreground', NOW - 500, 50_000, 'teaching-model');
      await spend(db, 'future', NOW + 1, 100_000);
      const digest = await open(db).read();
      expect([digest.outcomes, digest.paused]).toEqual([[], false]);
      expect(digest.spentUsd).toBeCloseTo(0.03, 6);
    }), 20_000);

  it('links a maintenance note to the companion command that created it', withDigestDatabase(async db => {
    const { sendAs } = studioTestCommands(db, await loadStudioTestModules('activity'), 'man112-prep', 'storage');
    const id = fid('prep');
    const receipt = await sendAs('activity.saveWorkspaceEntry', 'prep', {
      id, purpose: 'storage', basis: [],
      entry: { kind: 'page', title: '课前笔记', body: '先回顾导数定义', links: [], tags: ['maintenance', 'prep-note'] },
    }, 'companion');
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
      ownerKind: 'session', ownerId: 'maintenance', stepKey: 'prep', label: 'knowledge-maintenance-v1',
      input: {}, result: { ranAtMs: NOW, prepNoteId: id },
    })));
    expect((await open(db).read()).outcomes).toMatchObject([{
      kind: 'prep_note', title: '课前笔记', href: `/materials/records/${id}`, undoToken: receipt.commandId,
    }]);
  }), 20_000);

  it('caps outcomes at 2 ranked by value and sums only 24h settled effects spend',
    withTextbooks('man112-cap', async (db, create) => {
      const first = await create('tb0', '第一 chapter', NOW - 180_000);
      const firstToken = (await open(db).read()).outcomes[0]?.undoToken;
      expect(firstToken).toBe(first.commandId);
      await create('tb1', '第二 chapter', NOW - 120_000);
      await create('tb2', '第三 chapter', NOW - 60_000);
      await spend(db, 'recent', NOW - 30_000, 12_345);
      await spend(db, 'stale', NOW - OVERNIGHT_WINDOW_MS - 1, 99_000);
      const digest = await open(db).read();
      expect(digest.outcomes.map(o => o.title)).toEqual(['第三 chapter', '第二 chapter']);
      expect(digest.outcomes[0]).toMatchObject({
        did: '备好了一章活教材', href: `/textbooks/page#textbook=${digest.outcomes[0]!.id}`,
      });
      expect(digest.outcomes.every(o => o.undoToken && o.changedAt && o.rev === 1)).toBe(true);
      expect(digest.spentUsd).toBeCloseTo(0.012345, 6);
      await expect(open(db).undo({ undo_token: firstToken })).resolves.toMatchObject({ status: 'undone' });
    }), 20_000);

  it('undoes atomically via kernel undoCommand from a fresh instance (survives refresh), and enforces the 24h window',
    withTextbooks('man112-undo', async (db, create) => {
      const { id } = await create('tbundo', '可撤回章节');
      const token = (await open(db).read()).outcomes[0]!.undoToken;
      const state = async () => (await db.query<{ state: string }>(
        'SELECT state FROM commands WHERE learner_id=$1 AND id=$2', [studioLearner, token],
      )).rows[0]!.state;
      await expect(open(db, NOW + OVERNIGHT_WINDOW_MS).undo({ undo_token: token }))
        .rejects.toMatchObject({ status: 404 });
      expect(await state()).toBe('done');
      for (const [undo_token, status] of [['not-a-command', 400], [cmdId(stableId('foreign')), 404]] as const) {
        await expect(open(db).undo({ undo_token })).rejects.toMatchObject({ status });
      }
      const later = open(db, NOW + 3_600_000);
      expect(await later.undo({ undo_token: token, requestId: 'man112-undo-1' }))
        .toMatchObject({ status: 'undone', ref: { id, rev: 2 } });
      expect([await state(), (await later.read()).outcomes]).toEqual(['undone', []]);
      const retracted = await db.query<{ kind: string }>(
        'SELECT kind FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND rev=2', [studioLearner, id],
      );
      expect(retracted.rows[0]!.kind).toBe('retraction');
      await expect(later.undo({ undo_token: token, requestId: 'man112-undo-2' }))
        .rejects.toMatchObject({ status: 404 });
      await create('tblate', '过期章节', NOW - 500);
      expect((await open(db, NOW + OVERNIGHT_WINDOW_MS + 2_000).read()).outcomes).toEqual([]);
    }), 20_000);

  it('maps a later revision to a friendly 409 instead of a bare kernel conflict',
    withTextbooks('man112-conflict', async (db, create) => {
      const { id } = await create('tbconflict', '将被后续修订');
      const token = (await open(db).read()).outcomes[0]!.undoToken;
      await factWriter(db, { learner: studioLearner, purpose: 'storage' })([{
        kind: 'correct', id, expectedRev: 1 as Revision,
        data: tbPage('本人改写后的标题', '本人改写后的正文'),
      }], 1);
      await expect(open(db).undo({ undo_token: token })).rejects.toMatchObject({ status: 409 });
    }), 20_000);

  it('mirrors research settings pause and honours disable→enable round trips through the existing configure command',
    withDigestDatabase(async db => {
      const mods = await loadStudioTestModules('companion');
      const { send } = studioTestCommands(db, mods, 'man112-pause', 'background-research');
      expect((await open(db).read()).paused).toBe(false);
      const care = openOvernightDigest({ db, learner: studioLearner, carePaused: async () => true });
      expect(await care.read()).toMatchObject({ paused: true, carePaused: true });
      for (const [key, revision, enabled] of [['off', 0, false], ['on', 1, true]] as const) {
        await send('companion.configureResearch', key, { id: researchSettingsId, revision, enabled });
        expect((await open(db).read()).paused).toBe(!enabled);
      }
    }), 20_000);
});
