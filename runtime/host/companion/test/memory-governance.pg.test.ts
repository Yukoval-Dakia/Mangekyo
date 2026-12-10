import { expect } from 'vitest';
import { factId, type FactId, type Tick } from '../../../../kernel/src/declarations/ids.ts';
import type { Db, SqlValue } from '../../../../kernel/src/db/types.ts';
import { expireGardeningJournal, readRetrievalTierCounts, reclassifyRetrievalTiers } from '../../../../kernel/src/retrieval-tiers.ts';
import { mistakeCrystalType } from '@mangekyo/module-companion/views/mistake-crystal-def';
import {
  GARDENING_GREEN_LABEL, gardeningOwnerId, gardeningRoutePack, openSilentGardening, readGardeningEffects,
} from '../../knowledge/kb-gardening.ts';
import { diagnosisCrystals, readMistakeCrystals } from '@mangekyo/module-companion/views/mistake-crystal-read';
import { mentionsKeypoint } from '../../../../executors/memory-engine/utilization.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { mutateFactAccess, seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';

const id = (key: string) => factId(stableId('d2b', key));
const row = async (db: Db, sql: string, params: readonly SqlValue[] = []) => (await db.query<Record<string, unknown>>(sql, params)).rows[0];
const value = (db: Db, fact: FactId) => row(db, `SELECT r.data FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
  WHERE f.learner_id=$1 AND f.id=$2`, [studioLearner, fact]).then(found => found?.data as Record<string, unknown> | undefined);
