import { expect, it, vi } from 'vitest';
import { listFactIds, type Db } from '@mangekyo/kernel/host-api';
import { openIntake } from '../../core/intake.ts';
import { createCommandHandler } from '../../../../kernel/src/commands/handle.ts';
import { commandId, factId, learnerId } from '../../../../kernel/src/declarations/ids.ts';
import type { TextbookBlock } from '@mangekyo/module-content/views/textbook-page';
import { organizerNoteType } from '@mangekyo/module-activity/views/organizer-note';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { openTextbook, openWorkspaceTextbook, TextbookConflictError } from '../../knowledge/textbook.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { mutateFactAccess, seedStudioFact, seedStudioRevisions, studioPgTest } from './fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
import { mockProviderSettings, openStudioTestConfig } from './fixtures/studio-config.ts';

const learner = learnerId(stableId('textbook', 'learner'));
const purpose = ['storage', 'teaching'];
const hooks = { async onFactsChanged() {} };
const paragraph = (id: string, text: string) => ({ id, parentId: null, body: { kind: 'text' as const, text } });

async function bookServer(db: Db) {
  const [content, companion] = await loadStudioTestModules('content', 'companion');
  const textbook = openTextbook(db, content, hooks);
  const http = await startStudioHttp(db, { textbook });
  const api = studioJsonApi<{
    proposalId: string; items: { edit: { blockId: string } }[]; result: { undo_token: string };
    conflictId: string; quote: { confirmation: string };
  }>(http.origin);
  const { send, sendAs } = studioTestCommands(db, [content, companion], 'book-review', 'teaching');
  const create = (id: string, title: string, blocks: TextbookBlock[], basis?: unknown[]) =>
    send('content.createTextbookPage', id, {
      id, clientEditSeq: 0, purpose, page: { title, blocks, ...(basis && { basis }) },
    });
  const suggest = (id: string, rev: number, edit: { blockId: string }) =>
    sendAs('content.reviseTextbookPage', edit.blockId, {
      id, expectedRev: rev, clientEditSeq: rev, edits: [edit],
    }, 'companion');
  return { ...http, api, textbook, content, send, create, suggest };
}

studioPgTest('MAN-672 暂缓概念后隐藏教材提议，拒绝采纳、手动引用和同伴写入', async db => {
  await using book = await bookServer(db);
  const { api, send } = book;
  const id = stableId('held-page'), target = stableId('held-concept');
  const basis = [{ id: target, rev: 1, epoch: '0', type: 'content.asset' }];
  const blocks = [paragraph('a', '分母表示平分的份数。')];
  const body = blocks[0]!.body;
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, target, 'content.asset', { kind: 'concept', title: '分数', blocks }, purpose)));
  await book.create(id, '分数', blocks, basis);
  const edit = { kind: 'insert_after', afterId: 'a', blockId: 'b', body };
  const { commandId } = await book.suggest(id, 1, edit);
  const path = '/api/textbooks/' + id, proposal = path + '/proposals/' + commandId;
  expect((await api('GET', proposal)).status).toBe(200);
  await send('companion.setMemoryHold', 'hold', { target, held: true }, 'storage');
  expect.soft((await api('GET', path + '/proposals')).body).toMatchObject({ proposals: [] });
  expect.soft((await api('GET', proposal)).status).toBe(403);
  expect.soft((await api('POST', proposal, { blockIds: ['b'] })).status).toBe(403);
  const request = { requestId: 'held-write', clientEditSeq: 2 };
  expect.soft((await api('POST', path, { ...request, expectedRev: 1, edits: [edit] })).status).toBe(403);
  const source = {
    fact: { learner: studioLearner, id: target, rev: 1 }, type: 'content.asset', anchor: { kind: 'whole' },
  };
  for (const ref of [{ kind: 'image', source, alt: '图' }, { kind: 'reference', target: source, role: 'citation' }]) {
    const page = { title: '来源', blocks: [{ id: 'a', parentId: null, body: ref }] };
    expect.soft((await api('POST', '/api/textbooks', { ...request, page })).status).toBe(403);
  }
  const save = openWorkspaceTextbook({
    db, turn: stableId('held-turn'), opened: new Map(), basis: () => basis,
    maySend: () => true, async authorize() {}, saved() {},
  });
  expect.soft(await save({ title: '分数', blocks: [...blocks, { id: 'b', parentId: null, body }] }, 1))
    .toMatchObject({ ok: false, code: 'access_revoked' });
  await send('companion.setMemoryHold', 'release', { target, held: false }, 'storage');
  expect.soft((await api('GET', path)).body).toMatchObject({ rev: 1, blocks });
  expect((await api('GET', proposal)).body).toMatchObject({ status: 'proposed' });
});

