import { expect, it } from 'vitest';
import { factId, type FactId } from '../../../kernel/src/declarations/ids.ts';
import type { Db } from '../../../kernel/src/db/types.ts';
import { expireGardeningJournal, readRetrievalTierCounts, reclassifyRetrievalTiers } from '../../../kernel/src/retrieval-tiers.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { mistakeCrystalType } from '../../../modules/companion/mistake-crystal-def.ts';
import { GARDENING_GREEN_LABEL, gardeningOwnerId, readGardeningEffects } from '../../../modules/companion/kb-gardening-host.ts';
import { diagnosisCrystals, readMistakeCrystals } from '../../../modules/companion/mistake-crystal-read.ts';
import { mentionsKeypoint } from '../../../executors/memory-engine/utilization.ts';
import { openCarePause } from '../care-pause.ts';
import { stableId, studioLearner } from '../identity.ts';
import { openSilentGardening, w4RoutePack } from '../w4-routes.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { loadStudioTestModule, studioTestCommands } from './modules.ts';

const id = (key: string) => factId(stableId('d2b', key));
const row = async (db: Db, sql: string, params: readonly unknown[] = []) => (await db.query<Record<string, unknown>>(sql, params as never)).rows[0];
const value = (db: Db, fact: FactId) => row(db, `SELECT r.data FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
  WHERE f.learner_id=$1 AND f.id=$2`, [studioLearner, fact]).then(found => found?.data as Record<string, unknown> | undefined);
