import { expect, it } from 'vitest';
import { listLiveFactRows, listWorkRows, stableId } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { assetType, textbookPageType } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { studioHost, studioLearner } from '../../core/identity.ts';
import { openIntake } from '../../core/intake.ts';
import { visionIntakeRoute } from '../../core/intake-vision.ts';
import { openTextbook } from '../../knowledge/textbook.ts';
import { openTransparency } from '../../research/transparency.ts';
import { loadStudioTestModules } from './modules.ts';
import { openStudioTestConfig } from './fixtures/studio-config.ts';
import {
  closeServer, intakePng, listenLoopback, startStudioHttp, studioJsonApi, testIntakeServer, uploadForm,
} from './fixtures/studio-http.ts';
import { seedStudioFact } from './fixtures/studio-pg.ts';

type Metadata = Awaited<ReturnType<ReturnType<typeof openIntake>['metadata']>>;
const ids = ['private', 'allowed', 'other'].map(key => stableId('man126', key));
const [privateId, allowed, other] = ids as [string, string, string];

it('MAN-126 仅保存不识别，授权后按实时教学目录投影，改挂仅更新本份原件', { timeout: 30000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    const config = openStudioTestConfig('receipt-', {}, { intake: true });
    const [capture, content] = await loadStudioTestModules('capture', 'content');
    const intake = openIntake(db, capture, content);
    const host = studioHost(db);
    const server = testIntakeServer(() => intake);
    const origin = `http://127.0.0.1:${await listenLoopback(server)}`;
    const api = studioJsonApi<Metadata>(origin, { strict: true });
    try {
      const concept = (title: string, aliases: string[] = []) => ({ kind: 'concept', title, aliases, blocks: [] });
      await host.tx(tx => tx.withLearnerWrite(async tick => {
        await seedStudioFact(tx, tick, privateId, assetType, concept('二次函数最值'), ['storage']);
        await seedStudioFact(tx, tick, stableId('man126', 'derived'), assetType, {
          ...concept('二次函数最值，求'), basis: [{ id: privateId, rev: 1, epoch: '1', type: assetType }],
        }, ['storage', 'teaching']);
        await seedStudioFact(tx, tick, allowed, assetType, concept('抛物线', ['二次函数']), ['storage', 'teaching']);
      }));
      const form = uploadForm({ requestId: 'receipt-save-only', deletionWatermark: '0' }, [
        { filename: 'note.txt', mediaType: 'text/plain', content: '第 12 题 已知二次函数最值，求 x。' },
      ]);
      const started = performance.now();
      const response = await fetch(origin + '/api/intake', { method: 'POST', body: form });
      expect(response.status).toBe(201);
      const saved = await response.json() as Metadata;
      expect(performance.now() - started).toBeLessThan(2000);
      expect(saved).toMatchObject({
        teaching: false, purposePreset: 'save_only',
        captureReceipt: { state: 'saved_only', fragmentKind: null, matchedConcept: null, suggestedActions: [] },
      });
      const path = '/api/materials/' + saved.id;
      const link = (conceptId: string, expectedRev: number) => api('POST', path + '/receipt-concept', { conceptId, expectedRev });
      expect((await link(allowed, saved.revision)).status).toBe(403);
      await expect(intake.metadata(saved.id)).resolves.toMatchObject({ captureReceipt: saved.captureReceipt });
      const { body, status } = await api('POST', path + '/enable-learning', { expectedRev: saved.revision });
      expect(status).toBe(200);
      expect(body.captureReceipt).toMatchObject({
        state: 'learning', matchedConcept: { id: allowed, title: '抛物线' }, fragmentKind: 'single_question',
        suggestedActions: [{ kind: 'practice_focus' }, { kind: 'link_concept_bundle' }],
      });
      const graphNotes = async (conceptId: string) => {
        const node = (await openTransparency(db).knowledgeGraph()).nodes.find(item => item.id === conceptId)!;
        expect(node.sources).toHaveLength(node.counts.notes);
        if (node.sources.length) expect(node.sources[0]?.id).toBe(saved.id);
        return node.counts.notes;
      };
      expect(await graphNotes(allowed)).toBe(0);
      expect((await link(privateId, body.revision)).status).toBe(403);
      expect((await link(allowed, body.revision)).body.captureReceipt).toMatchObject({ linked: true });
      expect(await graphNotes(allowed)).toBe(1);
      await host.tx(tx => tx.withLearnerWrite(tick =>
        seedStudioFact(tx, tick, other, assetType, concept('极值'), ['storage', 'teaching'])));
      expect(await graphNotes(other)).toBe(0);
      expect((await link(other, body.revision)).body.captureReceipt).toMatchObject({ linked: true, matchedConcept: { id: other } });
      expect(await graphNotes(allowed)).toBe(0);
      expect(await graphNotes(other)).toBe(1);
      expect((await intake.metadata(saved.id)).captureReceipt).toMatchObject({ matchedConcept: { id: other } });
      expect(await host.snapshot(tx => listLiveFactRows(tx, { types: [knowledgeEdgeType] }))).toHaveLength(1);
      const photo = await intake.capture({ requestId: 'receipt-photo', filename: 'board.png', bytes: Buffer.from(intakePng) });
      expect(photo).toMatchObject({ extraction: { text: '', method: 'learner' }, captureReceipt: { state: 'saved_only' } });
      const jobs = () => host.snapshot(tx => listWorkRows(tx, { ...visionIntakeRoute, states: ['ready'] }));
      expect(await jobs()).toHaveLength(0);
      if ('id' in photo) {
        const queued = await intake.enableLearning(photo.id, { expectedRev: photo.revision });
        expect(queued.captureReceipt).toMatchObject({ state: 'learning', extractionPending: true });
        expect(await jobs()).toHaveLength(1);
      }
    } finally {
      await closeServer(server);
      config.close();
    }
  }, { postgres: false }));