studioPgTest('MAN-672 手动空页和 save_page 空壳、无依据、超块数、超码点及满 20 版均不写入', async db => {
  await using book = await bookServer(db);
  const title = '平行线', type = 'content.textbookPage';
  const block = (id: string) => paragraph(id, '直线' + id);
  const list = { id: 'list', parentId: null, body: { kind: 'list', order: 'bullet' } };
  for (const blocks of [[], [list]]) {
    const requestId = 'manual-empty-' + blocks.length;
    const response = await book.api('POST', '/api/textbooks', { requestId, clientEditSeq: 1, page: { title, blocks } });
    expect.soft(response.status).toBe(400);
  }
  const page = { title, blocks: [block('a'), block('b')] };
  const refs = [1, 20].map(rev => ({ id: stableId(title, String(rev)), rev, type, epoch: '0' }));
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    for (const { id, rev } of refs)
      await seedStudioRevisions(tx, tick, id, type, [page, ...Array(rev - 1).fill(page)], purpose);
  }));
  const [first, full] = refs;
  const basis: typeof refs = [];
  const saved: unknown[] = [];
  const save = openWorkspaceTextbook({
    db, turn: stableId('growth-turn'), opened: new Map(refs.map(r => [r.id, r])), basis: () => basis,
    maySend: () => true, async authorize() {}, saved: receipt => saved.push(receipt),
  });
  let step = 0;
  const denied = async (args: object) => expect.soft(await save({ ...args }, ++step)).toMatchObject({ ok: false });
  await denied(page);
  basis.push(first!);
  await denied({ title, content: '单段' });
  await denied({ title, blocks: [block('a'), list] });
  await denied({ title, blocks: Array.from({ length: 64 }, (_, i) => block(String(i))) });
  const patch = (ref: string, content: string) => ({
    ref, patch: [{ op: 'insert_after', target: 'a', block_id: 'c', content }],
  });
  await denied(patch(first!.id, '𠮷'.repeat(11995)));
  await denied(patch(full!.id, '新段落'));
  await denied({
    ref: first!.id, patch: [{ op: 'replace_anchor', target: 'a', anchor: 'a', content: '字'.repeat(12000) }],
  });
  expect.soft(saved).toEqual([]);
  expect(await save(page, ++step)).toMatchObject({ ok: true, status: 'saved' });
  expect(await save(patch(first!.id, '𠮷'.repeat(11994)), ++step)).toMatchObject({ ok: true, status: 'proposed' });
});

