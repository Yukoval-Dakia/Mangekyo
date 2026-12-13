import { expect, it } from 'vitest';
import { factId, listFactIds, readLearnerClock, stableId } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { mutateFactAccess, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { studioHost, studioLearner as learner, studioModule } from '../../core/identity.ts';
import { attachmentSources } from '../../core/reading.ts';
import { createReadingPositionRoutePack } from '../reading-position.ts';
import { openTextbook } from '../textbook.ts';

it('MAN-147 回读原件，逐字摘入只提议新块，复核时服从撤权', { timeout: 20_000 }, async () => {
  await withLearnerDatabase(learner, async db => {
    const host = studioHost(db);
    const id = factId(stableId('man-147-material'));
    const quote = '温度不变，压强增大。';
    const text = `# 气体\n\n${quote}\n\n## 附录\n\n单位表`;
    const purpose = ['storage', 'teaching'];
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, id, 'activity.textMaterial', { title: '气体', text }, purpose);
    }));
    const textbook = openTextbook(db, await studioModule('content'), createStudioCommandHooks());
    const original = { id: 'a', parentId: null, body: { kind: 'text', text: '[pin:原注] 温度不变，压强减小。' } };
    const page = await textbook.create({
      learner, requestId: 'man147-create', clientEditSeq: 1, purpose, page: { title: '气体', blocks: [original] },
    });
    const http = await startStudioHttp(db, { textbook, routePacks: [createReadingPositionRoutePack(db)] });
    const api = studioJsonApi<{ proposalId: string }>(http.origin, { strict: true });
    const root = `/api/materials/${id}`;
    const ask = (action: string, value = quote) => api('POST', root + '/interrogate', {
      action, start: text.indexOf(quote), quote: value, materialRev: 1, requestId: 'man147-' + action,
    });
    const scope = { learner, id: page.id };
    const facts = () => host.snapshot(tx => listFactIds(tx, { types: ['activity.workbookAttempt', 'activity.studyTurn'] }));
    try {
      const before = await host.snapshot(readLearnerClock);
      expect((await api('GET', root + '/reading')).body).toMatchObject({
        text, learningUse: true, interrogation: { skimRoute: [{ label: '主干' }, { label: '细节查表' }] },
      });
      expect((await api('GET', '/api/workspace')).body).toMatchObject({ materials: [{ id, borrowedSliceCount: 0 }] });
      expect((await ask('compare')).body).toMatchObject({ kind: 'compare', passage: original.body.text });
      expect((await ask('premise')).body).toMatchObject({ kind: 'premise', attachment: { id, text: quote } });
      expect((await ask('quote', '温度不变，压强减小。')).status).toBe(422);
      expect(await host.snapshot(readLearnerClock)).toBe(before);
      const updatedAt = '2025-01-03T02:00:00.000Z';
      expect((await api('POST', root + '/reading-position', {
        requestId: 'man147-position', paragraphAnchor: id + '-p02', updatedAt,
      })).body).toMatchObject({ saved: true });
      expect((await api('GET', '/api/workspace')).body).toMatchObject({ materials: [{ id, lastOpenedAt: updatedAt }] });
      const result = await ask('quote');
      expect(result.body).toMatchObject({ kind: 'proposed', pageId: page.id });
      const { proposalId } = result.body;
      const proposal = await textbook.proposal(scope, proposalId);
      expect(proposal.status).toBe('proposed');
      expect(proposal.items).toMatchObject([{ edit: { kind: 'insert_after', afterId: 'a', body: { text: quote } } }]);
      expect(await textbook.get(scope)).toMatchObject({ rev: 1, blocks: [original] });
      expect(await facts()).toEqual([]);
      await mutateFactAccess(db, id, { purpose: ['storage'] });
      expect((await api('GET', root + '/reading')).body).toMatchObject({ text, learningUse: false, interrogation: null });
      for (const action of ['quote', 'compare', 'premise']) expect((await ask(action)).status).toBe(403);
      await expect(textbook.proposal(scope, proposalId)).rejects.toThrow();
      expect(await facts()).toEqual([]);
    } finally { await http.close(); }
  }, { postgres: false });
});