it('MAN-126 教材并入核验版本，绿灯可撤回，保护页只写待审差异，新主题可建页或入包', { timeout: 30000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    const config = openStudioTestConfig('receipt-books-', {}, { intake: true });
    let server: Awaited<ReturnType<typeof startStudioHttp>> | undefined;
    try {
      const [capture, content] = await loadStudioTestModules('capture', 'content');
      const intake = openIntake(db, capture, content);
      const textbook = openTextbook(db, content, createStudioCommandHooks());
      server = await startStudioHttp(db, { intake, textbook });
      const api = studioJsonApi<Awaited<ReturnType<typeof textbook.mergeReceipt>>>(server.origin, { strict: true });
      const collect = async (requestId: string, text: string) => {
        const value = await intake.capture({ requestId, filename: 'note.txt', purposePreset: 'learning', bytes: Buffer.from(text) });
        if (!('id' in value)) throw new Error('缺少交入回执');
        return value;
      };
      const host = studioHost(db);
      const pages = () => host.snapshot(tx => listLiveFactRows(tx, { types: [textbookPageType] }));
      const makePage = async (title: string, text: string, requestId: string) => {
        const page = await textbook.create({
          learner: studioLearner, requestId, clientEditSeq: 1, purpose: ['storage', 'teaching'],
          page: { title, blocks: [{ id: 'a', parentId: null, body: { kind: 'text', text } }] },
        });
        return { learner: studioLearner, id: page.id };
      };
      const merge = (meta: Metadata, requestId: string) => {
        const r = meta.captureReceipt;
        const action = r.suggestedActions[0];
        if (r.state !== 'learning' || action?.kind !== 'merge_textbook') throw new Error('缺少并入动作');
        return textbook.mergeReceipt(meta.id, {
          requestId, expectedRev: meta.revision, pageId: action.pageId, pageRev: action.pageRev, conceptId: r.matchedConcept.id,
        });
      };
      const green = await makePage('微积分', '原段落', 'green-page');
      await textbook.linkConcept({ ...green, title: '导数', requestId: 'link-green' });
      const meta = await collect('green-note', '讲义：导数表示变化率');
      expect(meta.captureReceipt.suggestedActions[0]).toMatchObject({ pageId: green.id, autonomy: 'green_l1' });
      const result = await merge(meta, 'green-write');
      expect(result.undo_token).toMatch(/^undo:classroom-patch:/);
      expect((await pages())[0]?.data).toMatchObject({ blocks: [{}, { body: { text: '讲义：导数表示变化率' } }] });
      await expect(merge(meta, 'green-stale')).rejects.toMatchObject({ status: 409 });
      await textbook.undo(green, result.undo_token);
      expect((await pages())[0]?.data).toMatchObject({ blocks: [{ body: { text: '原段落' } }] });
      const pinned = await makePage('概率论', '[pin:不要动] 原句', 'sticky-page');
      await textbook.linkConcept({ ...pinned, title: '条件概率', requestId: 'link-sticky' });
      const note = await collect('sticky-note', '讲义：条件概率的直观解释');
      expect(note.captureReceipt.suggestedActions[0]).toMatchObject({ pageId: pinned.id, autonomy: 'yellow_l2' });
      const response = await api('POST', '/api/materials/' + note.id + '/receipt-textbook', {
        requestId: 'sticky-write', expectedRev: note.revision, pageId: pinned.id, pageRev: 1,
        conceptId: note.captureReceipt.matchedConcept?.id,
      });
      expect(response.status).toBe(200);
      const parked = response.body;
      expect(parked).toMatchObject({ before: '[pin:不要动] 原句', addition: '讲义：条件概率的直观解释' });
      expect(parked.undo_token).toBeUndefined();
      expect((await pages()).find(p => p.id === pinned.id)?.currentRev).toBe(1);
      expect(await textbook.proposals(pinned)).toMatchObject({ proposals: [{ proposalId: parked.proposalId, status: 'proposed' }] });
      const decision = await api('POST', '/api/textbooks/' + pinned.id + '/proposals/' + parked.proposalId, {
        blockIds: [parked.blockId],
      });
      expect(decision.status).toBe(200);
      expect((await pages()).find(p => p.id === pinned.id)?.data).toMatchObject({
        blocks: [{ body: { text: '[pin:不要动] 原句' } }, { body: { text: '讲义：条件概率的直观解释' } }],
      });
      const prose = await collect('new-prose', '我不懂光合作用');
      const fresh = await merge(prose, 'new-page');
      expect(fresh.undo_token).toBeTruthy();
      await textbook.undo({ learner: studioLearner, id: fresh.pageId }, fresh.undo_token);
      expect(await pages()).toHaveLength(2);
      const trace = await collect('new-stack', 'TypeError: foo is undefined');
      expect(trace.captureReceipt.fragmentKind).toBe('error_trace');
      const linked = await intake.linkConcept(trace.id, {
        expectedRev: trace.revision, conceptId: null, title: trace.captureReceipt.matchedConcept?.title,
      });
      expect(linked.captureReceipt).toMatchObject({ linked: true, matchedConcept: { isNewTopic: false } });
      const createdConceptId = linked.captureReceipt.matchedConcept?.id;
      expect(createdConceptId).toBeTruthy();
      expect((await openTransparency(db).knowledgeGraph()).nodes.find(node => node.id === createdConceptId)?.counts.notes).toBe(1);
    } finally {
      await server?.close();
      config.close();
    }
  }, { postgres: false }));