it.skipIf(!testDatabaseUrl)('serves nested pages, retains conflicting edits, and scopes reference access', () =>
  withLearnerDatabase(learner, async db => {
    const [content, activity] = await loadStudioTestModules('content', 'activity');
    const textbook = openTextbook(db, content, hooks);
    const request = (name: string) => stableId('textbook-request', name);
    const page = (id: string, parentId: string | null, text: string): TextbookBlock => ({ id, parentId, body: { kind: 'text', text } });
    const create = (name: string, title: string, blocks: TextbookBlock[]) => textbook.create({ learner, requestId: request(name), clientEditSeq: 0, page: { title, blocks } });
    const blocks = [page('root', null, '一级'), page('second', 'root', '二级'), page('third', 'second', '三级'), page('fourth', 'third', '四级'), page('fifth', 'fourth', '五级'), page('sixth', 'fifth', '六级')];
    const created = await create('create', '嵌套教材', blocks);
    const edit = (name: string, seq: number, rev: number, blockId: string, text: string) => ({
      learner, requestId: request(name), id: created.id, expectedRev: rev, clientEditSeq: seq, edits: [{ kind: 'rewrite', blockId, body: { kind: 'text', text } }],
    });
    expect(created).toMatchObject({ id: created.id, expectedRev: null, rev: 1, clientEditSeq: 0, state: 'done' });
    expect(await create('create', '嵌套教材', blocks)).toEqual(created);
    expect((await textbook.list({ learner })).pages[0]).toMatchObject({ id: created.id, purpose: ['storage'], readOnly: false });
    await expect(create('create', '另一页', blocks)).rejects.toMatchObject({ status: 409 });

    const firstEdit = edit('edit-1', 1, 1, 'sixth', '第一端的新稿');
    const first = await textbook.revise(firstEdit);
    expect(first).toMatchObject({ rev: 2, expectedRev: 1, clientEditSeq: 1, requestId: request('edit-1') });
    expect(await textbook.revise(firstEdit)).toEqual(first);
    await expect(textbook.revise({ ...firstEdit, ...edit('duplicate-seq', 1, 1, 'fifth', '同序号的不同编辑') }))
      .rejects.toMatchObject({ code: 'CLIENT_EDIT_SEQ_CONFLICT', current: { rev: 2 }, originalEdit: { expectedRev: 1 }, previousReceipt: { commandId: first.commandId } });

    expect(await textbook.revise({ ...firstEdit, requestId: request('replayed-edit') })).toMatchObject({ requestId: request('replayed-edit'), commandId: first.commandId, rev: 2 });
    const race = await Promise.allSettled([textbook.revise(edit('left', 2, 2, 'fifth', '左端保留稿')), textbook.revise(edit('right', 3, 2, 'fourth', '右端保留稿'))]);
    const loser = race.find(r => r.status === 'rejected');
    expect(race.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    if (loser?.status !== 'rejected') throw new Error('Concurrent revision did not conflict');
    expect(loser.reason).toBeInstanceOf(TextbookConflictError);
    expect(loser.reason).toMatchObject({ current: { rev: 3 }, originalEdit: { expectedRev: 2 } });
    expect(JSON.stringify(loser.reason.originalEdit.edits)).toMatch(/左端保留稿|右端保留稿/);
    expect(JSON.stringify(await textbook.get({ learner, id: created.id }))).toContain('第一端的新稿');

    expect(await textbook.openBlock({ learner, id: created.id, rev: 1, blockId: 'sixth', mode: 'following' })).toMatchObject({ block: { id: 'sixth', parentId: 'fifth' }, siblingIndex: 0, ref: { rev: 3 } });
    expect(await textbook.openBlock({ learner, id: created.id, rev: 1, blockId: 'sixth' })).toMatchObject({ ref: { rev: 1 }, block: { body: { kind: 'text', text: '六级' } } });

    const citation = await create('citation', '引用来源', [page('source', null, '来源正文')]);
    const linked = await create('linked', '引用页', [{ id: 'quote', parentId: null, body: { kind: 'reference', role: 'citation', target: { fact: { learner, id: citation.id, rev: 1 }, type: 'content.textbookPage', anchor: { kind: 'block', blockId: 'source' } } } } as unknown as TextbookBlock]);
    const linkedView = await textbook.get({ learner, id: linked.id });
    expect(linkedView.kind === 'textbook' && linkedView.references[0]).toMatchObject({ blockId: 'quote', ref: { id: citation.id, rev: 1 }, anchor: { blockId: 'source' } });
    await expect(textbook.get({ learner, id: linked.id, purpose: 'teaching' })).rejects.toMatchObject({ status: 403 });
    await expect(textbook.revise({ ...edit('denied', 4, 3, 'root', '不应写入'), purpose: 'teaching' })).rejects.toMatchObject({ status: 403 });
    expect((await db.query<{ count: number }>("SELECT count(*)::int AS count FROM commands WHERE state='done'")).rows[0]?.count).toBe(5);

    expect(await textbook.revise({ ...edit('local-patch', 4, 3, 'sixth', ''), edits: [
      { kind: 'replace_anchor', blockId: 'sixth', anchor: '新稿', replacement: '修订' },
      { kind: 'insert_after', blockId: 'example', afterId: 'sixth', body: { kind: 'text', text: '例子' } },
    ] })).toMatchObject({ rev: 4 });
    expect(await textbook.openBlock({ learner, id: created.id, blockId: 'sixth' })).toMatchObject({ block: { body: { text: '第一端的修订' } } });
    expect(await textbook.openBlock({ learner, id: created.id, blockId: 'example' })).toMatchObject({ block: { parentId: 'fifth' }, siblingIndex: 1 });
    expect(await textbook.revise({ ...edit('delete-example', 5, 4, 'example', ''), edits: [{ kind: 'delete_block', blockId: 'example' }] })).toMatchObject({ rev: 5 });
    expect(await textbook.openBlock({ learner, id: created.id, rev: 4, blockId: 'example' })).toMatchObject({ block: { id: 'example' } });

    const noteId = factId(stableId('legacy', 'note'));
    await createCommandHandler(db, { modules: [activity], hooks: { async onFactsChanged() {} } })({
      learner, actor: 'learner', purpose: 'storage', type: 'activity.organizerCreateNote', id: commandId(stableId('legacy', 'create')),
      input: { id: noteId, title: '旧笔记', markdown: '原正文', materialId: null },
    });
    expect(await textbook.get({ learner, id: noteId })).toMatchObject({ kind: 'legacyNote', readOnly: true, owner: organizerNoteType, id: noteId, rev: 1, purpose: ['storage'], markdown: '原正文' });
    expect((await textbook.list({ learner })).legacyNotes[0]).toMatchObject({ id: noteId, readOnly: true });
    await expect(textbook.revise({ ...edit('legacy-edit', 1, 1, 'anything', '不能迁移'), id: noteId })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('只能读取') });

    let url = 'http://127.0.0.1:3425/v1';
    let seenPurpose: string | undefined;
    const loadProvider = async () =>
      mockProviderSettings({ id: 'm', baseUrl: url, model: 'm', reasoningEffort: 'low', apiKey: '' });
    const tbGen = openTextbook(db, content, hooks, undefined, undefined, {
      loadProvider,
      authorTextbook: async (c, opts) => {
        seenPurpose = opts?.authority?.purpose;
        return { draft: { mode: 'full', title: `${c.topic}精讲`, summary: '摘要', tags: [], sourceIds: [], sections: [
          { heading: '直觉', kind: 'overview', body: '概念直觉说明。' }, { heading: '例题', kind: 'example', body: '典型例题解析。' },
        ] }, usage: { model: 'm', durationMs: 1 } };
      },
    });
    await expect(tbGen.generate({ learner, requestId: request('gen-404'), topic: '无' })).rejects.toMatchObject({ status: 404 });
    const pId = factId(stableId('tb-gen', 'p'));
    await createCommandHandler(db, { modules: [content], hooks: { async onFactsChanged() {} } })({
      learner, actor: 'learner', purpose: 'teaching', id: commandId(stableId('tb-gen', 'p')), type: 'content.createTextbookPage',
      input: { id: pId, clientEditSeq: 0, purpose: ['storage', 'teaching'], page: { title: '极限基础', blocks: [page('b', null, 'lim 定义与邻域')] } },
    });
    url = '';
    await expect(tbGen.generate({ learner, requestId: request('gen-503'), topic: '极限' })).rejects.toMatchObject({ status: 503 });
    url = 'http://127.0.0.1:3425/v1';
    const generated = await tbGen.generate({ learner, requestId: request('gen-201'), topic: '极限' });
    expect(seenPurpose).toBe('teaching');
    expect(generated).toMatchObject({ title: '极限精讲', undo_token: expect.any(String) });
    // S1: real authorTextbookWithModel path enforces live TextbookEvidenceAuthority on mid-run memoryHold.
    const tbReal = openTextbook(db, content, hooks, undefined, undefined, { loadProvider });
    const holdFetch = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
      await studioHost(db, { learner }).lockedTx(tx => tx.withLearnerWrite(tick =>
        seedStudioFact(
          tx, tick, stableId('tb-hold', pId), 'companion.memoryHold', { target: pId, held: true }, ['storage'],
        )));
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({
          title: '极限速查', summary: '基于教材页生成速查。', tags: [], sourceIds: [pId],
          sections: [{ heading: '定义', kind: 'overview', body: 'epsilon-delta 严格定义。', sourceIds: [pId] },
            { heading: '总结', kind: 'summary', body: '核对邻域与去心条件。', sourceIds: [pId] }],
        }) } }],
      });
    });
    try {
      await expect(tbReal.generate({ learner, requestId: request('gen-s1-hold'), topic: '极限', mode: 'cheatsheet' }))
        .rejects.toThrow();
    } finally { holdFetch.mockRestore(); }
    expect(await tbGen.undo({ learner, id: generated.id }, generated.undo_token)).toMatchObject({ status: 'withdrawn' });
    await expect(tbGen.get({ learner, id: generated.id })).rejects.toMatchObject({ status: 403 });
    await expect(tbGen.proposal({ learner, id: pId }, stableId('missing-prop'), { blockIds: [] })).rejects.toMatchObject({ status: 404 });
  }));

