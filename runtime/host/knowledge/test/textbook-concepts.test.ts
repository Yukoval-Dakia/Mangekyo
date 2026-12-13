import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { factId, listFactIds, stableId } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { mockProviderSettings } from '../../companion/test/fixtures/studio-config.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import type { StudioRouteKit } from '../../core/context.ts';
import { createHttpRouteKit, type CompiledHttpRoute } from '../../core/http-kit.ts';
import { studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { readMasterySnapshot } from '../graph-mastery-read.ts';
import { createKnowledgeRoutePack } from '../routes.ts';
import { openTextbook, readTextbookLinkedConcepts } from '../textbook.ts';

function invokeCompiledRoute(
  routes: readonly CompiledHttpRoute[],
  method: string,
  path: string,
  body?: Record<string, unknown>,
) {
  const url = new URL(`http://127.0.0.1${path}`);
  const route = routes.find(r => r.method === method && r.match(url.pathname));
  if (!route) throw new Error(`Route not found: ${method} ${path}`);
  const params = route.match(url.pathname)!;
  let status = 200;
  let payload = '';
  const res = {
    setHeader: () => res,
    writeHead(code: number) {
      status = code;
      return res;
    },
    end(chunk?: string | Buffer) {
      payload = chunk ? chunk.toString() : '';
    },
  } as unknown as ServerResponse;
  return route
    .action({ headers: { 'content-type': 'application/json' }, __body: body } as unknown as IncomingMessage, res, params, url)
    .then(() => ({ status, json: payload ? (JSON.parse(payload) as Record<string, unknown>) : null }));
}

describe('MAN-62 bidirectional Living Textbook <-> Knowledge Graph Concept linking', () => {
  it('MAN-150 保护原段，将学习者原话作为 L2 新图钉，采纳后才落地', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const textbook = openTextbook(db, await studioModule('content'), createStudioCommandHooks());
      const original = { id: 'b1', parentId: null, body: { kind: 'text', text: '[pin:原注] 动量守恒' } };
      const page = await textbook.create({
        learner: studioLearner, requestId: 'man150-create', clientEditSeq: 1, purpose: ['storage', 'teaching'],
        page: { title: '动量守恒', blocks: [original] },
      });
      const routes: CompiledHttpRoute[] = [];
      const kit = createHttpRouteKit(routes, {
        readJson: async req => (req as unknown as { __body: Record<string, unknown> }).__body,
        parseWatermark: () => '0',
      });
      createKnowledgeRoutePack({
        textbook, iqdb: {} as never, relationReview: {} as never, organizer: {} as never,
      })(kit as StudioRouteKit);

      const scope = { learner: studioLearner, id: page.id };
      const quote = '当且仅当合外力为零，系统总动量才守恒。';
      const post = (expectedRev: number) => invokeCompiledRoute(routes, 'POST', `/api/textbooks/${page.id}/thought-pin`, {
        requestId: 'man150-turn', expectedRev, blockId: original.id, quote,
      });
      await expect(post(2)).rejects.toMatchObject({ status: 409 });
      const result = await post(1);
      expect(result.status).toBe(201);
      const proposalId = String(result.json!.proposalId);
      expect((await post(1)).json?.proposalId).toBe(proposalId);
      expect(await textbook.get(scope)).toMatchObject({ rev: 1, blocks: [original] });
      const proposal = await textbook.proposal(scope, proposalId);
      expect(proposal.status).toBe('proposed');
      expect(proposal.items).toMatchObject([{ state: 'ready', edit: { kind: 'insert_after', afterId: 'b1' } }]);
      const blockIds = proposal.items.map(item => item.edit.blockId);
      expect(await textbook.proposal(scope, proposalId, { blockIds })).toMatchObject({ status: 'applied' });
      await expect(post(2)).rejects.toMatchObject({ status: 409 });
      expect(await textbook.get(scope)).toMatchObject({
        rev: 2, blocks: [original, { body: { kind: 'text', text: `[pin:${quote}]` } }],
      });
    }, { postgres: false });
  });

  it('creates, deduplicates, block-anchors, lists on shelf, unlinks, and relinks concepts cleanly', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const content = await studioModule('content');
      const hooks = createStudioCommandHooks();
      const textbook = openTextbook(db, content, hooks);

      const page1 = await textbook.create({
        learner: studioLearner,
        requestId: 'tb-c-page-1',
        clientEditSeq: 1,
        purpose: ['storage', 'teaching'],
        page: {
          title: '线性递推与不动点法',
          blocks: [
            { id: 'b-intro', parentId: null, body: { kind: 'text', text: '把非齐次递推平移为等比数列。' } },
            { id: 'b-formula', parentId: null, body: { kind: 'formula', latex: 'a_{n+1} - c = p(a_n - c)' } },
          ],
        },
      });
      const page2 = await textbook.create({
        learner: studioLearner,
        requestId: 'tb-c-page-2',
        clientEditSeq: 1,
        purpose: ['storage', 'teaching'],
        page: {
          title: '特征方程补充页',
          blocks: [{ id: 'b-other', parentId: null, body: { kind: 'text', text: '另一份活教材。' } }],
        },
      });

      const longSummary = '不动点平移通过求解 c = p c + q 将线性非齐次递推转化为等比递推，' +
        '核心在于确认 p ≠ 1，从而直接得到通项公式并在考场快速验算首项与公比是否自洽。'.repeat(2);

      // 1. Create & link a brand-new concept -> get() returns linkedConcepts, list({ shelf: true }) includes linkedConceptTitles
      const first = await textbook.linkConcept({
        learner: studioLearner,
        id: page1.id,
        requestId: 'link-new-1',
        title: '线性递推不动点平移',
        summary: longSummary,
      });
      expect(first.title).toBe('线性递推不动点平移');
      expect(first.edgeId).toBeTruthy();
      expect(first.edgeRev).toBe(1);
      expect(first.blockId).toBeUndefined();
      expect(first.linkedConcepts).toHaveLength(1);
      expect(first.linkedConcepts[0]).toMatchObject({
        id: first.id,
        title: '线性递推不动点平移',
        edgeId: first.edgeId,
        edgeRev: 1,
      });
      expect(first.linkedConcepts[0]?.summary?.length).toBeLessThanOrEqual(120);
      expect(first.linkedConcepts[0]?.summary).toContain('不动点平移');

      const fetched = await textbook.get({ learner: studioLearner, id: page1.id });
      expect(fetched.kind).toBe('textbook');
      if (fetched.kind === 'textbook') {
        expect(fetched.linkedConcepts).toEqual(first.linkedConcepts);
      }

      const shelf = await textbook.list({ learner: studioLearner, shelf: true });
      const shelfPage1 = shelf.pages.find(p => p.id === page1.id);
      expect(shelfPage1?.linkedConceptTitles).toEqual(['线性递推不动点平移']);
      expect(shelfPage1?.linkedConceptCount).toBe(1);

      // 2. Linking the same normalized name a second time reuses the existing concept (zero duplicates) & is idempotent on page level
      const secondSameName = await textbook.linkConcept({
        learner: studioLearner,
        id: page1.id,
        requestId: 'link-dup-2',
        title: '  线性递推不动点平移  ',
      });
      expect(secondSameName.id).toBe(first.id);
      expect(secondSameName.edgeId).toBe(first.edgeId);

      // Link same normalized name to page2 -> still reuses the SAME concept entity (zero duplicate concept facts)
      const page2Link = await textbook.linkConcept({
        learner: studioLearner,
        id: page2.id,
        requestId: 'link-page2-same-name',
        title: '线性递推不动点平移',
      });
      expect(page2Link.id).toBe(first.id);
      const conceptIdsInDb = await studioHost(db).snapshot(tx => listFactIds(tx, { types: [assetType] }));
      expect(conceptIdsInDb).toEqual([first.id]);

      // 3. Block-anchored linking binds cleanly and returns blockId in linkedConcepts
      const anchored = await textbook.linkConcept({
        learner: studioLearner,
        id: page1.id,
        requestId: 'link-block-3',
        conceptId: first.id,
        blockId: 'b-formula',
      });
      expect(anchored.id).toBe(first.id);
      expect(anchored.blockId).toBe('b-formula');
      expect(anchored.edgeId).not.toBe(first.edgeId);
      expect(anchored.linkedConcepts).toHaveLength(2);
      expect(anchored.linkedConcepts.some(c => c.edgeId === anchored.edgeId && c.blockId === 'b-formula')).toBe(true);
      expect(anchored.linkedConcepts.some(c => c.edgeId === first.edgeId && c.blockId === undefined)).toBe(true);

      const { graph } = await studioHost(db).snapshot(tx =>
        readMasterySnapshot(tx, 'storage', async () => {}, new Date().toISOString()));
      const linked = graph.nodes.find(node => node.id === first.id);
      expect(linked?.counts.textbooks).toBe(2);
      expect(linked?.textbooks.map(page => page.id).sort()).toEqual([page1.id, page2.id].sort());

      // Verify worst-state masteryState derivation across masteryPulse.blocks (fragile > decaying > steady > unknown)
      const withPulse = await studioHost(db).snapshot(tx =>
        readTextbookLinkedConcepts(tx, async () => {}, { id: page1.id, purpose: 'storage' }, {
          blocks: [
            { blockId: 'b-intro', concepts: [{ conceptId: first.id, state: 'steady' }] },
            { blockId: 'b-formula', concepts: [{ conceptId: first.id, state: 'fragile' }] },
          ],
        }),
      );
      expect(withPulse.every(c => c.masteryState === 'fragile')).toBe(true);

      // 4. unlinkConcept retracts the explains edge via withdrawKnowledgeEdge and removes it from linkedConcepts
      const unlinkedBlock = await textbook.unlinkConcept({ learner: studioLearner, id: page1.id, edgeId: anchored.edgeId });
      expect(unlinkedBlock.status).toBe('unlinked');
      expect(unlinkedBlock.edgeId).toBe(anchored.edgeId);
      expect(unlinkedBlock.linkedConcepts.map(c => c.edgeId)).toEqual([first.edgeId]);

      const unlinkedPage = await textbook.unlinkConcept({ learner: studioLearner, id: page1.id, edgeId: first.edgeId });
      expect(unlinkedPage.linkedConcepts).toEqual([]);

      const shelfAfterUnlink = await textbook.list({ learner: studioLearner, shelf: true });
      const shelfPage1After = shelfAfterUnlink.pages.find(p => p.id === page1.id);
      expect(shelfPage1After?.linkedConceptTitles).toBeUndefined();
      expect(shelfPage1After?.linkedConceptCount).toBeUndefined();

      // Re-linking after unlinking creates a fresh edge cleanly without already_exists conflict
      const relinked = await textbook.linkConcept({
        learner: studioLearner,
        id: page1.id,
        requestId: 'relink-after-unlink-4',
        conceptId: first.id,
      });
      expect(relinked.edgeId).not.toBe(first.edgeId);
      expect(relinked.linkedConcepts).toHaveLength(1);

      // 5. Invalid/missing blockId, conceptId, title, or wrong page edgeId returns clean 400/404
      await expect(
        textbook.linkConcept({ learner: studioLearner, id: page1.id, requestId: 'bad-empty' }),
      ).rejects.toMatchObject({ status: 400 });

      await expect(
        textbook.linkConcept({ learner: studioLearner, id: page1.id, requestId: 'bad-block', title: '特征根', blockId: 'missing-blk' }),
      ).rejects.toMatchObject({ status: 404 });

      await expect(
        textbook.linkConcept({
          learner: studioLearner,
          id: page1.id,
          requestId: 'bad-concept',
          conceptId: factId(stableId('non-existent-concept')),
        }),
      ).rejects.toMatchObject({ status: 404 });

      await expect(
        textbook.linkConcept({ learner: studioLearner, id: page1.id, requestId: 'concept-is-page', conceptId: page2.id }),
      ).rejects.toMatchObject({ status: 404 });

      await expect(
        textbook.unlinkConcept({ learner: studioLearner, id: page1.id, edgeId: page2Link.edgeId }),
      ).rejects.toMatchObject({ status: 404 });

      await expect(
        textbook.unlinkConcept({ learner: studioLearner, id: page1.id, edgeId: 'not-a-ulid' }),
      ).rejects.toMatchObject({ status: 400 });

      // 6. Route pack mounts POST /api/textbooks/:ulid/concepts (201) & DELETE /api/textbooks/:ulid/concepts/:ulid (200)
      const routes: CompiledHttpRoute[] = [];
      const kit = createHttpRouteKit(routes, {
        readJson: async req => ((req as unknown as { __body?: Record<string, unknown> }).__body ?? {}),
        parseWatermark: () => '0',
      });
      createKnowledgeRoutePack({
        textbook,
        iqdb: {} as never,
        relationReview: {} as never,
        organizer: {} as never,
      })(kit as StudioRouteKit);

      const postRes = await invokeCompiledRoute(routes, 'POST', `/api/textbooks/${page1.id}/concepts`, {
        requestId: 'http-link-1',
        title: '特征方程判别法',
        blockId: 'b-intro',
      });
      expect(postRes.status).toBe(201);
      expect(postRes.json).toMatchObject({ title: '特征方程判别法', blockId: 'b-intro' });
      const createdEdgeId = String(postRes.json!.edgeId);

      const delRes = await invokeCompiledRoute(routes, 'DELETE', `/api/textbooks/${page1.id}/concepts/${createdEdgeId}`);
      expect(delRes.status).toBe(200);
      expect(delRes.json).toMatchObject({ status: 'unlinked', edgeId: createdEdgeId });
    }, { postgres: false });
  }, 20_000);

  it('generate accepts conceptIds[] and binds all requested concepts onto the authored textbook page', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const content = await studioModule('content');
      const hooks = createStudioCommandHooks();
      const mkx = { source: '<Formula expr="x=2x+1"/>', fallback: '该递推的不动点是负一。' };
      const textbook = openTextbook(db, content, hooks, undefined, undefined, {
        loadProvider: async () => ({
          ...mockProviderSettings({ id: 'mock', baseUrl: 'http://127.0.0.1:3425/v1', model: 'mock-author', reasoningEffort: 'low', apiKey: '' }),
          allowSearch: false,
        }),
        authorTextbook: async context => ({
          draft: {
            mode: 'full',
            title: `${context.topic} 综合活教材`,
            summary: '多概念联结生成测试摘要。',
            tags: [],
            sourceIds: [],
            sections: [
              { heading: '核心方法', kind: 'explanation', body: '将不动点法与特征根法统一到递推通项体系中。' },
              { heading: '不动点', kind: 'interactive', body: '', mkx },
            ],
          },
          usage: { model: 'mock-author', reportedModel: 'mock-author', durationMs: 4 },
        }),
      });

      // Seed a starter page so we can create two valid teaching-authorized concepts via linkConcept
      const seedPage = await textbook.create({
        learner: studioLearner,
        requestId: 'gen-seed-page',
        clientEditSeq: 1,
        purpose: ['storage', 'teaching'],
        page: { title: '数列基础', blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '递推数列基础材料。' } }] },
      });
      const c1 = await textbook.linkConcept({
        learner: studioLearner,
        id: seedPage.id,
        requestId: 'gen-concept-01',
        title: '不动点平移法',
        summary: '用于一阶线性非齐次递推求通项。',
      });
      const c2 = await textbook.linkConcept({
        learner: studioLearner,
        id: seedPage.id,
        requestId: 'gen-concept-02',
        title: '二阶特征方程',
        summary: '用于常系数二阶线性齐次递推求通项。',
      });

      const generated = await textbook.generate({
        learner: studioLearner,
        requestId: 'gen-multi-concept-01',
        mode: 'full',
        topic: '线性递推求通项',
        conceptIds: [c1.id, c2.id],
      });
      const page = await textbook.get({ learner: studioLearner, id: generated.id });
      expect(page.kind).toBe('textbook');
      if (page.kind === 'textbook') {
        expect(page.blocks).toContainEqual({ id: 'section-2-lab', parentId: null, body: { kind: 'mkx', ...mkx } });
        expect(page.linkedConcepts.map(c => c.id).sort()).toEqual([c1.id, c2.id].sort());
      }
    }, { postgres: false });
  }, 20_000);
});
