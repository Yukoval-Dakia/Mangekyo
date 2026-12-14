import { expect, it } from 'vitest';
import { factId, listLiveFactRows, stableId } from '@mangekyo/kernel/host-api';
import { knowledgeEdgeEvidenceType, knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { mutateFactAccess, seedStudioFact, seedStudioTurn } from '../../companion/test/fixtures/studio-pg.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { openMotifBreakdown } from '../routes.ts';
import { openKnowledgeEdgeEvidence } from '../source-read.ts';
import { openTextbook } from '../textbook.ts';

const id = (name: string) => factId(stableId('man151', name));
const ref = (name: string) => ({ id: id(name), rev: 1, accessEpoch: '0' });
const grants = ['storage', 'teaching'];
const edgeId = id('motif');
const example = '若酶已饱和，继续提高底物浓度也无法按比例加快反应。';

it.each(['首轮', '追问后', '即时追问'])('MAN-151 %s举反例，领取唯一引子，核实共创回合，确认后双向回读，撤权即消隐', async phase => {
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    const textbook = openTextbook(db, await studioModule('content'), createStudioCommandHooks());
    const motifs = openMotifBreakdown(db);
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      for (const [title, topic] of [['电阻', '物理'], ['酶', '生物']] as const) {
        await seedStudioFact(tx, tick, id(title), 'content.asset', {
          kind: 'concept', title, tags: ['学科:' + topic], blocks: [], basis: [], aliases: [], merged_into: null,
        }, grants);
        await seedStudioFact(tx, tick, id(title + '笔记'), 'activity.organizerNote', { title, text: '我的笔记' }, grants);
        const note = ref(title + '笔记');
        await seedStudioFact(tx, tick, id(title + '关联'), knowledgeEdgeType, {
          kind: 'related_to', scope: topic, from: { kind: 'note', sourceUse: note }, to: { kind: 'concept', sourceUse: ref(title) },
          sourceUses: [note, ref(title)],
        }, grants);
      }
      await seedStudioFact(tx, tick, edgeId, knowledgeEdgeType, {
        kind: 'shares_motif', scope: '比例关系', sourceUses: [ref('电阻'), ref('酶')],
        from: { kind: 'concept', sourceUse: ref('电阻') }, to: { kind: 'concept', sourceUse: ref('酶') },
        motifBridge: { sharedSkeleton: '输入与响应成比例', analogyBreakdown: '酶会饱和', disciplines: ['物理', '生物'] },
      }, grants);
    }));
    const pages: string[] = [];
    for (const title of ['电阻', '酶']) {
      const page = await textbook.create({
        learner: studioLearner, requestId: 'create-' + id(title), clientEditSeq: 1, purpose: grants,
        page: { title, blocks: [{ id: 'intro', parentId: null, body: { kind: 'text', text: title } }] },
      });
      await textbook.linkConcept({ learner: studioLearner, id: page.id, requestId: 'link-' + id(title), conceptId: id(title) });
      pages.push(page.id);
      expect((await motifs.list(page.id)).pairs.map(p => p.edgeId)).toEqual([edgeId]);
    }
    const offers = await Promise.all([motifs.offer({ edgeId, pageId: pages[0] }), motifs.offer({ edgeId })]);
    expect(offers.filter(Boolean)).toHaveLength(1);
    const view = offers.find(Boolean)!;
    expect(view.prompt).toContain('输入与响应成比例');
    expect(view.prompt).not.toContain('酶会饱和');
    expect(await motifs.offer({ edgeId, pageId: pages[1] })).toBeNull();
    const scope = { edgeId, day: view.day, pageId: view.pageId };
    await expect(motifs.probe(scope)).resolves.toEqual(view);
    const turnId = id('turn');
    const quote = `【${view.title}】\n${view.prompt}`;
    const parentId = phase === '追问后' ? id('anchor') : null;
    if (parentId) {
      await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
        await seedStudioTurn(tx, tick, parentId, id('ask'), {
          sessionId: parentId, parentId: null, answer: quote,
        }, { message: '如果持续提高输入，响应还会按比例增加吗？' });
      }));
    }
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      const checkId = phase === '即时追问' ? id('probe') : undefined;
      await seedStudioTurn(tx, tick, turnId, id('reply'), {
        sessionId: parentId ?? turnId, parentId, answer: checkId ? quote : parentId ? example : quote + '\n\n' + example,
      }, { message: '饱和后比例关系不再成立。', motif: { learnerQuote: example, checkId } });
      if (checkId) await seedStudioFact(tx, tick, checkId, 'activity.interactiveCheck', {
        checkId, turnId, sessionId: turnId, intent: 'probe', conceptIds: [], promptSummary: '举一个反例。',
        response: { answers: [{ slotId: 's', path: '', value: { kind: 'text', value: example } }] },
        outcome: 'unknown', occurredAt: new Date().toISOString(), evidenceTier: 'assisted',
      }, grants);
      await seedStudioTurn(tx, tick, id('missing'), id('invalid'), {
        sessionId: id('missing'), parentId: null, answer: quote + '\n\n还没想好',
      }, { message: '「反例成立」' });
      for (const [name, reply] of [
        ['invalid-quote', { motif: { learnerQuote: '换过的话' } }],
        ['care', { motif: { learnerQuote: example }, carePause: { active: true } }],
      ] as const) {
        await seedStudioTurn(tx, tick, id(name), id(name + '-reply'), {
          sessionId: id(name), parentId: null, answer: quote + '\n\n' + example,
        }, { message: '先停一下。', ...reply });
      }
    }));
    for (const name of ['invalid-quote', 'care']) {
      await expect(motifs.confirm({ ...scope, turnId: id(name), confirmed: true })).rejects.toMatchObject({ status: 409 });
    }
    await expect(motifs.confirm({ ...scope, turnId })).rejects.toMatchObject({ status: 409 });
    await expect(motifs.confirm({ ...scope, turnId: id('missing'), confirmed: true })).rejects.toMatchObject({ status: 409 });
    expect((await motifs.list()).notes).toEqual([]);
    const server = await startStudioHttp(db, {});
    const request = { ...scope, turnId, confirmed: true };
    try {
      const api = studioJsonApi<{ evidenceId: string }>(server.origin);
      const result = await api('POST', '/api/knowledge/graph/motif-evidence', request);
      expect(result.status, JSON.stringify(result.body)).toBe(201);
      await expect(motifs.confirm(request)).resolves.toMatchObject({ evidenceId: result.body.evidenceId });
    } finally {
      await server.close();
    }
    const rows = await host.snapshot(tx => listLiveFactRows(tx, { types: [knowledgeEdgeEvidenceType], purpose: 'teaching' }));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.data).toMatchObject({ motifNote: { edgeRef: ref('motif'), turnRef: ref('turn') } });
    for (const pageId of [undefined, ...pages]) {
      expect((await motifs.list(pageId)).notes).toEqual([{ id: rows[0]!.id, edgeId, text: example }]);
    }
    const tracked: string[] = [];
    const access = { recipient: 'workspace' as const, purpose: 'teaching', maySend: () => true };
    const opened = await host.snapshot(tx => openKnowledgeEdgeEvidence(tx, rows[0]!.id, {
      ...access, track: fact => { tracked.push(fact.ref.id); },
    }));
    expect(opened).toMatchObject({ title: '跨域边界笔记', noteType: 'motif_note', edgeId, text: example });
    expect(opened && 'method' in opened).toBe(false);
    expect(tracked).toEqual(expect.arrayContaining([edgeId, turnId, rows[0]!.id]));
    for (const target of [...(phase === '即时追问' ? [id('probe')] : []), id('酶'), edgeId, id('电阻笔记'), rows[0]!.id]) {
      await mutateFactAccess(db, target, { purpose: ['storage'] });
      expect((await motifs.list()).notes).toEqual([]);
      if (target === id('probe')) await expect(motifs.confirm(request)).rejects.toMatchObject({ status: 409 });
      else if (target !== rows[0]!.id) {
        await expect(motifs.probe(scope)).rejects.toMatchObject({ status: 409 });
        await expect(motifs.confirm(request)).rejects.toMatchObject({ status: 409 });
      }
      await mutateFactAccess(db, target, { purpose: grants });
      expect((await motifs.list()).notes).toHaveLength(1);
    }
    await mutateFactAccess(db, turnId, { purpose: ['storage'], bumpEpoch: true });
    for (const pageId of [undefined, ...pages]) expect((await motifs.list(pageId)).notes).toEqual([]);
    expect(await host.snapshot(tx => openKnowledgeEdgeEvidence(tx, rows[0]!.id, access))).toBeUndefined();
    await expect(motifs.confirm(request)).rejects.toMatchObject({ status: 409 });
    await mutateFactAccess(db, id('酶笔记'), { purpose: ['storage'], bumpEpoch: true });
    expect((await motifs.list()).pairs).toEqual([]);
    await expect(motifs.probe(scope)).rejects.toMatchObject({ status: 409 });
    await mutateFactAccess(db, edgeId, { purpose: ['storage'], bumpEpoch: true });
    await expect(motifs.confirm(request)).rejects.toMatchObject({ status: 409 });
  }, { postgres: Boolean(testDatabaseUrl) });
}, 30_000);