studioPgTest('统一采纳从待审教材候选推断选区，错误选择不终结提议，重放只写一版', async db => {
  await using book = await bookServer(db);
  const { api, textbook } = book;
  const id = stableId('book-review', 'page');
  const intro = paragraph('intro', '例题');
  await book.create(id, '教材', [intro]);
  const edit = { kind: 'insert_after', blockId: 'example', afterId: intro.id, body: intro.body };
  const { commandId } = await book.suggest(id, 1, edit);
  const accept = (input: unknown) => api('POST', '/api/proposals/' + commandId + '/accept', input);
  const legacy = `/api/textbooks/${id}/proposals/${commandId}`;
  expect((await api('POST', legacy, {})).status).toBe(400);
  expect((await api('POST', legacy.replace(id, stableId('other-page')), { blockIds: [] })).status).toBe(404);
  const relation = '/api/workspace/relations/proposals/' + commandId;
  expect((await api('POST', relation, { decision: 'reject' })).status).toBe(404);
  for (const blockIds of [[], null, 'example', ['unknown'], ['example', 'example']]) {
    expect((await accept({ blockIds })).status).toBe(400);
  }
  const preview = await textbook.proposal({ learner: studioLearner, id }, commandId);
  expect(preview).toMatchObject({ status: 'proposed', blockIds: [], items: [{ state: 'ready', edit }] });
  const [result, replay] = await Promise.all([accept({}), api('POST', legacy, { blockIds: ['example'] })]);
  expect(result).toMatchObject({ status: 200, body: { status: 'applied', blockIds: ['example'], result: { id, rev: 2 } } });
  expect(await accept({})).toEqual(result);
  expect(replay).toEqual(result);
  expect(await textbook.get({ learner: studioLearner, id })).toMatchObject({
    rev: 2, blocks: [intro, { id: 'example', body: intro.body }],
  });
  const next = await book.suggest(id, 2, { ...edit, blockId: 'another' });
  const applied = await textbook.proposal({ learner: studioLearner, id }, next.commandId, 'accept');
  const token = applied.result?.undo_token;
  expect(token).toEqual(expect.any(String));
  await textbook.undo({ learner: studioLearner, id }, token);
  expect((await api('GET', legacy)).body).toMatchObject({ status: 'applied', result: { rev: 2 } });
});

