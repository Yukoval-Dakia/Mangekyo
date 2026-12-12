import { createRequire } from 'node:module'; import { factId } from '@mangekyo/kernel/host-api';
import { expect, it, vi } from 'vitest';
import { createPgliteDb } from '../../../../kernel/src/db/pglite.ts'; import { applyKernelSchema } from '../../../../kernel/src/schema.ts';
import { compareReadingPassages } from '@mangekyo/module-content/views/source-reconciler'; import { selectReadingPrerequisites } from '@mangekyo/module-content/views/reading-preflight';
import { readConceptAttemptEvidence, type ConceptEvidenceRow } from '@mangekyo/module-activity/views/concept-evidence';
import { createBusSurfaceRoutePack, decodePassageRef } from '../bus-surface.ts';
import { createStudioRouteKit } from '../../core/endpoint-kit.ts'; import { stableId, studioLearner } from '../../core/identity.ts';
vi.mock('@mangekyo/module-activity/views/concept-evidence', { spy: true });
const claim = (value: string, scope = '考纲=A', symbol = 'v') => `范围：${scope}；条件：忽略阻力；速度(${symbol})=${value}`;
it('requires explicit incompatible outcomes and suppresses notation, units and unobserved patches', () => {
  const compare = (quote: string) => compareReadingPassages({ conceptId: 'speed', quote: claim('10 m/s') }, { conceptId: 'speed', quote });
  expect([compare(claim('36 km/h', undefined, 'u')), compare('速度=12 m/s'), compare(claim('12 m/s'))?.kind, compare(claim('12 m/s', '考纲=B'))?.kind])
    .toEqual([null, null, 'material_conflict', 'scope_difference']);
  const candidates = (['unknown', 'prior_belief', 'observed'] as const).map((state, i) => ({ state, prereqId: String(i), label: '速度',
    status: 'shaky' as const, relation: 1, explanations: ['mkref1'], evidence: { id: 'answer', rev: 1, itemId: 'q' } }));
  expect(selectReadingPrerequisites([...candidates, { ...candidates[2]!, prereqId: 'weak', status: 'weak' },
    { ...candidates[2]!, prereqId: 'ambiguous', explanations: ['a', 'b'] }, { ...candidates[2]!, prereqId: 'no-proof', evidence: undefined }]).map(x => x.prereqId)).toEqual(['weak', '2']);
});
it('serves fixed pairs and grounded patches in read-only snapshots, and suppresses changed anchors and access', async () => {
  const { PGlite } = createRequire(new URL('../../../../kernel/package.json', import.meta.url))('@electric-sql/pglite') as { PGlite: new () => Parameters<typeof createPgliteDb>[0] };
  const db = createPgliteDb(new PGlite()), id = (name: string) => stableId('reading-aids', name);
  const [origin, other, concept, prereq, lesson, question, proof, submission] = ['origin', 'other', 'concept', 'prereq', 'lesson', 'question', 'proof', 'submission'].map(id) as [string, string, string, string, string, string, string, string];
  const put = async (key: string, type: string, value: object, rev = 1) => {
    await db.query("INSERT INTO facts(learner_id,id,type,current_rev,created_tick,changed_tick,purpose) VALUES($1,$2,$3,$4::int,1,$4::int::bigint,'{storage,teaching}') ON CONFLICT (learner_id,id) DO UPDATE SET current_rev=$4", [studioLearner, key, type, rev]);
    await db.query("INSERT INTO fact_revs(learner_id,fact_id,rev,data,purpose,sticky,kind,author,command_id,tick) VALUES($1,$2,$3,$4::jsonb,'{storage,teaching}',false,'value','learner','fixture',$3::int::bigint)", [studioLearner, key, rev, JSON.stringify(value)]);
  };
  const use = (id: string) => ({ id, rev: 1, accessEpoch: '0' });
  const endpoint = (kind: string, id: string, blockId?: string) => ({ kind, sourceUse: use(id), ...(blockId ? { blockId } : {}) });
  const claimEdge = (kind: string, from: ReturnType<typeof endpoint>, to: ReturnType<typeof endpoint>) => ({ kind, from, to, scope: '运动', sourceUses: [from.sourceUse, to.sourceUse] });
  const page = (text: string) => ({ title: '运动', blocks: [{ id: 'b', parentId: null, body: { kind: 'text', text } }] });
  try {
    await applyKernelSchema(db); await db.query('INSERT INTO learners(id) VALUES($1)', [studioLearner]);
    for (const [key, quote] of [[origin, claim('10 m/s')], [other, claim('12 m/s')], [lesson, '先修定义'] ] as const) await put(key, 'content.textbookPage', page(quote));
    for (const key of [concept, prereq]) await put(key, 'content.asset', { kind: 'concept', title: key, blocks: [] });
    await put(question, 'content.asset', { ...page('题干'), kind: 'question', promptBlockId: 'b' }); await put(submission, 'activity.workbookAttempt', {});
    const dependency = claimEdge('prereq_of', endpoint('concept', prereq), endpoint('concept', concept));
    await put(proof, 'content.knowledgeEdgeEvidence', { method: 'independent_check', edge: dependency });
    for (const [key, edge] of [[origin, claimEdge('explains', endpoint('chapter', origin, 'b'), endpoint('concept', concept))],
      [other, claimEdge('explains', endpoint('chapter', other, 'b'), endpoint('concept', concept))], [lesson, claimEdge('explains', endpoint('chapter', lesson, 'b'), endpoint('concept', prereq))],
      [prereq, { ...dependency, verification: use(proof) }], [question, claimEdge('targets_concept', endpoint('question', question), endpoint('concept', prereq))]] as const) await put(id(key), 'content.knowledgeEdge', edge);
    const routes: Parameters<typeof createStudioRouteKit>[0] = [], snapshots = vi.spyOn(db, 'snapshot');
    createBusSurfaceRoutePack(db)(createStudioRouteKit(routes)); const call = async (extra = '') => {
      const url = new URL(`http://localhost/api/bus/reading-aids?sourceId=${origin}&rev=1&blockId=b${extra}`);
      const end = vi.fn(), writeHead = vi.fn(() => ({ end }));
      await routes.find(r => r.method === 'GET' && r.match(url.pathname))!.action({} as never, { writeHead } as never, [], url);
      expect(writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ 'Cache-Control': 'no-store' }));
      return JSON.parse(end.mock.calls[0]![0]);
    };
    const links = await call(), pair = '&mode=comparison' + links.comparison.map((ref: string) => '&ref=' + encodeURIComponent(ref)).join('');
    expect(links.prerequisites).toEqual([]);
    const answer: ConceptEvidenceRow = { conceptId: factId(prereq), submission: { id: factId(submission), rev: 1 as ConceptEvidenceRow['questionRev'], type: 'activity.workbookAttempt' }, questionId: factId(question), questionRev: 1 as ConceptEvidenceRow['questionRev'],
      itemId: 'b', recordedTick: '1' as ConceptEvidenceRow['recordedTick'], occurredAt: '2020-01-01T00:00:00Z', basisRefs: [], exposure: 'independent', helpLevel: 'independent', outcome: 'incorrect' };
    vi.mocked(readConceptAttemptEvidence).mockResolvedValue({ attempts: [answer], incompleteConceptIds: new Set() });
    const visible = (await call()).prerequisites; expect(visible).toMatchObject([{ prereqId: prereq, ref: expect.stringMatching(/^mkref1\./) }]);
    expect((await call('&mode=prerequisite&ref=' + encodeURIComponent(visible[0].ref))).prerequisites).toMatchObject([{ status: 'weak', evidence: { id: submission, rev: 1, itemId: 'b' }, explanation: { quote: '先修定义' } }]);
    const candidates = ['older', 'tieA', 'tieB'].map(key => factId(id(key))).sort();
    for (const key of candidates) await put(key, 'activity.workbookAttempt', {});
    const attempts = candidates.map((key, ix) => ({
      ...answer, submission: { ...answer.submission, id: key },
      recordedTick: ['10', '10', '9'][ix] as ConceptEvidenceRow['recordedTick'],
    }));
    for (const rows of [attempts, attempts.toReversed()]) {
      vi.mocked(readConceptAttemptEvidence).mockResolvedValue({ attempts: rows, incompleteConceptIds: new Set() });
      const selected = await call('&mode=prerequisite&ref=' + encodeURIComponent(visible[0].ref));
      expect(selected.prerequisites).toMatchObject([{ evidence: { id: candidates[1] } }]);
    }
    vi.mocked(readConceptAttemptEvidence).mockResolvedValue({ attempts: [{ ...answer, exposure: 'unknown' }], incompleteConceptIds: new Set() }); expect((await call()).prerequisites).toEqual([]);
    expect(links.comparison.map((ref: string) => decodePassageRef(ref)?.rev)).toEqual([1, 1]);
    const pinned = decodePassageRef(links.comparison[0])!;
    expect(pinned).toMatchObject({ b: 'b', g: 'passage', s: 0, e: claim('10 m/s').length, occ: 0 });
    expect((await call(pair)).comparison.passages[0].quote).toBe(claim('10 m/s'));
    await put(other, 'content.textbookPage', page(claim('19 m/s')), 2);
    snapshots.mockClear(); expect((await call(pair)).comparison.passages.map((p: { rev: number; latestRev: number }) => [p.rev, p.latestRev])).toEqual([[1, 1], [1, 2]]);
    expect(snapshots).toHaveBeenCalledTimes(1); expect((await call(pair + 'x')).comparison).toBeNull();
    await db.query("UPDATE facts SET purpose='{storage}' WHERE id=$1", [other]); expect((await call(pair)).comparison).toBeNull();
    await db.query("UPDATE facts SET purpose='{storage,teaching}' WHERE id=$1", [other]); await db.query("UPDATE fact_revs SET data=data||'{\"purposePreset\":\"save_only\"}'::jsonb WHERE fact_id=$1 AND rev=2", [other]); expect((await call(pair)).comparison).toBeNull(); await db.query('UPDATE facts SET retracted_rev=current_rev WHERE id=$1', [other]);
    expect((await call(pair)).comparison).toBeNull(); expect((await db.query('SELECT clock FROM learners')).rows).toEqual([{ clock: 0 }]);
  } finally { await db.close(); }
}, 20_000);