const tier = (db: Db, fact: FactId) => row(db, 'SELECT tier FROM retrieval_index WHERE learner_id=$1 AND fact_id=$2', [studioLearner, fact]).then(found => found?.tier);
const gone = (db: Db, fact: FactId) => row(db, 'SELECT retracted_rev IS NOT NULL AS gone FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, fact]).then(found => found?.gone);

studioPgTest('silent gardening: alias merge, edge retirement, crystals, tiers, drafts, D06 cascade and the 7-day undo window', async db => {
    const mods = await loadStudioTestModules('activity', 'companion', 'content', 'learner', 'plan', 'capture');
    const [, companion, content, learner] = mods;
    const { sendAs: send } = studioTestCommands(db, mods, 'd2b', 'teaching');
    const note = id('note'), a = id('a'), b = id('b'), c = id('c'), d = id('d'), question = id('q');
    await send('activity.organizerCreateNote', 'note', { id: note, title: '微积分', markdown: '求导', materialId: null }, 'learner', 'storage');
    await send('activity.setWorkspaceTeaching', 'note-use', { id: note, expectedRev: 1, enabled: true }, 'learner', 'storage');
    const use = { id: note, rev: 2, accessEpoch: '1' };
    for (const [key, cid, name] of [['c', c, 'ProductRule'], ['d', d, 'QuotientRule']] as const)
      await send('content.createKnowledgeEntity', key, { id: cid, purpose: 'teaching', entity: { kind: 'concept', canonicalName: name, aliases: [], merged_into: null },
        resolution: { decision: 'no-match', reason: 'fixture', candidates: [], sourceUses: [use] } });
    const cPurpose = (await row(db, 'SELECT purpose FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, c]))!.purpose as string[];
    await db.tx({ learner: studioLearner }, async tx => {
      for (const [cid, data] of [[a, { kind: 'concept', title: 'ChainRule', blocks: [], aliases: [], merged_into: null }],
        [b, { kind: 'concept', title: '链式法则', blocks: [], aliases: ['ChainRule'], merged_into: null }]] as const)
        await seedStudioFact(tx, '1' as Tick, cid, 'content.asset', data, cPurpose, { author: 'companion' });
    });
    const aUse = { id: a, rev: 1, accessEpoch: '0' }, cUse = { id: c, rev: 1, accessEpoch: '0' }, dUse = { id: d, rev: 1, accessEpoch: '0' };
    const claim = { kind: 'prereq_of', scope: 'calculus', from: { kind: 'concept', sourceUse: cUse }, to: { kind: 'concept', sourceUse: aUse }, sourceUses: [cUse, aUse] };
    await send('content.createKnowledgeEdge', 'weak-edge', { id: id('weak'), purpose: 'teaching', edge: claim });
    await send('content.recordKnowledgeEdgeEvidence', 'proof', { id: id('proof'), purpose: 'teaching', method: 'trusted_source', edge: claim });
    await send('content.createVerifiedKnowledgeEdge', 'strong-edge', { id: id('strong'), purpose: 'teaching', edge: claim, verification: { id: id('proof'), rev: 1, accessEpoch: '0' } });
    await send('content.createKnowledgeEdge', 'dangling-edge', { id: id('dangling'), purpose: 'teaching', edge: { ...claim, from: { kind: 'concept', sourceUse: aUse }, to: { kind: 'concept', sourceUse: dUse }, sourceUses: [aUse, dUse] } });
    await mutateFactAccess(db, d, { purpose: ['teaching'], bumpEpoch: true });

    const seedPaper = async (key: string, title: string) => {
      const pid = id(key);
      await send('activity.saveWorkbookPaper', key, { id: pid, data: { title, materialId: null, savedAt: '2026-12-01T09:00:00.000Z',
        questions: [{ id: 'item1', kind: 'numeric', prompt: '求 x² 在 x=1 的导数', answer: 2, tolerance: 0, unit: null, explanation: null }] } }, 'learner', 'storage');
      await send('activity.setWorkspaceTeaching', `${key}-use`, { id: pid, expectedRev: 1, enabled: true }, 'learner', 'storage');
      return pid;
    };
    const seedMistake = async (paperId: FactId, attKey: string, hypKey: string, text: string) => {
      const attempt = id(attKey), hyp = id(hypKey);
      await send('activity.submitWorkbookAttempt', attKey, { id: attempt, data: { paperId, requestId: `attempt-req-${attKey}`, submittedAt: '2026-12-01T09:05:00.000Z', answers: { item1: '0' } } }, 'learner', 'storage');
      await send('activity.setWorkspaceTeaching', `${attKey}-use`, { id: attempt, expectedRev: 1, enabled: true }, 'learner', 'storage');
      await db.tx({ learner: studioLearner }, async tx => {
        await seedStudioFact(tx, '1' as Tick, hyp, 'companion.memoryAssertion', {
          version: 2, kind: 'misconception', text, scope: { kind: 'object', object: a }, ttl: null, sticky: false,
          undo_token: id(`undo-${hypKey}`), conclusion_tier: 'inductive', source_ids: [attempt],
          evidence_refs: [{ id: attempt, rev: 2, accessEpoch: '1', anchor: 'item1', direction: 'support', excerpt: '0' }],
        }, ['storage', 'teaching'], { author: 'companion' });
      });
      return attempt;
    };
    const paper = await seedPaper('paper', '小测');
    const attempts: FactId[] = [];
    for (let i = 0; i < 3; i++) attempts.push(await seedMistake(paper, `att${i + 1}`, `hypothesis-${i}`, '把切线斜率和函数值混在一起'));

    await send('content.saveQuestion', 'question', { id: question, purpose: 'teaching', asset: { kind: 'question', title: '求导', promptBlockId: 'p', blocks: [{ id: 'p', parentId: null, body: { kind: 'text', text: '求 x² 在 x=1 的导数' } }] } });
    const questionSourceRef = JSON.stringify({ v: 1, fact: { id: question, rev: 1, type: 'content.asset' }, anchor: { kind: 'block', blockId: 'p' } });
    const questionBasis = { id: question, rev: 1, epoch: '0', type: 'content.asset' };
    for (let version = 1; version <= 5; version++) {
      await send('content.proposeQuestionMeta', `propose-${version}`, { id: question, expectedRev: version, append_metadata: { tags: [{ kind: 'target_skill', term: 'ChainRule', scope: 'calculus', source_ref: questionSourceRef }], solutions: [] }, basis: [questionBasis] });
      if (version < 5) await send('content.correctQuestion', `edit-${version}`, { id: question, expectedRev: version, patch: { title: `求导 v${version + 1}` }, basis: [] });
    }
    const pending = await row(db, `SELECT count(*)::int AS n FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE f.learner_id=$1 AND f.type='content.questionMetaDraft' AND f.retracted_rev IS NULL AND r.data->'append_metadata'<>'null'::jsonb`, [studioLearner]);
    expect(pending!.n).toBe(1);

    const silent = openSilentGardening(db, { carePause: openCarePause(db, companion), content, learner, companion,
      masterySnapshot: async () => ({ mastery: new Map([[c, { status: 'steady', independentCount: 2 }]]), attempts: [] }) });
    const first = await silent() as { applied: string[]; skipped: unknown[] };
    expect(first.skipped).toEqual([]);
    expect(first.applied.map(action => action.split(':')[1])).toEqual(expect.arrayContaining(['alias', 'supersede_edge', 'retire_edge', 'crystal']));
    expect((await value(db, b))!.merged_into).toBe(a);
    expect((await value(db, a))!.aliases).toEqual(['链式法则']);
    expect([await gone(db, id('strong')), await gone(db, id('weak')), await gone(db, id('dangling'))]).toEqual([false, true, true]);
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

    await seedMistake(paper, 'att4', 'hypothesis-3', '把切线斜率和函数值混在一起');
    const updated = await silent() as { applied: string[]; skipped: unknown[] };
    expect(updated.skipped).toEqual([]);
    expect(updated.applied.map(action => action.split(':')[1])).toContain('crystal');
    expect(await row(db, 'SELECT current_rev, sticky FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, crystalId])).toMatchObject({ current_rev: 2, sticky: false });
    expect(((await value(db, crystalId))!.sourceRefs as unknown[]).length).toBe(4);
    expect((await row(db, 'SELECT sticky FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, b]))!.sticky).toBe(false);

    const server = await startStudioHttp(db, { routePacks: [gardeningRoutePack(db, { carePause: openCarePause(db, companion), content, learner, companion })] });
    const post = studioJsonApi<{ error?: string }>(server.origin);
    try {
      const alias = effects.find(item => item.actionId.startsWith('green:alias:'))!, retired = effects.find(item => item.actionId.startsWith('green:retire_edge:'))!;
      expect((await post('POST', '/api/kb/gardening/undo', { actionId: alias.actionId, undo_token: alias.token, requestId: 'undo-alias' })).status).toBe(200);
      expect([(await value(db, b))!.merged_into, (await value(db, a))!.aliases]).toEqual([null, []]);
      expect((await row(db, 'SELECT sticky FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, b]))!.sticky).toBe(false);
      await db.query(`UPDATE effects SET result=jsonb_set(result,'{recordedAt}','"2020-01-01T00:00:00.000Z"') WHERE learner_id=$1 AND owner_id=$2 AND label=$3 AND result->>'actionId'=$4`,
        [studioLearner, gardeningOwnerId, GARDENING_GREEN_LABEL, retired.actionId]);
      const expired = await post('POST', '/api/kb/gardening/undo', { actionId: retired.actionId, undo_token: retired.token, requestId: 'undo-late' });
      expect([expired.status, expired.body?.error?.includes('7 天')]).toEqual([409, true]);
      await db.tx({ learner: studioLearner }, async tx => {
        expect(await expireGardeningJournal(tx, new Date())).toBeGreaterThan(0);
        expect(((await readGardeningEffects(tx)).green.find(item => item.actionId === retired.actionId)!.result.action as Record<string, unknown>).title).toBeUndefined();
      });
      await mutateFactAccess(db, [attempts[0]!, attempts[1]!], { purpose: ['storage'], bumpEpoch: true });
      expect((await db.query('SELECT 1 FROM retrieval_index WHERE learner_id=$1 AND fact_id=$2', [studioLearner, crystalId])).rowCount).toBe(0);
      expect((await db.snapshot({ learner: studioLearner }, tx => readMistakeCrystals(tx, () => true))).crystals).toEqual([]);
      expect(((await silent()) as { applied: string[] }).applied.map(action => action.split(':')[1])).toContain('retire_crystal');
      expect(await value(db, crystalId)).toMatchObject({ withdrawn: 'revoked', rule: '', sourceRefs: [] });
      const publish = (await db.snapshot({ learner: studioLearner }, async tx => (await readGardeningEffects(tx)).green.find(item => item.actionId === `green:crystal:${crystalId}:1`)))!;
      expect((await post('POST', '/api/kb/gardening/undo', { actionId: publish.actionId, undo_token: publish.undoToken, requestId: 'undo-crystal-revoked' })).status).toBe(409);
    } finally { await server.close(); }
    expect((await value(db, b))!.merged_into).toBeNull();

    const rePaper = await seedPaper('rePaper', '再测');
    const reAttempts: FactId[] = [];
    for (let i = 0; i < 3; i++) reAttempts.push(await seedMistake(rePaper, `re${i + 1}`, `re-hypothesis-${i}`, '忘记先对内层函数求导'));
    const reRun = await silent() as { applied: string[]; skipped: unknown[] };
    expect(reRun.skipped).toEqual([]);
    const reCrystalId = reRun.applied.find(action => action.startsWith('green:crystal:'))!.split(':')[2]! as FactId;
    expect(await tier(db, reCrystalId)).toBe('warm');
    const toggle = async (attempt: FactId, tag: string, enabled: boolean) => {
      const rev = (await row(db, 'SELECT current_rev FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, attempt]))!.current_rev as number;
      await send('activity.setWorkspaceTeaching', `${tag}-${attempt}-${rev}`, { id: attempt, expectedRev: rev, enabled }, 'learner', 'storage');
    };
    await toggle(reAttempts[0]!, 're-off', false);
    expect(await tier(db, reCrystalId)).toBeUndefined();
    await toggle(reAttempts[0]!, 're-on', true);
    expect(await tier(db, reCrystalId)).toBeUndefined();
    expect(((await silent()) as { applied: string[] }).applied.map(action => action.split(':')[1])).toContain('crystal');
    expect(await tier(db, reCrystalId)).toBe('warm');
    expect(await row(db, 'SELECT current_rev, sticky FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, reCrystalId])).toMatchObject({ current_rev: 2, sticky: false });
    await toggle(reAttempts[1]!, 're-off2', false);
    await toggle(reAttempts[0]!, 're-off2', false);
    expect(await tier(db, reCrystalId)).toBeUndefined();
    await toggle(reAttempts[0]!, 're-on-partial', true);
    expect(((await silent()) as { applied: string[] }).applied.map(action => action.split(':')[1])).not.toContain('crystal');
    expect(await tier(db, reCrystalId)).toBeUndefined();
    await toggle(reAttempts[1]!, 're-on-final', true);
    expect(((await silent()) as { applied: string[] }).applied.map(action => action.split(':')[1])).toContain('crystal');
    expect(await tier(db, reCrystalId)).toBe('warm');

    const hopSrc = id('hop-src'), hopMid = id('hop-mid'), hopLeaf = id('hop-leaf');
    await send('activity.organizerCreateNote', 'hop-src', { id: hopSrc, title: '源笔记', markdown: '导数', materialId: null }, 'learner', 'storage');
    await send('activity.setWorkspaceTeaching', 'hop-src-on1', { id: hopSrc, expectedRev: 1, enabled: true }, 'learner', 'storage');
    await db.tx({ learner: studioLearner }, async tx => {
      for (const [fid, ftype, data] of [[hopMid, 'content.asset', { kind: 'concept', title: 'HopConcept', aliases: [], merged_into: null, basis: [{ id: hopSrc }] }], [hopLeaf, 'content.knowledgeName', { normalized: 'hopconcept', entityId: hopMid, scope: { validUntil: new Date(Date.now() + 86_400_000).toISOString() } }]] as const)
        await seedStudioFact(tx, '1' as Tick, fid, ftype, data, ['storage', 'teaching'], { author: 'companion' });
      await tx.query(`UPDATE effects SET result=jsonb_set(result,'{recordedAt}','"2020-01-01T00:00:00.000Z"') WHERE learner_id=$1 AND owner_id=$2 AND label=$3 AND result ? 'undo'`, [studioLearner, gardeningOwnerId, GARDENING_GREEN_LABEL]);
      await tx.withLearnerWrite(tick => tx.insert('erasure_requests', { learner_id: studioLearner, request_id: 'er-p05', root_id: 'er-root', expected_rev: 1, generation: tick }));
      expect(await expireGardeningJournal(tx, new Date())).toBeGreaterThan(0);
    });
    await send('activity.setWorkspaceTeaching', 'hop-src-off', { id: hopSrc, expectedRev: 2, enabled: false }, 'learner', 'storage');
    expect([await tier(db, hopMid), await tier(db, hopLeaf)]).toEqual([undefined, undefined]);
    await send('activity.setWorkspaceTeaching', 'hop-src-on2', { id: hopSrc, expectedRev: 3, enabled: true }, 'learner', 'storage');
    expect([await tier(db, hopMid), await tier(db, hopLeaf)]).toEqual(['warm', 'warm']);
    await db.tx({ learner: studioLearner }, async tx => { const reclassified = await reclassifyRetrievalTiers(tx, new Date(), []), before = await readRetrievalTierCounts(tx); await tx.query('DELETE FROM retrieval_index WHERE learner_id=$1 AND fact_id=$2', [studioLearner, hopLeaf]); expect([reclassified.warm, (await readRetrievalTierCounts(tx)).warm]).toEqual([before.warm, before.warm - 1]); });
});