studioPgTest('MAN-465/466/470/172 选页、纠正、确认、撤回与跨端草稿', async db => {
  const learner = studioLearner;
  using cleanup = { [Symbol.dispose]: openStudioTestConfig('textbook-original-', {}, { intake: true }).close };
  await using book = await bookServer(db);
  const { api, textbook } = book;
  const [capture] = await loadStudioTestModules('capture');
  const intake = openIntake(db, capture, book.content);
  const id = factId(stableId('book'));
  const path = '/api/textbooks/' + id, proposals = path + '/proposals';
  const quote = '溶液是混合物。', title = '化学笔记';
  const original = await intake.capture({ requestId: 'book-source', deletionWatermark: '0', purposePreset: 'learning',
    title, filename: 'book.txt', bytes: Buffer.from(quote) });
  if (!('id' in original)) throw Error();
  const material = factId(original.id);
  const ask = (fields = {}) => api('POST', '/api/materials/' + material + '/interrogate', {
    action: 'quote', requestId: 'selection', quote, start: 0, materialRev: 1, intakeRev: original.revision, ...fields,
  });
  expect((await ask()).body).toMatchObject({ kind: 'choose', pages: [] });
  const intro = paragraph('a', '惯性');
  const create = (id: string, title: string) => book.create(id, title, [intro]);
  await create(id, '物理');
  for (const action of ['compare', 'quote']) {
    expect((await ask({ action })).body).toMatchObject({ kind: 'choose', pages: [{ id, rev: 1 }] });
  }
  const peer = stableId('same-title');
  await create(peer, title);
  expect((await ask({ action: 'compare' })).body).toMatchObject({ kind: 'compare', pageId: peer });
  await create(stableId('ambiguous'), title);
  expect((await ask()).body).toMatchObject({ kind: 'choose' });
  await mutateFactAccess(db, peer, { purpose: ['storage'], bumpEpoch: true });
  for (const page of [{ pageId: peer, pageRev: 1 }, { pageId: id, pageRev: 2 }])
    expect(await ask(page)).toMatchObject({ status: 409, body: { code: 'target_revision_changed' } });
  expect((await api('GET', proposals)).body).toMatchObject({ proposals: [] });
  const { proposalId } = (await ask({ pageId: id, pageRev: 1 })).body;
  const review = proposals + '/' + proposalId;
  const accept = '/api/proposals/' + proposalId + '/accept';
  const preview = (await api('GET', review)).body;
  expect(preview).toMatchObject({ status: 'proposed', quote: { changed: false } });
  const fix = (rev: number, text: string) => intake.correct({
    materialId: material, expectedRev: original.revision + rev - 1, requestId: 'book-correct-' + rev, text,
  });
  await fix(1, '前言。' + quote);
  expect((await api('GET', review)).body.quote).toMatchObject({ changed: false });
  expect((await ask()).body).toMatchObject({ code: 'source_revision_changed' });
  await fix(2, quote + quote);
  const repeated = (await api('GET', review)).body.quote;
  expect(repeated).toMatchObject({ changed: true, ambiguous: true, confirmation: expect.any(String) });
  const blockIds = [preview.items[0]!.edit.blockId];
  expect((await api('POST', accept, {})).status).toBe(409);
  await fix(3, '又一次更正。');
  expect((await api('POST', review, { blockIds, retainHistorical: repeated.confirmation })).status).toBe(409);
  expect((await api('GET', path)).body).toMatchObject({ rev: 1, blocks: [{ id: 'a' }] });
  const retainHistorical = (await api('GET', review)).body.quote.confirmation;
  const applied = await api('POST', review, { blockIds, retainHistorical });
  expect(applied.body).toMatchObject({ status: 'applied', result: { rev: 2 } });
  const linked = await ask({ action: 'compare', materialRev: 4, intakeRev: original.revision + 3, quote: '又一次更正。' });
  expect(linked.body).toMatchObject({ kind: 'compare', pageId: id });
  const undo = () => api('POST', path + '/undo', { undo_token: applied.body.result.undo_token });
  for (const run of ['initial', 'replay']) expect((await undo()).body, run).toMatchObject({ ref: { rev: 3 } });
  expect((await api('GET', review)).body.result).toEqual({ id, rev: 2 });
  expect((await api('GET', path + '?rev=2')).body).toMatchObject({
    blocks: [{ id: 'a' }, { body: { text: quote } }],
    basis: expect.arrayContaining([
      expect.objectContaining({ id: material, rev: 1 }),
      expect.objectContaining({ type: 'activity.intakeDocument', rev: original.revision }),
    ]),
  });
  const draft = { requestId: 'device-two', expectedRev: 1, clientEditSeq: 8,
    edits: [{ kind: 'rewrite', blockId: 'a', body: { kind: 'text', text: '牛顿第一定律' } }] };
  const clash = await api('POST', path, draft);
  expect(clash).toMatchObject({ status: 409, body: { conflictId: expect.any(String) } });
  const { conflictId } = clash.body;
  expect((await api('POST', path + '/draft', draft)).body.conflictId).toBe(conflictId);
  expect((await api('GET', path + '/conflicts')).body).toMatchObject({
    drafts: [{ conflictId, base: 1, edit: draft.edits[0], original: intro }],
  });
  for (const purpose of ['storage', 'teaching', 'research']) {
    const types = ['content.textbookConflict'];
    const ids = await db.tx({ learner }, tx => listFactIds(tx, { types, purpose }));
    expect(ids).toEqual(purpose === 'storage' ? [conflictId] : []);
  }
  await expect(textbook.conflicts({ learner, id, purpose: 'teaching' })).rejects.toMatchObject({ status: 403 });
  const merge = { ...draft, requestId: 'merge-device-two', clientEditSeq: 9, expectedRev: 3, conflictId };
  expect(await api('POST', path, merge)).toMatchObject({ status: 200, body: { rev: 4 } });
  expect((await api('GET', path + '/conflicts')).body).toEqual({ id, drafts: [] });
  expect((await api('GET', proposals)).body).toMatchObject({ proposals: [{ proposalId, status: 'reverted' }] });
  const another = await api('POST', path, { ...draft, requestId: 'third-device', clientEditSeq: 10 });
  const discard = path + '/conflicts/' + another.body.conflictId + '/discard';
  expect((await api('POST', discard, {})).status).toBe(200);
  expect((await api('GET', path + '/conflicts')).body).toEqual({ id, drafts: [] });
  expect((await api('GET', path)).body).toMatchObject({ rev: 4, blocks: [{ body: draft.edits[0]!.body }] });
  await mutateFactAccess(db, material, { purpose: ['storage'], bumpEpoch: true });
  expect((await api('GET', proposals)).body).toMatchObject({ proposals: [] });
  expect((await api('GET', review)).status).toBe(403);
  expect((await api('POST', review, { blockIds, retainHistorical })).status).toBe(403);
});