it('MAN-147 长文从预览外摘句，采纳后只计一次，单独撤回提取文本即隔离', { timeout: 20_000 }, async () => {
  await withLearnerDatabase(learner, async db => {
    const host = studioHost(db);
    const id = factId(stableId('man-147-large'));
    const document = factId(stableId('intake-document', id));
    const quote = '查表时应先换算单位。';
    const title = '测量讲义';
    const text = `# 测量\n\n${'测量原理。'.repeat(850)}\n\n## 附录\n\n${quote}`;
    const purpose = ['storage', 'teaching'];
    const savedAt = '2024-01-03T02:00:00.000Z';
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, id, 'activity.textMaterial', { title, text: text.slice(0, 4000), savedAt }, purpose);
      await seedStudioFact(tx, tick, document, 'activity.intakeDocument', {
        title, materialId: id, purposePreset: 'learning',
        original: { name: '讲义.txt', mediaType: 'text/plain', size: text.length, sha256: 'a'.repeat(64) },
        extraction: {
          status: 'ok', method: 'utf8', text, error: null, warnings: [], pages: null, truncated: false, characterCount: text.length,
        },
      }, purpose);
    }));
    const textbook = openTextbook(db, await studioModule('content'), createStudioCommandHooks());
    const original = { id: 'a', parentId: null, body: { kind: 'text', text: '测量原理。' } };
    const page = await textbook.create({
      learner, requestId: 'man147-long-create', clientEditSeq: 1, purpose, page: { title: '测量', blocks: [original] },
    });
    const http = await startStudioHttp(db, { textbook });
    const api = studioJsonApi<{ proposalId: string }>(http.origin, { strict: true });
    const root = `/api/materials/${id}`;
    const body = { action: 'quote', start: text.indexOf(quote), quote, materialRev: 1, intakeRev: 1, requestId: 'man147-long-quote' };
    const scope = { learner, id: page.id };
    try {
      expect((await api('GET', root + '/reading')).body).toMatchObject({ text, learningUse: true });
      expect((await api('POST', root + '/interrogate', { ...body, intakeRev: 2 })).status).toBe(409);
      const attachment = { id, title, text: quote, mode: 'ask' as const };
      const bind = () => host.snapshot(tx => attachmentSources(tx, attachment));
      expect(await bind()).toBeDefined();
      const result = await api('POST', root + '/interrogate', body);
      expect(result.body).toMatchObject({ kind: 'proposed' });
      const { proposalId } = result.body;
      const proposal = await textbook.proposal(scope, proposalId);
      expect(proposal.status).toBe('proposed');
      expect((await api('GET', '/api/workspace')).body).toMatchObject({ materials: [{ id, savedAt, borrowedSliceCount: 0 }] });
      const blockIds = proposal.items.map(item => item.edit.blockId);
      expect(await textbook.proposal(scope, proposalId, { blockIds })).toMatchObject({ status: 'applied' });
      expect(await textbook.get(scope)).toMatchObject({ rev: 2, blocks: [original, { body: { text: quote } }] });
      expect((await api('GET', root + '/reading')).body).toMatchObject({ borrowedSliceCount: 1 });
      expect((await api('GET', '/api/workspace')).body).toMatchObject({ materials: [{ id, borrowedSliceCount: 1 }] });
      await textbook.revise({
        learner, id: page.id, expectedRev: 2, clientEditSeq: 3, requestId: 'man147-delete-quote',
        edits: [{ kind: 'delete_block', blockId: blockIds[0]! }],
      });
      expect((await api('GET', root + '/reading')).body).toMatchObject({ borrowedSliceCount: 0 });
      expect((await api('GET', '/api/workspace')).body).toMatchObject({ materials: [{ id, borrowedSliceCount: 0 }] });
      const requote = await api('POST', root + '/interrogate', { ...body, requestId: 'man147-long-requote' });
      expect(requote.body).toMatchObject({ kind: 'proposed' });
      const requoteProposal = await textbook.proposal(scope, requote.body.proposalId);
      const nextBlockIds = requoteProposal.items.map(item => item.edit.blockId);
      expect(nextBlockIds[0]).not.toBe(blockIds[0]);
      expect(await textbook.proposal(scope, requote.body.proposalId, { blockIds: nextBlockIds })).toMatchObject({ status: 'applied' });
      expect((await api('GET', '/api/workspace')).body).toMatchObject({ materials: [{ id, borrowedSliceCount: 1 }] });
      expect((await api('POST', root + '/interrogate', { ...body, requestId: 'man147-dup-requote' })).status).toBe(409);
      await mutateFactAccess(db, document, { purpose: ['storage'], bumpEpoch: true });
      expect(await bind()).toBeUndefined();
      expect((await api('GET', root + '/reading?purpose=teaching')).status).toBe(403);
      expect((await api('GET', root + '/reading')).body).toMatchObject({ text, learningUse: false, interrogation: null });
      expect((await api('POST', root + '/interrogate', body)).status).toBe(403);
      await mutateFactAccess(db, id, { retract: true });
      expect((await api('GET', root + '/reading')).status).toBe(404);
      expect((await api('POST', root + '/interrogate', body)).status).toBe(404);
    } finally { await http.close(); }
  }, { postgres: false });
});