const tier = (db: Db, fact: FactId) => row(db, 'SELECT tier FROM retrieval_index WHERE learner_id=$1 AND fact_id=$2', [studioLearner, fact]).then(found => found?.tier);
const gone = (db: Db, fact: FactId) => row(db, 'SELECT retracted_rev IS NOT NULL AS gone FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, fact]).then(found => found?.gone);

it.skipIf(!testDatabaseUrl)('silent gardening: alias merge, edge retirement, crystals, tiers, drafts, D06 cascade and the 7-day undo window', () =>
  withLearnerDatabase(studioLearner, async db => {
    const mods = await Promise.all(['activity', 'companion', 'content', 'learner', 'plan', 'capture'].map(loadStudioTestModule));
    const companion = mods[1]!, content = mods[2]!, learner = mods[3]!;
    const { sendAs: send } = studioTestCommands(db, mods, 'd2b', 'teaching');
    const note = id('note'), a = id('a'), b = id('b'), c = id('c'), d = id('d'), question = id('q');
    await send('activity.organizerCreateNote', 'note', { id: note, title: '微积分', markdown: '求导', materialId: null }, 'learner', 'storage');
    await send('activity.setWorkspaceTeaching', 'note-use', { id: note, expectedRev: 1, enabled: true }, 'learner', 'storage');
    const use = { id: note, rev: 2, accessEpoch: '1' };
    for (const [key, cid, name] of [['c', c, 'ProductRule'], ['d', d, 'QuotientRule']] as const)
      await send('content.createKnowledgeEntity', key, { id: cid, purpose: 'teaching', entity: { kind: 'concept', canonicalName: name, aliases: [], merged_into: null },
        resolution: { decision: 'no-match', reason: 'fixture', candidates: [], sourceUses: [use] } });
    // Legacy exact duplicates that predate the unique name claim: keep is companion-born (so the merge may add an alias),
    // and the merge side matches through an alias rather than its canonical name.
    const cRow = await row(db, 'SELECT purpose FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, c]);
    await db.tx({ learner: studioLearner }, async tx => {
      for (const [cid, data] of [[a, { kind: 'concept', title: 'ChainRule', blocks: [], aliases: [], merged_into: null }],
        [b, { kind: 'concept', title: '链式法则', blocks: [], aliases: ['ChainRule'], merged_into: null }]] as const) {
        await tx.query(`INSERT INTO facts(learner_id,id,type,current_rev,purpose,created_tick,changed_tick) VALUES ($1,$2,'content.asset',1,$3,1,1)`, [studioLearner, cid, cRow!.purpose as readonly string[]]);
        await tx.query(`INSERT INTO fact_revs(learner_id,fact_id,rev,data,purpose,sticky,kind,author,command_id,tick) VALUES ($1,$2,1,$3,$4,false,'value','companion',$2,1)`,
          [studioLearner, cid, JSON.stringify(data) as never, cRow!.purpose as readonly string[]]);
      }
    });
    const aUse = { id: a, rev: 1, accessEpoch: '0' }, cUse = { id: c, rev: 1, accessEpoch: '0' }, dUse = { id: d, rev: 1, accessEpoch: '0' };
    const claim = { kind: 'prereq_of', scope: 'calculus', from: { kind: 'concept', sourceUse: cUse }, to: { kind: 'concept', sourceUse: aUse }, sourceUses: [cUse, aUse] };
    await send('content.createKnowledgeEdge', 'weak-edge', { id: id('weak'), purpose: 'teaching', edge: claim });
    await send('content.recordKnowledgeEdgeEvidence', 'proof', { id: id('proof'), purpose: 'teaching', method: 'trusted_source', edge: claim });
    await send('content.createVerifiedKnowledgeEdge', 'strong-edge', { id: id('strong'), purpose: 'teaching', edge: claim, verification: { id: id('proof'), rev: 1, accessEpoch: '0' } });
    await send('content.createKnowledgeEdge', 'dangling-edge', { id: id('dangling'), purpose: 'teaching', edge: { ...claim, from: { kind: 'concept', sourceUse: aUse }, to: { kind: 'concept', sourceUse: dUse }, sourceUses: [aUse, dUse] } });
    await db.query(`UPDATE facts SET purpose=ARRAY['teaching'],access_epoch=access_epoch+1 WHERE learner_id=$1 AND id=$2`, [studioLearner, d]);
    const paper = id('paper'), attempts = [id('att1'), id('att2'), id('att3')];
    await send('activity.saveWorkbookPaper', 'paper', { id: paper, data: { title: '小测', materialId: null, savedAt: '2026-12-01T09:00:00.000Z',
      questions: [{ id: 'item1', kind: 'numeric', prompt: '求 x² 在 x=1 的导数', answer: 2, tolerance: 0, unit: null, explanation: null }] } }, 'learner', 'storage');
    await send('activity.setWorkspaceTeaching', 'paper-use', { id: paper, expectedRev: 1, enabled: true }, 'learner', 'storage');
    for (const [index, attempt] of attempts.entries()) {
      await send('activity.submitWorkbookAttempt', `att-${index}`, { id: attempt, data: { paperId: paper, requestId: `att-req-00${index + 1}`, submittedAt: '2026-12-01T09:05:00.000Z', answers: { item1: '0' } } }, 'learner', 'storage');
      await send('activity.setWorkspaceTeaching', `att-use-${index}`, { id: attempt, expectedRev: 1, enabled: true }, 'learner', 'storage');
    }
    for (const [index, attempt] of attempts.entries()) {
      await send('companion.manageMemoryAssertion', `hypothesis-${index}`, { id: id(`hypothesis-${index}`), action: 'save',
        data: { text: '把切线斜率和函数值混在一起', scope: { subject: '微积分' }, links: [{ kind: 'concept', id: a }],
          evidence: [{ id: attempt, rev: 2, itemId: 'item1', direction: 'support' }] } });
      await send('companion.manageMemoryAssertion', `hypothesis-teach-${index}`, { id: id(`hypothesis-${index}`), action: 'teaching', expectedRev: 1, enabled: true }, 'learner', 'storage');
    }
    await send('content.saveQuestion', 'question', { id: question, purpose: 'teaching', asset: { kind: 'question', title: '求导', promptBlockId: 'p', blocks: [{ id: 'p', parentId: null, body: { kind: 'text', text: '求 x² 在 x=1 的导数' } }] } });
    const questionSourceRef = JSON.stringify({ v: 1, fact: { id: question, rev: 1, type: 'content.asset' }, anchor: { kind: 'block', blockId: 'p' } });
    const questionBasis = { id: question, rev: 1, epoch: '0', type: 'content.asset' };
    for (let version = 1; version <= 5; version++) {
      await send('content.proposeQuestionMeta', `propose-${version}`, { id: question, expectedRev: version, append_metadata: { tags: [{ kind: 'target_skill', term: 'ChainRule', scope: 'calculus', source_ref: questionSourceRef }], solutions: [] }, basis: [questionBasis] }); // learner = accepted proposal; companion+destructive would only stage a proposal
      if (version < 5) await send('content.correctQuestion', `edit-${version}`, { id: question, expectedRev: version, patch: { title: `求导 v${version + 1}` }, basis: [] });
    }
    const pending = async () => (await row(db, `SELECT count(*)::int AS n FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE f.learner_id=$1 AND f.type='content.questionMetaDraft' AND f.retracted_rev IS NULL AND r.data->'append_metadata'<>'null'::jsonb`, [studioLearner]))!.n;
    expect(await pending()).toBe(1);

    const silent = openSilentGardening(db, { carePause: openCarePause(db, companion), content, learner, companion,
      masterySnapshot: async () => ({ mastery: new Map([[c, { status: 'steady', independentCount: 2 }]]), attempts: [] }) });
    const first = await silent() as { applied: string[]; skipped: unknown[] };
    expect(first.skipped).toEqual([]);
    expect(first.applied.map(action => action.split(':')[1])).toEqual(expect.arrayContaining(['alias', 'supersede_edge', 'retire_edge', 'crystal']));
    expect((await value(db, b))!.merged_into).toBe(a);
    expect((await value(db, a))!.aliases).toEqual(['链式法则']); // the merge-side canonical name becomes a real alias
    expect(await gone(db, id('strong'))).toBe(false);
    for (const edge of [id('weak'), id('dangling')]) expect(await gone(db, edge)).toBe(true);
    const crystalId = (await row(db, 'SELECT id FROM facts WHERE learner_id=$1 AND type=$2', [studioLearner, mistakeCrystalType]))!.id as FactId;
    const crystal = (await value(db, crystalId))!;
    expect(crystal.sourceRefs).toHaveLength(3);
    expect([...String(crystal.rule)].length).toBeLessThanOrEqual(90);
    expect([await tier(db, crystalId), await tier(db, c), await tier(db, id('hypothesis-0'))]).toEqual(['warm', 'cold', 'hot']);
    expect(await tier(db, a)).toBeTruthy();
    const opened = await db.snapshot({ learner: studioLearner }, tx => readMistakeCrystals(tx, () => true));
    expect(opened.crystals).toHaveLength(1);
    expect(diagnosisCrystals({ concept_history: { state: 'observed', concepts: [{ conceptId: a }] } }, opened.crystals)[0]?.rule).toBe(crystal.rule);
    expect(mentionsKeypoint('你把切线斜率和函数值混在一起了', 'ChainRule常见错因（3次）：把切线斜率和函数值混在一起')).toBe(true);
    const effects = await db.snapshot({ learner: studioLearner }, async tx => (await readGardeningEffects(tx)).green.map(item => ({ actionId: item.actionId, token: item.undoToken, at: item.recordedAt })));
    expect(effects.every(item => Boolean(item.at))).toBe(true);

    // A fourth graded mistake publishes revision 2 through a companion revise: no sticky latch, or D06 retirement would be locked out.
    const fourth = id('att4');
    await send('activity.submitWorkbookAttempt', 'att-4', { id: fourth, data: { paperId: paper, requestId: 'att-req-004', submittedAt: '2026-12-01T09:05:00.000Z', answers: { item1: '0' } } }, 'learner', 'storage');
    await send('activity.setWorkspaceTeaching', 'att-use-3', { id: fourth, expectedRev: 1, enabled: true }, 'learner', 'storage');
    await send('companion.manageMemoryAssertion', 'hypothesis-3', { id: id('hypothesis-3'), action: 'save',
      data: { text: '把切线斜率和函数值混在一起', scope: { subject: '微积分' }, links: [{ kind: 'concept', id: a }], evidence: [{ id: fourth, rev: 2, itemId: 'item1', direction: 'support' }] } });
    await send('companion.manageMemoryAssertion', 'hypothesis-teach-3', { id: id('hypothesis-3'), action: 'teaching', expectedRev: 1, enabled: true }, 'learner', 'storage');
    const updated = await silent() as { applied: string[]; skipped: unknown[] };
    expect(updated.skipped).toEqual([]);
    expect(updated.applied.map(action => action.split(':')[1])).toContain('crystal');
    expect(await row(db, 'SELECT current_rev, sticky FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, crystalId])).toMatchObject({ current_rev: 2, sticky: false });
    expect(((await value(db, crystalId))!.sourceRefs as unknown[]).length).toBe(4);
    expect((await row(db, 'SELECT sticky FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, b]))!.sticky).toBe(false);

    const server = await startStudioHttp(db, { routePacks: [w4RoutePack(db, { carePause: openCarePause(db, companion), content, learner, companion })] });
    const post = studioJsonApi<{ error?: string }>(server.origin);
    try {
      const alias = effects.find(item => item.actionId.startsWith('green:alias:'))!, retired = effects.find(item => item.actionId.startsWith('green:retire_edge:'))!;
      expect((await post('POST', '/api/kb/gardening/undo', { actionId: alias.actionId, undo_token: alias.token, requestId: 'undo-alias' })).status).toBe(200);
      expect((await value(db, b))!.merged_into).toBeNull();
      expect((await value(db, a))!.aliases).toEqual([]);
      expect((await row(db, 'SELECT sticky FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, b]))!.sticky).toBe(false);
      await db.query(`UPDATE effects SET result=jsonb_set(result,'{recordedAt}','"2020-01-01T00:00:00.000Z"') WHERE learner_id=$1 AND owner_id=$2 AND label=$3 AND result->>'actionId'=$4`,
        [studioLearner, gardeningOwnerId, GARDENING_GREEN_LABEL, retired.actionId]);
      const expired = await post('POST', '/api/kb/gardening/undo', { actionId: retired.actionId, undo_token: retired.token, requestId: 'undo-late' });
      expect(expired.status).toBe(409);
      expect(expired.body?.error).toContain('7 天');
      await db.tx({ learner: studioLearner }, async tx => {
        expect(await expireGardeningJournal(tx, new Date())).toBeGreaterThan(0);
        const saved = (await readGardeningEffects(tx)).green.find(item => item.actionId === retired.actionId);
        expect((saved!.result.action as Record<string, unknown>).title).toBeUndefined();
      });
      await db.tx({ learner: studioLearner }, async tx => {
        // Two of four witnesses revoked: the crystal stays readable with three, so drop below the minimum to exercise retirement.
        await tx.query(`UPDATE facts SET purpose=ARRAY['storage'],access_epoch=access_epoch+1 WHERE learner_id=$1 AND id IN ($2,$3)`, [studioLearner, attempts[0]!, attempts[1]!]);
        expect((await tx.query('SELECT 1 FROM retrieval_index WHERE learner_id=$1 AND fact_id=$2', [studioLearner, crystalId])).rowCount).toBe(0);
      });
      expect((await db.snapshot({ learner: studioLearner }, tx => readMistakeCrystals(tx, () => true))).crystals).toEqual([]);
      const second = await silent() as { applied: string[]; skipped: unknown[]; scanned: number };
      expect(second.applied.map(action => action.split(':')[1])).toContain('retire_crystal');
      expect(await value(db, crystalId)).toMatchObject({ withdrawn: 'revoked', rule: '', sourceRefs: [] });
      const publish = (await db.snapshot({ learner: studioLearner }, async tx => (await readGardeningEffects(tx)).green.find(item => item.actionId === `green:crystal:${crystalId}:1`)))!;
      const revived = await post('POST', '/api/kb/gardening/undo', { actionId: publish.actionId, undo_token: publish.undoToken, requestId: 'undo-crystal-revoked' });
      expect(revived.status).toBe(409);
    } finally { await server.close(); }

    expect((await value(db, b))!.merged_into).toBeNull();

    // Re-authorization (save_only -> teaching) re-indexes the dependents that were dropped while the source was save_only.
    // A second crystal with three fresh witnesses: the first two attempts toggle, the third stays live.
    const rePaper = id('rePaper'), reAttempts = [id('re1'), id('re2'), id('re3')];
    await send('activity.saveWorkbookPaper', 'rePaper', { id: rePaper, data: { title: '再测', materialId: null, savedAt: '2026-12-01T09:00:00.000Z',
      questions: [{ id: 'item1', kind: 'numeric', prompt: '求 x² 在 x=1 的导数', answer: 2, tolerance: 0, unit: null, explanation: null }] } }, 'learner', 'storage');
    await send('activity.setWorkspaceTeaching', 'rePaper-use', { id: rePaper, expectedRev: 1, enabled: true }, 'learner', 'storage');
    for (const [index, attempt] of reAttempts.entries()) {
      await send('activity.submitWorkbookAttempt', `re-${index}`, { id: attempt, data: { paperId: rePaper, requestId: `re-req-00${index + 1}`, submittedAt: '2026-12-01T09:05:00.000Z', answers: { item1: '0' } } }, 'learner', 'storage');
      await send('activity.setWorkspaceTeaching', `re-use-${index}`, { id: attempt, expectedRev: 1, enabled: true }, 'learner', 'storage');
      await send('companion.manageMemoryAssertion', `re-hypothesis-${index}`, { id: id(`re-hypothesis-${index}`), action: 'save',
        data: { text: '忘记先对内层函数求导', scope: { subject: '微积分' }, links: [{ kind: 'concept', id: a }], evidence: [{ id: attempt, rev: 2, itemId: 'item1', direction: 'support' }] } });
      await send('companion.manageMemoryAssertion', `re-hypothesis-teach-${index}`, { id: id(`re-hypothesis-${index}`), action: 'teaching', expectedRev: 1, enabled: true }, 'learner', 'storage');
    }
    const reRun = await silent() as { applied: string[]; skipped: unknown[] };
    expect(reRun.skipped).toEqual([]);
    expect(reRun.applied.map(action => action.split(':')[1])).toContain('crystal');
    const reCrystalId = reRun.applied.find(action => action.startsWith('green:crystal:'))!.split(':')[2]! as FactId;
    expect(await tier(db, reCrystalId)).toBe('warm');
    const reRev = async (attempt: FactId) => (await row(db, 'SELECT current_rev FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, attempt]))!.current_rev as number;
    const revoke = async (attempt: FactId) =>
      send('activity.setWorkspaceTeaching', `re-off-${attempt}-${await reRev(attempt)}`, { id: attempt, expectedRev: await reRev(attempt), enabled: false }, 'learner', 'storage');
    // One of three witnesses drops to save_only: the index row for the crystal disappears immediately (fail-closed).
    await revoke(reAttempts[0]!);
    expect(await tier(db, reCrystalId)).toBeUndefined();
    // Re-granting teaching alone must NOT revive the old crystal: its pinned witness epoch is stale after the
    // revoke/re-authorize round trip, and the trigger-side rebuild re-verifies every dependency (epoch included).
    await send('activity.setWorkspaceTeaching', `re-on-${reAttempts[0]}`, { id: reAttempts[0]!, expectedRev: await reRev(reAttempts[0]!), enabled: true }, 'learner', 'storage');
    expect(await tier(db, reCrystalId)).toBeUndefined();
    // The maintenance pass re-distils the same graded mistakes with the CURRENT witness epochs and publishes a new,
    // individually undoable crystal revision (D06 re-verified by publishMistakeCrystal), which re-enters the index.
    const reOnRun = await silent() as { applied: string[]; skipped: unknown[] };
    expect(reOnRun.skipped).toEqual([]);
    expect(reOnRun.applied.map(action => action.split(':')[1])).toContain('crystal');
    expect(await tier(db, reCrystalId)).toBe('warm');
    expect(await row(db, 'SELECT current_rev, sticky FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, reCrystalId])).toMatchObject({ current_rev: 2, sticky: false });
    // Fail-closed: with two witnesses save_only, re-granting only one of them and re-running maintenance must not re-admit the crystal.
    await revoke(reAttempts[1]!);
    await revoke(reAttempts[0]!);
    expect(await tier(db, reCrystalId)).toBeUndefined();
    await send('activity.setWorkspaceTeaching', `re-on-partial-${reAttempts[0]}`, { id: reAttempts[0]!, expectedRev: await reRev(reAttempts[0]!), enabled: true }, 'learner', 'storage');
    const partial = await silent() as { applied: string[]; skipped: unknown[] };
    expect(partial.applied.map(action => action.split(':')[1])).not.toContain('crystal');
    expect(await tier(db, reCrystalId)).toBeUndefined();
    // Once the last witness is teaching-visible again, the next pass re-publishes with all current epochs.
    await send('activity.setWorkspaceTeaching', `re-on-final-${reAttempts[1]}`, { id: reAttempts[1]!, expectedRev: await reRev(reAttempts[1]!), enabled: true }, 'learner', 'storage');
    const finalRun = await silent() as { applied: string[]; skipped: unknown[] };
    expect(finalRun.applied.map(action => action.split(':')[1])).toContain('crystal');
    expect(await tier(db, reCrystalId)).toBe('warm');

    const hopSrc = id('hop-src'), hopMid = id('hop-mid'), hopLeaf = id('hop-leaf');
    await send('activity.organizerCreateNote', 'hop-src', { id: hopSrc, title: '源笔记', markdown: '导数', materialId: null }, 'learner', 'storage');
    await send('activity.setWorkspaceTeaching', 'hop-src-on1', { id: hopSrc, expectedRev: 1, enabled: true }, 'learner', 'storage');
    await db.tx({ learner: studioLearner }, async tx => {
      for (const [fid, ftype, data] of [[hopMid, 'content.asset', { kind: 'concept', title: 'HopConcept', aliases: [], merged_into: null, basis: [{ id: hopSrc }] }], [hopLeaf, 'content.knowledgeName', { normalized: 'hopconcept', entityId: hopMid, scope: { validUntil: new Date(Date.now() + 86_400_000).toISOString() } }]] as const) {
        await tx.query(`INSERT INTO facts(learner_id,id,type,current_rev,purpose,created_tick,changed_tick) VALUES ($1,$2,$3,1,ARRAY['storage','teaching'],1,1)`, [studioLearner, fid, ftype]);
        await tx.query(`INSERT INTO fact_revs(learner_id,fact_id,rev,data,purpose,sticky,kind,author,command_id,tick) VALUES ($1,$2,1,$3,ARRAY['storage','teaching'],false,'value','companion',$2,1)`, [studioLearner, fid, JSON.stringify(data) as never]);
      }
      await tx.query(`UPDATE effects SET result=jsonb_set(result,'{recordedAt}','"2020-01-01T00:00:00.000Z"') WHERE learner_id=$1 AND owner_id=$2 AND label=$3 AND result ? 'undo'`, [studioLearner, gardeningOwnerId, GARDENING_GREEN_LABEL]);
      await tx.withLearnerWrite(tick => tx.insert('erasure_requests', { learner_id: studioLearner, request_id: 'er-p05', root_id: 'er-root', expected_rev: 1, generation: tick }));
      expect(await expireGardeningJournal(tx, new Date())).toBeGreaterThan(0);
    });
    await send('activity.setWorkspaceTeaching', 'hop-src-off', { id: hopSrc, expectedRev: 2, enabled: false }, 'learner', 'storage');
    expect([await tier(db, hopMid), await tier(db, hopLeaf)]).toEqual([undefined, undefined]);
    await send('activity.setWorkspaceTeaching', 'hop-src-on2', { id: hopSrc, expectedRev: 3, enabled: true }, 'learner', 'storage');
    expect([await tier(db, hopMid), await tier(db, hopLeaf)]).toEqual(['warm', 'warm']);
    await db.tx({ learner: studioLearner }, async tx => { const reclassified = await reclassifyRetrievalTiers(tx, new Date(), []), before = await readRetrievalTierCounts(tx); await tx.query('DELETE FROM retrieval_index WHERE learner_id=$1 AND fact_id=$2', [studioLearner, hopLeaf]); expect([reclassified.warm, (await readRetrievalTierCounts(tx)).warm]).toEqual([before.warm, before.warm - 1]); });
  }));
