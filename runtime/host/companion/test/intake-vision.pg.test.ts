import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { aroundAll, describe, expect, it } from 'vitest';
import type { JsonObject, LoadedModule } from '@mangekyo/kernel/host-api';
import { choiceAnswer } from '@mangekyo/module-capture/views/intake-question-cards';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { factId } from '../../../../kernel/src/declarations/ids.ts';
import { acknowledgeStartedWork, type WorkRef } from '../../../../kernel/src/work/index.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { intakeIdFor } from '../../core/intake-lifecycle.ts';
import {
  openPaperReturnVision, openVisionIntakeWork, paperVisionDeriver, runPdfVisionStage, visionIntakeRoute,
} from '../../core/intake-vision.ts';
import { RequestError } from '../../core/endpoint-kit.ts';
import { cloudIntakeRoute, openCloudIntakeWork, intakeOptions, openIntake, type IntakeMetadata } from '../../core/intake.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { enqueueFacultyFactWakes, readFacultyWakeEvent } from '../../research/faculty-wake.ts';
import { onLearningChanges } from '../../research/event-hooks.ts';
import { openResearch } from '../../research/research.ts';
import { stableId, storageRead, studioHost, studioLearner, teachingRead, toWitness } from '../../core/identity.ts';
import { openRelationReview } from '../../knowledge/organizer-relations.ts';
import { boardNotes, readBoardLinks } from '../../knowledge/board-notes.ts';
import { openTextbook } from '../../knowledge/textbook.ts';
import { openTransparency } from '../../research/transparency.ts';
import { intakeQuestionConceptEdgeId } from '@mangekyo/module-content/views/intake-question-bank';
import { openOverviewEdge } from '@mangekyo/module-content/views/knowledge-edge';
import { backfillTeachingGraph } from '../../knowledge/teaching-cascade.ts';
import { openIqdb } from '../../knowledge/iqdb.ts';
import { openWorkspaceAccess } from '../workspace-access.ts';
import { previewOriginalAnswer } from '../original-answer.ts';
import { relayStarted } from './fixtures/teaching-worker.ts';
import {
  mutateFactAccess, questionAssessmentContract, seedMemoryHold, seedStudioFact, simpleQuestionAsset,
} from './fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
import { closeServer, jsonBody, listenLoopback, startMockServer, testIntakeServer, uploadForm } from './fixtures/studio-http.ts';
import { openStudioTestConfig } from './fixtures/studio-config.ts';

describe.skipIf(!testDatabaseUrl)('async vision intake in PostgreSQL', () => {
  let db: Parameters<typeof openIntake>[0], intake: ReturnType<typeof openIntake>, origin = '', modelOrigin = '', png: Uint8Array<ArrayBuffer>;
  let orderedPages: Uint8Array<ArrayBuffer>[];
  let textbooks: ReturnType<typeof openTextbook>;
  let captureModule: LoadedModule, content: LoadedModule, activity: LoadedModule, companion: LoadedModule;
  let plan: LoadedModule;
  let iqdb: ReturnType<typeof openIqdb>, workbook: ReturnType<typeof openWorkbook>;
  const sourceBank = (hooks = createStudioCommandHooks()) =>
    openIqdb(db, false, async () => { throw Error(); }, content, hooks, activity, captureModule);
  let beforeModelReply: (() => Promise<boolean>) | undefined;
  let config: ReturnType<typeof openStudioTestConfig>;
  const setModel = (model: string) => {
    const provider = { id: 'studio', label: 'Studio', baseUrl: modelOrigin, protocol: 'openai' as const, model, reasoningEffort: 'default', apiKey: 'test-key', credentialRevision: 'vision-cred-1' };
    config.writeSettings({ version: 2, activeProviderId: 'studio', mcpServers: [], allowSearch: false, providers: [provider], routes: { vision: 'studio' } });
    config.writeAccess({ version: 1, routes: { studio: { enabled: true, baseUrl: provider.baseUrl, protocol: provider.protocol, revision: 'vision-grant-1', credentialRevision: provider.credentialRevision } } });
  };
  const modelRequests: unknown[] = [];
  const ocr = { version: 'vision-paper-ocr-v1', paperTitle: '视觉试卷', subject: '数学', pageNote: null, questions: [{ index: 1, number: '1', questionType: 'calculation', stem: '计算 $\\frac{1}{2}$', options: [], studentAnswer: { status: 'present', text: '$\\frac{1}{2}$' }, redInk: { verdict: 'correct', marks: [], correction: null, score: '1' }, unclearSegments: [] }], freeformText: null, warnings: [] };
  aroundAll(run => withLearnerDatabase(studioLearner, async database => {
    db = database; config = openStudioTestConfig('mangekyo-intake-vision-', { MANGEKYO_MINERU_TOKEN: 'fixture' }, { intake: true });
    [captureModule, content, activity, companion, plan] =
      await loadStudioTestModules('capture', 'content', 'activity', 'companion', 'plan');
    intake = openIntake(db, captureModule, content);
    iqdb = openIqdb(db, false, async () => { throw Error(); }, content, createStudioCommandHooks());
    workbook = openWorkbook(db, activity);
    textbooks = openTextbook(db, content, { async onFactsChanged() {} });
    const sharp: (bytes: Buffer) => { png(): { toBuffer(): Promise<Buffer> } } = createRequire(
      new URL('../../../../executors/document-extraction/package.json', import.meta.url))('sharp');
    const raster = async (svg: string) => new Uint8Array(await sharp(Buffer.from(svg)).png().toBuffer());
    png = await raster('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200">' +
      '<rect width="300" height="200" fill="white"/><path d="M20 30H230V50H20ZM20 70H245V90H20Z"/></svg>');
    orderedPages = await Promise.all([1, 2, 3, 4].map(page => raster(
      '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="200"><rect width="600" height="200" fill="white"/>' +
      `<rect x="10" y="160" width="${page * 31}" height="15"/>` +
      `<text x="35" y="106" font-size="54" fill="black">SAMPLE PAGE ${page}</text></svg>`,
    )));
    const api = testIntakeServer(() => intake);
    const model = await startMockServer(async (_req, res, raw) => {
      if (!raw) { res.writeHead(400).end(); return; }
      modelRequests.push(JSON.parse(raw)); res.setHeader('content-type', 'application/json');
      const empty = await beforeModelReply?.();
      res.end(JSON.stringify({ model: 'vision-strong', choices: [{ message: { content: empty ? '' : JSON.stringify(ocr) } }], usage: { prompt_tokens: 1200, completion_tokens: 340, total_tokens: 1540 } }));
    });
    try { origin = `http://127.0.0.1:${await listenLoopback(api)}`; modelOrigin = model.origin; await run(); }
    finally { if (api.listening) await closeServer(api); await model.close(); config.close(); }
  }));

  const postForm = async (path: string, form: FormData) => {
    const started = Date.now(), response = await fetch(origin + path, { method: 'POST', body: form });
    return { response, elapsed: Date.now() - started, receipt: await response.json() as IntakeMetadata };
  };
  const watermark = async () => (await intake.lifecycle.state()).watermark;
  const resolveVisionConfig = async () => ({ baseUrl: modelOrigin, model: 'vision-strong' });
  const visionCalls = async (id: string) => (await openTransparency(db).aiActivity()).usage.recentCalls
    .filter(call => call.label === 'vision-ocr' && call.ownerId === id);
  const postMaterial = (id: string, path: string, body: object) =>
    fetch(`${origin}/api/materials/${id}/${path}`, { method: 'POST', ...jsonBody(body) });
  const upload = async (fields: Parameters<typeof uploadForm>[0], files: Parameters<typeof uploadForm>[1]) =>
    postForm('/api/intake', uploadForm({ ...fields, deletionWatermark: await watermark() }, files));
  const photo = (filename: string) => ({ filename, content: png, mediaType: 'image/png' });
  const capture = (requestId: string, title?: string) =>
    upload({ requestId, title, purposePreset: 'learning' }, [photo('paper.png')]);
  const capturePages = (requestId: string, pages: readonly Uint8Array<ArrayBuffer>[], extraction?: string) =>
    upload({ requestId, purposePreset: 'learning', extraction },
      pages.map((content, i) => ({ ...photo(`p${i + 1}.png`), field: 'files', content })));
  const localOk = async () => ({ status: 'ok' as const, method: 'vision' as const, text: '本地识别', error: null, warnings: [], pages: 1, truncated: false, characterCount: 4 });
  async function workFor(route: { deriver: string } = visionIntakeRoute) {
    let selected: WorkRef | undefined;
    await relayStarted(db, route, async (ref, intent) => {
      if ((await db.query('SELECT 1 FROM work WHERE id=$1 AND execution_ref=$2', [ref.workId, intent])).rowCount)
        selected = { ...ref, executionRef: intent };
    });
    if (!selected) throw new Error('missing work for ' + route.deriver);
    return selected;
  }

  it('reads strong settings, rejects weak settings, and respects manual corrections', async () => {
    const first = await capture('vision-success'), receipt = first.receipt;
    expect(first.response.status).toBe(202);
    expect(first.elapsed).toBeLessThan(2000);
    expect(receipt).toMatchObject({ requestedExtraction: 'vision_llm', intakeStatus: 'queued', extraction: { status: 'pending' } });
    expect((await db.query("SELECT o.state FROM work w JOIN work_outbox o ON o.work_id=w.id WHERE w.slot_type='activity.intakeVisionExtraction' AND w.slot_key=$1", [intakeIdFor(factId(receipt.id))])).rows[0]).toEqual({ state: 'routed_pending' });
    expect(await (await fetch(origin + '/api/intake/options')).json()).toMatchObject({ visionOcr: false });
    setModel('group/powerful');
    expect(await (await fetch(origin + '/api/intake/options')).json()).toMatchObject({ visionOcr: true });
    await openVisionIntakeWork(db, intake).execute(await workFor());
    expect(modelRequests[0]).toMatchObject({ model: 'group/powerful', messages: expect.any(Array) });
    expect(await intake.metadata(receipt.id)).toMatchObject({ fullText: expect.stringContaining('计算 $\\frac{1}{2}$'), intakeStatus: 'ready',
      extraction: { method: 'vision_llm', status: 'ok', drafts: { pendingConfirmationCount: 1 } } });
    expect(await visionCalls(receipt.id)).toContainEqual(expect.objectContaining({
      model: 'vision-strong', promptTokens: 1200, completionTokens: 340, totalTokens: 1540,
    }));

    const { receipt: fallback } = await capture('vision-fallback'), ref = await workFor();
    setModel('group/flash');
    await openVisionIntakeWork(db, intake, { fallbackExtractLocal: localOk }).execute(ref);
    expect(await intake.metadata(fallback.id)).toMatchObject({ fullText: '本地识别', intakeStatus: 'fallback', extraction: { method: 'vision_fallback', status: 'ok' } });
    expect(await visionCalls(fallback.id)).toEqual([]);

    const { receipt: corrected } = await capture('vision-corrected'), stale = await workFor();
    await intake.correct({ materialId: corrected.id, expectedRev: corrected.revision, text: '人工更正', requestId: 'manual-vision' });
    await openVisionIntakeWork(db, intake).execute(stale);
    expect(await intake.metadata(corrected.id)).toMatchObject({ fullText: '人工更正', extraction: { status: 'corrected', method: 'learner' } });
    expect((await db.query("SELECT count(*)::int AS count FROM facts WHERE type ILIKE '%question%'")).rows[0]).toEqual({ count: 0 });
  });

  it.each(['photo', 'reverse', 'lost', 'pdf'])('MAN-531 同代凭据持有者与终结活动交错 %s', async mode => {
    const id = factId(stableId('paper-overlap', mode)), bytes = Buffer.from(png);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const host = studioHost(db), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, id, 'capture.source', {
      kind: 'paper-return', retentionPolicy: 'retained', occurredAt: null, recordedAt: null,
      unit: { kind: 'capture', title: '模拟纸卷', blocks: [] },
      originals: [{ name: 'p.png', blobRef: id, size: bytes.length, mediaType: 'image/png', sha256 }],
      paperReturn: { issuanceId: stableId('issuance', id), page: 1, original: 0 },
    }, ['storage', 'teaching'])));
    let retry = false;
    const wait = async () => {
      entered.resolve();
      await release.promise;
      throw new RequestError(409, 'cancelled');
    };
    const vision = openPaperReturnVision(db, captureModule, createStudioCommandHooks(), {
      resolveVisionConfig,
      readPage: async () => retry || mode === 'lost' ? bytes : wait(),
      extractPaperProcess: async (_, options) => {
        await options.fetch!(modelOrigin, { method: 'POST', body: '{}' });
        if (mode === 'lost') return wait();
        return { page: 1, width: 300, height: 200, sha256, state: 'ready', questions: [] };
      },
    }, async () => { throw Error(); }, async () => {}, async () => ({ facts: [], witness: id, allowed: [1] }));
    const start = async () => {
      expect(await vision.retryPageVision(id)).toMatchObject({ sourceId: id, page: 1, visionStatus: 'pending' });
      return workFor({ deriver: paperVisionDeriver });
    };
    const inspect = async () => (await db.query(`SELECT w.state,s.last_error->>'status' AS status,
      (SELECT count(*)::int FROM effects WHERE owner_id=$1 AND state<>'done') AS pending
      FROM work w JOIN slot_state s USING (learner_id,slot_type,slot_key) WHERE w.slot_key=$1`, [id])).rows[0];
    const ref = await start(), before = modelRequests.length;
    let stages = 0;
    const stage = (job: WorkRef, key: string) => runPdfVisionStage(db, job, id, key, {}, async () => {}, async () => {
      if (key === 'question' && !retry) return wait();
      return ++stages;
    });
    const pdf = mode === 'pdf';
    if (pdf) await stage(ref, 'page');
    const execute = (terminal: boolean) => pdf ? stage(ref, 'question') : vision.executePageVision(ref, terminal);
    const owner = execute(false).catch(error => error);
    await Promise.race([entered.promise, owner.then(() => { throw Error('owner exited before barrier'); })]);
    if (mode === 'reverse') { release.resolve(); await owner; }
    await execute(true);
    if (mode !== 'reverse') {
      expect(await inspect()).toMatchObject({ state: 'blocked', status: 'unknown', pending: 1 });
      await expect(vision.retryPageVision(id)).rejects.toMatchObject({ status: 409 });
    }
    release.resolve();
    await owner;
    if (mode === 'lost') {
      expect(await inspect()).toMatchObject({ status: 'unknown', pending: 1 });
      await expect(vision.retryPageVision(id)).rejects.toMatchObject({ status: 409 });
      expect(modelRequests).toHaveLength(before + 1);
      return;
    }
    expect(await inspect()).toMatchObject({ pending: 0, ...(mode !== 'reverse' && { status: 'failed' }) });
    expect(modelRequests).toHaveLength(before);
    retry = true;
    const next = await start();
    await vision.executePageVision(ref, true);
    if (pdf) {
      for (const key of ['page', 'question', 'question']) await stage(next, key);
      expect(stages).toBe(2);
    } else {
      await vision.executePageVision(next, false);
      expect(await inspect()).toMatchObject({ state: 'satisfied', pending: 0 });
      expect(modelRequests).toHaveLength(before + 1);
    }
  });

  it.each([false, true])('MAN-551 逐题细读独立记账，最后一题丢回包 %s', async lost => {
    const { receipt } = await capture('detail-usage-' + lost), ref = await workFor();
    const items = [1, 2].map(index => ({
      index, result: 'incorrect', bbox: [0, (index - 1) * 500, 1000, index * 500],
    }));
    let sends = 0;
    const worker = openVisionIntakeWork(db, intake, {
      resolveVisionConfig,
      fetch: async () => {
        const n = sends++;
        if (n === 2 && lost) throw Error('lost');
        const content = JSON.stringify(n ? { steps: [], audits: [] } : { ...ocr, items });
        return Response.json({
          model: 'served-' + n, choices: [{ message: { content } }],
          usage: { prompt_tokens: 10 + n, completion_tokens: 2 },
        });
      },
    });
    await worker.execute(ref);
    await worker.execute(ref);
    expect(sends).toBe(3);
    expect((await intake.metadata(receipt.id)).intakeStatus).toBe('ready');
    const calls = await visionCalls(receipt.id);
    expect(calls.map(c => [c.model, c.totalTokens]).reverse()).toEqual(
      [['served-0', 12], ['served-1', 13], ['served-2', 14]].slice(0, lost ? 2 : 3),
    );
    expect(calls.map(c => c.stepKey.split(':').at(-1)).reverse()).toEqual(lost ? ['p1', 'q1'] : ['p1', 'q1', 'q2']);
  });

  async function scanNext(result: object, target = intake) {
    await openVisionIntakeWork(db, target, {
      resolveVisionConfig,
      fetch: async () => Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] }),
    }).execute(await workFor());
  }
  async function scanFixture(requestId: string, result: object, title?: string) {
    const { receipt } = await capture(requestId, title);
    await scanNext(result);
    return intake.metadata(receipt.id);
  }

  it('MAN-348 · 板书按标题待审，只有标题零命中才回退正文', async () => {
    const seed = async (requestId: string, title: string) => {
      const { receipt } = await upload({ requestId, purposePreset: 'learning' },
        [{ filename: 'topic.txt', content: title, mediaType: 'text/plain' }]);
      const linked = await intake.linkConcept(receipt.id, { expectedRev: receipt.revision, conceptId: null, title });
      return linked.captureReceipt.matchedConcept!.id!;
    };
    const rods = await seed('board-rods', '双杆模型与安培力耦合');
    const momentum = await seed('board-momentum', '动量守恒与冲量');
    const chapter = (requestId: string, title: string, id: string, text = title) => textbooks.create({
      learner: studioLearner, requestId, clientEditSeq: 0, purpose: 'teaching',
      page: { title, blocks: [{ id, parentId: null, body: { kind: 'text', text } }] },
    });
    const amperePage = await chapter('board-page-ampere', '磁场中的安培力', 'b1', '安培力方向判断');
    const board = (requestId: string, title: string, summary = title) => scanFixture(requestId, {
      artifactKind: 'board_or_notes', spatialAnchors: [{ summary, bbox: [0, 0, 500, 500] }],
    }, title);
    const scan = async (requestId: string, title: string, summary: string) => {
      const receipt = await board(requestId, title, summary);
      expect(receipt.extraction.spatialAnchors?.[0]?.summary).toBe(summary);
      const notes = await db.snapshot({ learner: studioLearner }, async tx =>
        [...await boardNotes(tx, rods), ...await boardNotes(tx, momentum), ...await boardNotes(tx, amperePage.id)]);
      return notes.filter(note => note.materialId === receipt.id).map(({ targetId, proposalId, edgeId }) => ({
        targetId, proposalId, edgeId,
      }));
    };
    const pending = (targetId: string) => [{ targetId, proposalId: expect.any(String), edgeId: undefined }];
    expect(await scan('board-lesson', '电磁感应双杆模型课堂板书', '由动量守恒推导')).toEqual(pending(rods));
    expect(await scan('board-draft', 'IMG_001.jpg', '由动量守恒推导')).toEqual(pending(momentum));
    expect(await scan('board-conflict', '双杆模型与动量守恒', '动量守恒与冲量')).toEqual([]);
    expect(await scan('board-page-hit', '磁场中的安培力', '由动量守恒推导')).toEqual(pending(amperePage.id));

    // MAN-561 · 章节命中时概念仅为附加依据，暂缓不改变任何固定见证。
    const title = '弹性势能的计算';
    const target = await seed('board-elastic', title);
    const page = await chapter('board-page-elastic', title, 'p');
    const review = openRelationReview(db, content);
    const { send } = studioTestCommands(db, [companion], 'board-hold', 'storage');
    const create = async (requestId: string) => {
      const receipt = await board(requestId, title);
      const [note] = await db.snapshot({ learner: studioLearner }, tx => boardNotes(tx, receipt.id));
      expect(note).toMatchObject({ targetId: page.id, anchors: [expect.objectContaining({ summary: title })] });
      return note!;
    };
    const saved = await create('board-confirmed');
    expect(await review.accept(saved.proposalId)).toMatchObject({ status: 'saved' });
    const pendingNote = await create('board-pending');
    expect(await review.proposal(pendingNote.proposalId)).toMatchObject({ status: 'pending' });
    const crops = () => db.snapshot({ learner: studioLearner }, tx => readBoardLinks(tx, page.id, () => true));
    expect(await crops()).toHaveLength(1);
    await send('companion.setMemoryHold', 'hold', { target, held: true });
    for (const id of [page.id, target, saved.materialId, pendingNote.materialId])
      expect(await db.snapshot({ learner: studioLearner }, tx => boardNotes(tx, id))).toEqual([]);
    expect(await crops()).toEqual([]);
    expect(await review.proposal(saved.proposalId)).not.toHaveProperty('sources');
    expect(await review.accept(pendingNote.proposalId)).toMatchObject({ status: 'expired' });
    await send('companion.setMemoryHold', 'resume', { target, held: false });
    expect(await crops()).toMatchObject([{ view: { proposalId: saved.proposalId } }]);
  });

  it('runs explicit PDF vision intake through the same page OCR and draft contracts', async () => {
    const { response, receipt } = await postForm('/api/intake', uploadForm(
      { requestId: 'vision-pdf', deletionWatermark: '0', purposePreset: 'learning', extraction: 'vision_llm' },
      [{ filename: 'paper.pdf', content: '%PDF-1.7 fixture', mediaType: 'application/pdf' }]));
    expect(response.status).toBe(202);
    await openVisionIntakeWork(db, intake, {
      resolveVisionConfig, rasterizePdf: async () => [Buffer.from(png), Buffer.from(png)],
    }).execute(await workFor());
    expect(await intake.metadata(receipt.id)).toMatchObject({ pageCount: 2, extraction: { method: 'vision_llm', status: 'ok', drafts: { questions: [{ pageNumber: 1 }, { pageNumber: 2 }] } } });
  });

  it('accepts four ordered pages with explicit local extraction and replays the receipt', async () => {
    const before = modelRequests.length;
    const uploadLocal = () => capturePages('mp-local', orderedPages, 'local');
    const { response, receipt } = await uploadLocal();
    expect(response.status).toBe(201);
    expect(receipt.pageCount).toBe(4);
    expect(receipt.requestedExtraction).toBeUndefined();
    expect(receipt.extraction).toMatchObject({ method: 'vision', pages: 4 });
    expect(receipt.extraction.status).not.toBe('pending');
    expect((await uploadLocal()).receipt.id).toBe(receipt.id);
    for (const [index, original] of orderedPages.entries()) {
      const page = await fetch(`${origin}/api/materials/${receipt.id}/pages/${index + 1}/original`);
      expect(page.status).toBe(200);
      expect(Buffer.from(await page.arrayBuffer())).toEqual(Buffer.from(original));
    }
    expect(modelRequests).toHaveLength(before);
  });

  it.each([true, false])('drops stale model work before retry or commit (empty response: %s)', async empty => {
    const { receipt } = await capture(`vision-fence-${empty}`);
    const ref = await workFor();
    const unrelated = await upload({ requestId: `vision-unrelated-${empty}`, purposePreset: 'save_only' },
      [{ filename: 'note.txt', content: 'unrelated', mediaType: 'text/plain' }]);
    expect(unrelated.response.status).toBe(201);
    const before = modelRequests.length;
    let changedStatus: number | undefined;
    beforeModelReply = async () => {
      beforeModelReply = undefined;
      const target = empty ? receipt : unrelated.receipt;
      const path = empty ? 'correction' : 'erasure';
      changedStatus = (await postMaterial(target.id, path, {
        expectedRev: target.revision, requestId: `change-${target.id}`,
        text: '手工更正', confirmation: 'permanently-delete-original',
      })).status;
      return empty;
    };
    try {
      await openVisionIntakeWork(db, intake, { resolveVisionConfig }).execute(ref);
    } finally { beforeModelReply = undefined; }
    expect(changedStatus).toBe(200);
    expect(modelRequests.length - before).toBe(1);
    const { rows } = await db.query("SELECT data #>> '{extraction,status}' AS status FROM fact_revs WHERE fact_id=$1 ORDER BY rev DESC LIMIT 1",
      [intakeIdFor(factId(receipt.id))]);
    expect(rows[0]).toEqual({ status: empty ? 'corrected' : 'pending' });
    if (!empty) {
      const orphan = await intake.metadata(receipt.id);
      expect(orphan).toMatchObject({ canRetryVision: true, extraction: { status: 'failed', requiresVisionConsent: true } });
      await intake.retryVision({
        materialId: receipt.id, requestId: 'recover-orphan', expectedRev: orphan.revision,
        expectedMaterialRev: orphan.materialRev, visionConsent: (await intakeOptions()).visionConsent,
      });
      await openVisionIntakeWork(db, intake).execute(await workFor(), true);
    }
    expect((await openTransparency(db).aiActivity()).usage.recentCalls.some(call => call.ownerId === receipt.id)).toBe(false);
  });

  it('MAN-521 · 换模型只结束当前代次，重放不外发，重试需重新确认', async () => {
    setModel('group/powerful');
    const { receipt } = await capturePages('vision-switch', [png, png, png, png]);
    const work = openVisionIntakeWork(db, intake);
    const ref = await workFor();
    const before = modelRequests.length;
    beforeModelReply = async () => {
      beforeModelReply = undefined;
      setModel('group/another-vision-model');
      return false;
    };
    await work.execute(ref);
    const stopped = await intake.metadata(receipt.id);
    expect(stopped).toMatchObject({ canRetryVision: true, extraction: { status: 'failed', requiresVisionConsent: true } });
    const retry = async (m: IntakeMetadata, pages?: number[]) => {
      const request = { materialId: m.id, requestId: 'retry-switch-' + m.revision, expectedRev: m.revision, expectedMaterialRev: m.materialRev, pages };
      await expect(intake.retryVision(request)).rejects.toMatchObject({ status: 409 });
      await intake.retryVision({ ...request, visionConsent: (await intakeOptions()).visionConsent });
    };
    await retry(stopped, [1]);
    await work.execute(ref, true);
    expect([1, 2]).toContain(modelRequests.length - before);
    expect((await intake.metadata(receipt.id)).extraction.status).toBe('pending');
    await work.execute(await workFor());
    const partial = await intake.metadata(receipt.id);
    expect(partial.retryableVisionPages).toEqual([2, 3, 4]);
    setModel('group/powerful');
    await retry(partial);
    const prior = await visionCalls(receipt.id);
    const next = await workFor();
    const failPublish = openVisionIntakeWork(db, {
      originalPage: intake.originalPage,
      async completeVision() { throw new Error('stop before publish'); },
    });
    await expect(failPublish.execute(next)).rejects.toThrow('stop before publish');
    await work.execute(next, true);
    expect(await visionCalls(receipt.id)).toHaveLength(prior.length + 3);
    const interrupted = await intake.metadata(receipt.id);
    expect(interrupted.retryableVisionPages).toEqual([2, 3, 4]);
    await retry(interrupted);
    await work.execute(await workFor());
    expect((await intake.metadata(receipt.id)).extraction.status).toBe('ok');
  });

  it('merges multi-page photo capture with per-page retry and erasure', async () => {
    const { response, receipt } = await capturePages('mp-capture', [png, png]);
    expect(response.status).toBe(202);
    expect(receipt).toMatchObject({ requestedExtraction: 'vision_llm', intakeStatus: 'queued', pageCount: 2 });
    expect(receipt.originals).toHaveLength(2);
    setModel('group/powerful');
    await openVisionIntakeWork(db, intake).execute(await workFor());
    const merged = await intake.metadata(receipt.id);
    expect(merged).toMatchObject({ intakeStatus: 'ready', pageCount: 2 });
    expect(merged.extraction.pageExtractions).toHaveLength(2);
    expect((await fetch(`${origin}/api/materials/${receipt.id}/pages/2/original`)).status).toBe(200);
    const appended = await postForm(`/api/materials/${receipt.id}/pages`, uploadForm({ requestId: 'mp-append', expectedRev: String(merged.revision) },
      [{ field: 'files', filename: 'p3.png', content: new Uint8Array(png), mediaType: 'image/png' }]));
    expect(appended.response.status).toBe(202);
    expect(appended.receipt.pageCount).toBe(3);
    expect(appended.receipt.originals).toHaveLength(3);
    await openVisionIntakeWork(db, intake, { resolveVisionConfig: () => null, fallbackExtractLocal: localOk }).execute(await workFor());
    const afterAppend = await intake.metadata(receipt.id);
    expect(afterAppend.extraction.pageExtractions).toHaveLength(3);
    expect(afterAppend.retryableVisionPages).toEqual([3]);
    const question = afterAppend.drafts!.questions[0]!;
    const post = (path: string, body: object) => postMaterial(receipt.id, path, body);
    const sent = modelRequests.length;
    for (const pages of [[1], [1, 3], [3, 4]]) {
      const requestId = 'mp-deny-' + pages.join('-');
      expect((await post('retry-vision', { requestId, expectedRev: afterAppend.revision, pages })).status).toBe(409);
    }
    expect(await intake.metadata(receipt.id)).toEqual(afterAppend);
    expect(modelRequests).toHaveLength(sent);
    const correction = { requestId: 'mp-correct-q', expectedRev: afterAppend.revision, draftId: question.draftId, text: '3' };
    const changed = await post('correction', correction);
    expect(changed.status).toBe(200);
    const corrected = await changed.json() as IntakeMetadata;
    expect(corrected.extraction.text).toBe(afterAppend.extraction.text);
    expect(corrected.fullText).toBe(afterAppend.fullText);
    expect(corrected.text).toContain('本人更正的原答');
    expect(corrected.drafts!.questions[0]!.redInk).toEqual(question.redInk);
    expect((await post('correction', correction)).status).toBe(200);
    expect((await post('correction', { ...correction, requestId: 'mp-stale' })).status).toBe(409);
    expect((await post('retry-vision', { requestId: 'mp-overwrite', expectedRev: corrected.revision, pages: [1] })).status).toBe(409);
    const retry = { requestId: 'mp-retry', expectedRev: corrected.revision, pages: [3] };
    expect((await post('retry-vision', retry)).status).toBe(202);
    expect((await post('retry-vision', retry)).status).toBe(202);
    // 模拟旧档案在重新入队时保留了本页的模糊过程。已识别页的过程必须原样留存。
    const intakeId = intakeIdFor(factId(receipt.id));
    const sha256 = createHash('sha256').update(png).digest('hex');
    const archived = [1, 3].map(page => ({ page, width: 300, height: 200, sha256, state: 'blurred', questions: [] }));
    const seeded = await db.query(
      `UPDATE fact_revs SET data=jsonb_set(data,'{extraction,paperProcess}',$2::jsonb)
       WHERE fact_id=$1 AND rev=(SELECT max(rev) FROM fact_revs WHERE fact_id=$1)
       AND data #>> '{extraction,status}'='pending' RETURNING rev`, [intakeId, JSON.stringify(archived)],
    );
    expect(seeded.rows).toHaveLength(1);
    await openVisionIntakeWork(db, intake).execute(await workFor());
    const retried = await intake.metadata(receipt.id);
    const stored = await db.query(
      `SELECT data #> '{extraction,paperProcess}' AS pages FROM fact_revs WHERE fact_id=$1 ORDER BY rev DESC LIMIT 1`,
      [intakeId],
    );
    expect(stored.rows).toMatchObject([{ pages: [archived[0], { page: 3, state: 'ready', sha256 }] }]);
    const pages = retried.extraction.pageExtractions;
    expect(pages?.slice(0, 2)).toEqual(merged.extraction.pageExtractions);
    expect(pages?.map(p => [p.page, p.status])).toEqual([[1, 'ready'], [2, 'ready'], [3, 'ready']]);
    expect(modelRequests).toHaveLength(sent + 1);
    expect(retried.drafts?.questions.find(item => item.draftId === question.draftId)?.studentAnswer)
      .toEqual({ status: 'present', text: '3', learnerCorrected: true });
    expect((await post('erasure', { requestId: 'mp-erase', expectedRev: retried.revision, confirmation: 'permanently-delete-original' })).status).toBe(200);
    expect((await fetch(`${origin}/api/materials/${receipt.id}`)).status).toBe(404);
    const erased = await fetch(`${origin}/api/materials/${receipt.id}/pages/2/original`);
    expect(erased.status).toBe(404);
    expect(erased.headers.has('content-disposition')).toBe(false);
    expect(await erased.json()).toEqual({ error: expect.any(String) });
    expect(await visionCalls(receipt.id)).toEqual([]);
  });

  it.each([
    { sealed: false, uploaded: false, cold: true }, { sealed: false, uploaded: true, cold: true },
    { sealed: true, uploaded: false, cold: false }, { sealed: true, uploaded: true, cold: false },
    { sealed: true, uploaded: false, cold: true }, { sealed: true, uploaded: true, cold: true },
  ])('MAN-415 · 封存 $sealed，已有回执 $uploaded，缺凭据启动 $cold', async ({ sealed, uploaded, cold }) => {
    const bytes = Buffer.from('%PDF-1.7 fixture'), requests = modelRequests.length;
    const { receipt: { id } } = await upload({
      requestId: `mineru-${sealed}-${uploaded}-${cold}`, purposePreset: 'learning', extraction: 'mineru',
    }, [{ filename: 'scan.pdf', content: bytes, mediaType: 'application/pdf' }]);
    const calls: string[] = [];
    const worker = (interrupt = false) => openCloudIntakeWork(db, intake, {
      async submit({ beforeUpload }) {
        calls.push('apply');
        await beforeUpload?.();
        calls.push('upload');
        return 'batch';
      },
      async read() {
        if (interrupt) throw Error('restart');
        calls.push('poll');
        return { state: 'done', text: 'fixture', pages: 1 };
      },
    });
    const prior = uploaded ? await workFor(cloudIntakeRoute) : null;
    if (prior) {
      await expect(worker(true).execute(prior)).rejects.toThrow('restart');
      expect(calls.splice(0)).toEqual(['apply', 'upload']);
    }
    // 还原旧版本允许的两份 teaching 事实，已有回执的样本还持有当前视觉模型确认。
    if (sealed) {
      setModel('group/powerful');
      await db.query("UPDATE fact_revs SET data=data || $2::jsonb WHERE fact_id=ANY($1)",
        [[id, intakeIdFor(factId(id))], JSON.stringify({ title: '【考后封存】扫描件' })]);
      if (uploaded) await db.query("UPDATE fact_revs SET data=data || $2::jsonb WHERE fact_id=$1",
        [intakeIdFor(factId(id)), JSON.stringify({ visionConsent: (await intakeOptions()).visionConsent })]);
    }
    expect(await intake.metadata(id)).toMatchObject({ teaching: true, extraction: { status: 'pending' } });
    const pending = async () => (await db.query<{ state: string; generation: string; intent: string }>(
      'SELECT o.state,w.generation::text,o.intent_id AS intent FROM work w JOIN work_outbox o ON w.execution_ref=o.intent_id WHERE w.slot_key=$1',
      [intakeIdFor(factId(id))])).rows[0]!;
    let ref = prior;
    if (cold) {
      const before = await pending();
      delete process.env.MANGEKYO_MINERU_TOKEN;
      try {
        expect(await worker().prepareMineruLane()).toBe(false);
        expect(await worker().prepareMineruLane()).toBe(false);
        if (sealed) {
          const local = await pending();
          expect(local).toMatchObject({ state: 'pending', generation: '2' });
          if (prior) await worker().execute(prior);
          ref = await acknowledgeStartedWork(db, local.intent);
          await worker().execute(ref!);
        } else expect(await pending()).toEqual(before);
      } finally { process.env.MANGEKYO_MINERU_TOKEN = 'fixture'; }
    }
    expect(await worker().prepareMineruLane()).toBe(true);
    ref ??= await workFor(cloudIntakeRoute);
    await worker().execute(ref);
    await worker().execute(ref);
    expect(calls).toEqual(sealed ? [] : uploaded ? ['poll'] : ['apply', 'upload', 'poll']);
    expect(modelRequests).toHaveLength(requests);
    expect((await db.query('SELECT state FROM work WHERE id=$1', [ref.workId])).rows).toEqual([{ state: 'satisfied' }]);
    expect(await intake.metadata(id)).toMatchObject({ revision: 2, materialRev: 2, canRetryVision: sealed,
      extraction: sealed ? { status: 'failed', method: 'pdfkit' } : { status: 'ok', method: 'mineru' } });
    expect((await intake.original(id)).bytes).toEqual(bytes);
  });

  it('封存扫描件必须确认当前接收方，重复提交只排一次，换路由后不向新模型发送', async () => {
    setModel('group/powerful');
    const { receipt } = await upload({ requestId: 'sealed-vision', title: '【考后封存】扫描卷' }, [photo('scan.png')]);
    const id = intakeIdFor(factId(receipt.id));
    const submit = (visionConsent?: string, target = intake) => target.enableLearning(receipt.id, {
      expectedRev: receipt.revision, expectedMaterialRev: receipt.materialRev, unsealConfirmed: true,
      teachingConfirmed: true, backgroundResearch: false, visionConsent,
    });
    const history = async () => (await db.query(
      "SELECT purpose,data->>'purposePreset' AS preset FROM fact_revs WHERE fact_id=$1 ORDER BY rev", [id],
    )).rows;
    const initial = { purpose: ['storage'], preset: 'save_only' };
    const granted = { purpose: ['storage', 'teaching'], preset: 'learning' };
    const consent = (await intakeOptions()).visionConsent;
    await expect(submit()).rejects.toMatchObject({ status: 409 });
    setModel('group/another-vision-model');
    await expect(submit(consent)).rejects.toMatchObject({ status: 409 });
    expect(await history()).toEqual([initial]);
    setModel('group/powerful');
    const broken = openIntake(db, captureModule, content, {
      async onFactsChanged(_tx, _tick, changes) {
        if (changes.some(change => change.kind === 'correct')) throw Error('rollback');
      },
    });
    await expect(submit(consent, broken)).rejects.toThrow('rollback');
    expect(await history()).toEqual([initial]);
    expect(await intake.metadata(receipt.id)).toMatchObject({ materialRev: 1, teaching: false });
    const work = async () => (await db.query('SELECT generation FROM work WHERE slot_key=$1', [id])).rows;
    expect(await work()).toEqual([]);
    await Promise.all([submit(consent), submit(consent)]);
    expect(await history()).toEqual([initial, { ...granted, preset: 'save_only' }, granted]);
    expect(await work()).toEqual([{ generation: '1' }]);
    const requests = modelRequests.length;
    setModel('group/another-vision-model');
    await openVisionIntakeWork(db, intake, { fallbackExtractLocal: localOk }).execute(await workFor());
    expect(modelRequests).toHaveLength(requests);
    const fallback = await intake.metadata(receipt.id);
    expect(fallback).toMatchObject({ intakeStatus: 'fallback', backgroundResearch: 'private' });
    const retry = (visionConsent?: string, expectedMaterialRev: number = fallback.materialRev) =>
      postMaterial(receipt.id, 'retry-vision', {
        requestId: 'retry-sealed', expectedRev: fallback.revision, expectedMaterialRev, pages: [1], visionConsent,
      });
    const current = (await intakeOptions()).visionConsent;
    expect((await retry()).status).toBe(409);
    expect((await retry(consent)).status).toBe(409);
    expect((await retry(current, 1)).status).toBe(409);
    expect(await work()).toEqual([{ generation: '1' }]);
    expect((await retry(current)).status).toBe(202);
    await openVisionIntakeWork(db, intake).execute(await workFor());
    expect(modelRequests[requests]).toMatchObject({ model: 'group/another-vision-model' });
    const ready = await intake.metadata(receipt.id);
    expect(ready).toMatchObject({ intakeStatus: 'ready', backgroundResearch: 'private' });
    const sent = modelRequests.length;
    const appended = await postForm(`/api/materials/${receipt.id}/pages`, uploadForm({
      requestId: 'sealed-append', expectedRev: String(ready.revision), expectedMaterialRev: String(ready.materialRev),
    }, [{ ...photo('new.png'), field: 'files' }]));
    expect(appended.response.status).toBe(202);
    await openVisionIntakeWork(db, intake, { fallbackExtractLocal: localOk }).execute(await workFor());
    expect(modelRequests).toHaveLength(sent);
    const partial = await intake.metadata(receipt.id);
    expect(partial.retryableVisionPages).toEqual([2]);
    for (const pages of [[1], [1, 2]]) {
      await expect(intake.retryVision({
        requestId: 'sealed-deny-' + pages.length, materialId: receipt.id, expectedRev: partial.revision,
        expectedMaterialRev: partial.materialRev, visionConsent: current, pages,
      })).rejects.toMatchObject({ status: 409 });
    }
    expect(await intake.metadata(receipt.id)).toEqual(partial);
  });

  it('封存链接在交入和重放前限制为仅保存，普通链接学习授权不代替网页读取确认', async () => {
    const title = '　【考后封存】复盘　', url = 'https://example.org/review', mediaType = 'text/uri-list';
    const deletionWatermark = await watermark();
    const raw = (requestId: string, purposePreset: string) => fetch(origin + '/api/intake', {
      method: 'POST', body: url, headers: {
        'content-type': mediaType, 'x-request-id': requestId, 'x-deletion-watermark': deletionWatermark,
        'x-title': Buffer.from(title).toString('latin1'), 'x-intake-purpose-preset': purposePreset,
      },
    });
    const form = (requestId: string, purposePreset?: string, name = title) =>
      postForm('/api/intake', uploadForm({ requestId, purposePreset, title: name, deletionWatermark },
        [{ filename: 'link.uri', mediaType, content: url }]));
    const state = async () => (await db.query<{ revisions: number; jobs: string; effects: string }>(`
      SELECT (SELECT count(*)::int FROM fact_revs) AS revisions, (SELECT count(*) FROM work) AS jobs,
        (SELECT count(*) FROM effects) AS effects`)).rows[0]!;
    const checkSource = async (id: string, purpose: string[]) => {
      const { rows } = await db.query(`SELECT f.purpose, r.purpose AS initial, r.data->'urlReadConfirmed' AS confirmed
        FROM facts f JOIN fact_revs r ON f.id=r.fact_id AND f.learner_id=r.learner_id
        WHERE f.id=$1 AND f.type='capture.source'`, [id]);
      expect(rows).toEqual([{ purpose, initial: purpose, confirmed: null }]);
    };
    const before = await state();
    expect((await raw('link-learning', 'learning')).status).toBe(400);
    expect((await form('link-turn', 'turn_only')).response.status).toBe(400);
    expect((await raw('link-ephemeral', 'ephemeral_24h')).status).toBe(400);
    expect(await state()).toEqual(before);
    const { response, receipt } = await form('link-saved');
    expect(response.status).toBe(201);
    expect(receipt).toMatchObject({ title: title.trim(), text: url, teaching: false, purposePreset: 'save_only',
      captureReceipt: { canUpgradeToLearning: false } });
    const replay = await raw('link-saved', 'save_only');
    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual(receipt);
    expect((await raw('link-saved', 'learning')).status).toBe(400);
    expect(await (await fetch(origin + '/api/materials/' + receipt.id)).json()).toEqual(receipt);
    await checkSource(receipt.id, ['storage']);
    const ordinary = await form('link-ordinary', 'learning', '复盘');
    expect(ordinary.receipt).toMatchObject({ teaching: true, purposePreset: 'learning' });
    expect((await form('link-ordinary', 'save_only', '复盘')).response.status).toBe(409);
    await checkSource(ordinary.receipt.id, ['storage', 'teaching']);
    expect(await state()).toEqual({ ...before, revisions: before.revisions + 2 });
  });

  const readStored = (key: string) => studioHost(db).snapshot(tx =>
    storageRead(tx).fact<JsonObject>(factId(key), { mode: 'following' }));
  async function confirmBank(
    sheet: Pick<IntakeMetadata, 'id' | 'materialRev'> & { revision?: number },
    requestId: string, items: object[], options: { purpose?: 'teaching'; linkConcepts?: true } = {},
  ) {
    const saved = await intake.confirmDrafts(sheet.id, {
      mode: 'bank', confirmedByLearner: true, requestId, items, ...options,
      expectedMaterialRev: sheet.materialRev, expectedIntakeRev: sheet.revision,
    });
    if (saved.kind !== 'bank') throw Error();
    return saved;
  }

  it('MAN-672 · 组卷与入库按源草稿逐题核对，复核不代替判分依据', async () => {
    const base = { ...ocr.questions[0], studentAnswer: { status: 'absent', text: null } };
    const sheet = await scanFixture('maturity', {
      ...ocr,
      questions: [
        { ...base, needsClarification: true },
        { ...base, unclearSegments: ['x'] },
        { ...base, kind: 'diagram' },
        { ...base, questionType: 'other', stem: 'ABCD', diagramDescription: 'ABCD' },
        { ...base, questionType: 'caption', task: base.stem },
        { ...base, kind: 'question' },
        { ...base, questionType: 'single_choice' },
        { ...base, kind: 'question', questionType: 'other', task: 'AB = ?', stem: 'ABCD, AB = ?' },
      ],
    });
    const items = sheet.drafts!.questions.map(({ draftId, stem }) => ({ draftId, title: draftId, stem }));
    const confirm = (requestId: string, selected: object[], revision = sheet.revision) =>
      confirmBank({ ...sheet, revision }, 'maturity-' + requestId, selected);
    const checked = items.map(item => ({ ...item, clarificationConfirmed: true }));
    const issue = (requestId: string, items: unknown[], expectedIntakeRev?: number) =>
      intake.confirmDrafts(sheet.id, { mode: 'workbook', requestId, items, expectedIntakeRev }, workbook);
    const complete = items.at(-1)!;
    for (const item of items.slice(0, 2)) {
      await expect(confirm(item.draftId, [complete, item])).rejects.toMatchObject({ status: 409 });
      await expect(issue(item.draftId, [complete.draftId, item.draftId], sheet.revision))
        .rejects.toMatchObject({ status: 409 });
    }
    const incomplete = checked.slice(2, -1);
    for (const item of incomplete) {
      await expect(confirm(item.draftId, [item])).rejects.toMatchObject({ status: 409 });
      const selected = { draftId: item.draftId, clarificationConfirmed: true };
      await expect(issue(item.draftId, [selected], sheet.revision)).rejects.toMatchObject({ status: 409 });
    }
    const verified = items.slice(0, 2).map(({ draftId }) => ({ draftId, clarificationConfirmed: true }));
    await expect(issue('missing-rev', verified)).rejects.toMatchObject({ status: 409 });
    await expect(issue('old-rev', verified, sheet.revision - 1)).rejects.toMatchObject({ status: 409 });
    await expect(issue('partial', [verified[0], items[1]!.draftId], sheet.revision))
      .rejects.toMatchObject({ status: 409 });
    await expect(issue('reviewed', verified, sheet.revision)).resolves.toMatchObject({ questionCount: 2 });
    await expect(confirm('forged', [{ ...items[0], draftId: 'missing' }])).rejects.toMatchObject({ status: 409 });
    await expect(confirm('rewritten', [{ ...checked[0], stem: 'other' }])).rejects.toMatchObject({ status: 409 });
    const cards = (await intake.questionCards(sheet.id)).questionCards!;
    expect(cards.filter(c => c.bankIneligible).map(c => c.draftId)).toEqual(incomplete.map(i => i.draftId));
    await expect(confirm('stale', [checked[0]!], sheet.revision - 1)).rejects.toMatchObject({ status: 409 });
    const result = await confirm('checked', [checked[0]!, checked[1]!, complete]);
    expect(result.savedCount).toBe(3);
    const { rows } = await db.query<{ data: { manualClarificationVerified?: true } }>(
      `SELECT r.data FROM fact_revs r WHERE r.learner_id=$1 AND r.fact_id=ANY($2) AND r.rev=1`,
      [studioLearner, result.questionIds.slice(0, 2)],
    );
    expect(rows.map(row => row.data.manualClarificationVerified)).toEqual([true, true]);
    const id = stableId('gradable');
    const { send } = studioTestCommands(db, [content], 'maturity', 'storage');
    const asset = { ...simpleQuestionAsset('Q'), ...questionAssessmentContract('A') };
    await expect(send('content.saveQuestion', stableId('forged'), {
      id, purpose: 'teaching', asset: { ...asset, intakeConfirmed: true, manualClarificationVerified: true },
    })).rejects.toThrow();
    await send('content.saveQuestion', id, { id, purpose: 'teaching', asset });
    const bank = (await iqdb.questions()).questions;
    for (const saved of result.questionIds) {
      expect(bank.find(q => q.id === saved)).toMatchObject({ maturity: 'verified_asset', status: 'draft' });
    }
    expect(bank.find(q => q.id === id)).toMatchObject({ maturity: 'practice_ready', practiceReady: true });
    const corrected = await intake.correct({
      materialId: sheet.id, requestId: 'maturity-answer', expectedRev: sheet.revision,
      draftId: items[1]!.draftId, text: '3',
    });
    expect(corrected.drafts!.questions[1]).toMatchObject({ needsClarification: true, unclearSegments: ['x'] });
    await expect(confirm('corrected', [items[1]!], corrected.revision)).rejects.toMatchObject({ status: 409 });
  });

  it('无图题须有原件教学授权，题库按原件版本和授权见证复查', async () => {
    const type = 'activity.setWorkspaceTeaching';
    const { send } = studioTestCommands(db, [activity, captureModule, content], 'review-source', 'storage', {
      crossModuleWrites: { [type]: { set_purpose: ['activity.textMaterial', 'activity.intakeDocument'] } },
    });
    const parts = [{ partId: 'p', label: '(1)', prompt: '写出计算过程' }];
    const sheet = await scanFixture('review-source', {
      ...ocr, questions: [...ocr.questions, { ...ocr.questions[0], parts }],
    });
    const id = sheet.id, intakeId = intakeIdFor(factId(id));
    const { draftId, stem } = sheet.drafts!.questions[0]!;
    const part = { draftId: sheet.drafts!.questions[1]!.draftId, title: '组合题', stem, parts };
    const confirm = async (requestId: string, revision?: number) => {
      const current = await intake.metadata(id);
      return confirmBank({ ...current, revision: revision ?? current.revision }, requestId,
        [{ draftId, title: '无图题', stem }, part], { purpose: 'teaching' });
    };
    await intake.setResearch(id, { enabled: false, expectedRev: sheet.revision });
    await send(type, 'off', { id, intakeId, expectedRev: sheet.materialRev, enabled: false });
    await send(type, 'material', { id, expectedRev: sheet.materialRev + 1, enabled: true });
    await expect(confirm('no-source')).rejects.toMatchObject({ status: 409 });
    await send(type, 'both', { id, intakeId, expectedRev: sheet.materialRev + 2, enabled: true });
    const saved = await confirm('with-source');
    const question = saved.questionIds[0]!;
    const source = await readStored(intakeId);
    expect((await readStored(question)).value).toMatchObject({
      intakeConfirmed: true, basis: [toWitness(await readStored(id)), toWitness(source)],
    });
    const row = async () => (await iqdb.questions()).questions.find(q => q.id === question);
    expect(await row()).toMatchObject({ teachingAuthorized: true });
    await intake.correct({ materialId: id, expectedRev: source.ref.rev, text: '新版', requestId: 'source-edit' });
    expect(await row()).toMatchObject({ teachingAuthorized: false });
    await expect(confirm('stale-source', source.ref.rev)).rejects.toMatchObject({ status: 409 });
    expect(await row()).toMatchObject({ rev: 1, teachingAuthorized: false });
    await expect(confirm('review-source')).resolves.toMatchObject({ savedCount: 2, skippedCount: 0 });
    expect((await readStored(question)).value).toMatchObject({
      intakeConfirmed: true, basis: [toWitness(await readStored(id)), toWitness(await readStored(intakeId))],
    });
    const bank = (await iqdb.questions()).questions;
    expect(bank.find(q => q.id === question)).toMatchObject({ rev: 2, teachingAuthorized: true });
    expect(bank.find(q => q.title === part.title)).toMatchObject({
      rev: 2, teachingAuthorized: true, structure: { parts: [{ id: saved.questionIds[1], rev: 2 }] },
    });
    await expect(confirm('same-source')).resolves.toMatchObject({ savedCount: 0, skippedCount: 2 });
    expect((await readStored(question)).ref.rev).toBe(2);
  });

  it('仅修改题名、依据或单侧判分合同也要清除两项原件复核凭证', async () => {
    const { send } = studioTestCommands(db, [content], 'patch-review', 'storage');
    const questions = Array.from({ length: 4 }, () => ({ ...ocr.questions[0], needsClarification: true }));
    const sheet = await scanFixture('patch-review', { ...ocr, questions });
    const items = sheet.drafts!.questions.map(({ draftId, stem }) => ({
      title: draftId, draftId, stem, clarificationConfirmed: true,
    }));
    const confirm = (requestId: string, selected = items) => confirmBank(sheet, requestId, selected);
    const saved = await confirm('patch-confirm');
    const { response_schema, assessment_contract } = questionAssessmentContract('A');
    const basis = [{ id: saved.questionIds[0], type: 'content.asset', rev: 1, epoch: '0' }];
    const edits = [
      { patch: { title: '改题' } }, { patch: {}, basis }, { patch: { response_schema } },
      { patch: { assessment_contract } },
    ];
    for (const [i, edit] of edits.entries()) {
      const id = saved.questionIds[i]!;
      const read = async () => (await readStored(id)).value;
      expect(await read()).toMatchObject({ intakeConfirmed: true, manualClarificationVerified: true });
      await send('content.correctQuestion', id, { id, expectedRev: 1, ...edit });
      const revised = await read();
      expect(revised).not.toHaveProperty('intakeConfirmed');
      expect(revised).not.toHaveProperty('manualClarificationVerified');
      if (i === 0) {
        await expect(confirm('title-conflict', [items[i]!])).rejects.toMatchObject({ status: 409 });
        expect(await read()).toEqual(revised);
        continue;
      }
      await expect(confirm('recheck-' + i, [items[i]!])).resolves.toMatchObject({ savedCount: 1, skippedCount: 0 });
      expect(await read()).toEqual({ ...revised, intakeConfirmed: true, manualClarificationVerified: true });
    }
  });

  it('MAN-672 S2 普通拍卷保留选项、题图原件锚点和本人手改，入库不公开作答', async () => {
    const choices = [{ label: 'A', text: '左' }, { label: 'B', text: '右' }];
    const corrections = [{ before: 'A', after: 'B' }];
    const row = {
      ...ocr.questions[0], kind: 'question', questionType: 'single_choice', choices,
      stem: '选哪边', task: '选哪边', diagram: { caption: '旋转示意', bbox: [50, 20, 850, 600] },
      studentAnswer: { status: 'present', text: 'private-original' },
      corrections: [{ ...corrections[0], learnerCorrected: true }],
    };
    const sheet = await scanFixture('structured-photo', {
      ...ocr, questions: [row, { ...row, diagram: { caption: '残缺' } }],
    });
    const [card, broken] = (await intake.questionCards(sheet.id)).questionCards!;
    expect(card).toMatchObject({
      options: choices, corrections, diagramDescription: row.diagram.caption,
      diagramCropRef: { page: 1, bbox: row.diagram.bbox },
    });
    expect(broken?.bankIneligible).toBe(true);
    const { draftId, stem } = card!;
    const confirm = async (requestId: string, revision: number, draft = draftId) =>
      confirmBank({ ...await intake.metadata(sheet.id), revision }, requestId,
        [{ draftId: draft, stem, title: 'q', options: choices }]);
    await expect(confirm('bad-figure', sheet.revision, broken!.draftId)).rejects.toMatchObject({ status: 409 });
    const saved = await confirm('first-figure', sheet.revision);
    const read = () => readStored(saved.questionIds[0]!);
    const first = await read();
    expect(first.value).toMatchObject({
      intakeStructure: { draftId, choices, corrections: ['extraction', 'drafts', 'questions', '0', 'corrections'] },
      blocks: expect.arrayContaining([expect.objectContaining({ body: expect.objectContaining({
        kind: 'image', alt: row.diagram.caption, source: expect.objectContaining({
          anchor: { kind: 'path', path: ['extraction', 'drafts', 'questions', '0', 'diagramCropRef'] },
        }),
      }) })]),
    });
    const corrected = await intake.correct({
      materialId: sheet.id, requestId: 'edit-figure', expectedRev: sheet.revision, draftId, text: 'private-edit',
    });
    expect(corrected.drafts!.questions[0]?.corrections).toEqual([
      ...corrections, { before: 'private-original', after: 'private-edit', learnerCorrected: true },
    ]);
    await expect(confirm('old-figure', sheet.revision)).rejects.toMatchObject({ status: 409 });
    await confirm('fresh-figure', corrected.revision);
    const latest = await read();
    expect(latest.ref.rev).toBeGreaterThan(first.ref.rev);
    expect(JSON.stringify(latest.value)).not.toContain('private-');
    expect(latest.value).toMatchObject({ basis: expect.arrayContaining([
      expect.objectContaining({ id: intakeIdFor(factId(sheet.id)), rev: corrected.revision }),
    ]) });
  });

  it('拍卷选择与判分分离，只有同源且仍可核验的题卡携带概念', async () => {
    const options = [{ label: 'A', text: '甲' }, { label: 'B', text: '乙' }];
    const multiple = { multiple: true, options: [...options, { label: 'C', text: 'A, B' }] };
    expect(choiceAnswer(multiple, 'A, B')).toBe('A, B');
    expect(choiceAnswer(multiple, 'A, B', 'reference')).toBeUndefined();
    const row = { ...ocr.questions[0], questionType: 'single_choice', options, conceptTags: ['甲'],
      studentAnswer: { status: 'present', text: 'A' }, redInk: { verdict: 'wrong', correction: 'A', marks: [], score: null } };
    const sheet = await scanFixture('intake-choice', { ...ocr, questions: [row] });
    const { draftId, stem } = sheet.drafts!.questions[0]!;
    const issue = async (requestId: string) => {
      const r = await intake.confirmDrafts(sheet.id, { mode: 'workbook', requestId, items: [draftId] }, workbook);
      if (r.kind !== 'workbook') throw Error();
      return (await workbook.get(r.paperId)).questions[0]!;
    };
    const direct = await issue('direct-choice');
    expect(direct).toMatchObject({ kind: 'rubric', choice: { multiple: false, options } });
    expect(direct.conceptIds).toBeUndefined();
    const saved = await confirmBank(sheet, 'add-choice', [
      { title: '选择', draftId, stem, options, confirmedAnswer: 'B', conceptTags: ['微卷已核'] },
    ], { linkConcepts: true, purpose: 'teaching' });
    expect(await issue('saved-choice')).toMatchObject({ kind: 'exact', conceptIds: saved.conceptIds,
      sourceQuestionRef: { id: saved.questionIds[0], rev: 1 } });
    await studioTestCommands(db, [content, companion], 'choice', 'storage').send('companion.setMemoryHold', 'hold',
      { target: saved.conceptIds[0], held: true });
    expect((await issue('held-choice')).conceptIds).toBeUndefined();
    await mutateFactAccess(db, intakeIdFor(factId(sheet.id)), { purpose: ['storage'], bumpEpoch: true });
    const bank = (await iqdb.questions()).questions;
    expect(bank.find(q => q.id === saved.questionIds[0])).toMatchObject({ teachingAuthorized: false });
  });

  async function captureOriginal(
    requestId: string, filename: string, value: string | Buffer, purposePreset: 'learning' | 'save_only',
    title?: string, target = intake,
  ) {
    const bytes = typeof value === 'string' ? Buffer.from(value) : value;
    const saved = await target.capture({
      requestId, filename, bytes, title, purposePreset, deletionWatermark: await watermark(),
    });
    if (!('id' in saved)) throw Error();
    return saved;
  }
  const linkQuestion = (id: string, requestId: string, item: object) =>
    confirmBank({ id, materialRev: 1 }, requestId, [item], { linkConcepts: true });

  it('确认入库的考查边只跨纯授权修订，暂缓或改题后不复用', async () => {
    const workspace = openWorkspaceAccess(db, activity, content, captureModule, plan);
    const { send } = studioTestCommands(db, [content, companion], 'question-grants', 'storage');
    const sheet = await captureOriginal('question-grants', 'sheet.txt', '题干', 'learning');
    const saved = await linkQuestion(sheet.id, 'confirm-grants', {
      draftId: 'one', title: '原题', stem: '题干', conceptTags: ['甲', '乙', '丙'],
    });
    const id = saved.questionIds[0]!;
    const row = async () => (await iqdb.questions()).questions.find(q => q.id === id);
    for (const [index, teachingAuthorized] of [false, true, false, true].entries()) {
      if (index) await iqdb.setTeaching(id, { requestId: 'toggle-' + index, expectedRev: index, allowed: teachingAuthorized });
      const current = await row();
      expect(current).toMatchObject({ rev: index + 1, teachingAuthorized, status: 'draft', maturity: 'raw_intake' });
      expect(current).toHaveProperty('conceptIds', expect.arrayContaining([...saved.conceptIds]));
      expect(current).toHaveProperty('conceptIds.length', 3);
    }
    await send('companion.setMemoryHold', 'hold', { target: saved.conceptIds[0], held: true });
    const held = await row();
    expect(held).toHaveProperty('conceptIds', expect.arrayContaining(saved.conceptIds.slice(1)));
    expect(held).toHaveProperty('conceptIds.length', 2);
    const summary = async () => (await workspace.list(new URLSearchParams())).items;
    expect(await summary()).toContainEqual(expect.objectContaining({ id, conceptTags: expect.not.arrayContaining(['甲']) }));
    for (const [expectedRev, title] of [[4, '改题'], [5, '原题']] as const) {
      await send('content.correctQuestion', 'edit-' + expectedRev, { id, expectedRev, patch: { title } });
      expect(await row()).not.toHaveProperty('conceptIds');
      expect(await summary()).toContainEqual(expect.objectContaining({ id, conceptTags: [] }));
    }
  });

  it.each(['live', 'legacy'])('MAN-672 独立题同源考查边授权及撤回 · %s', async mode => {
    const hooks = createStudioCommandHooks();
    const iqdb = sourceBank(hooks);
    const sheet = await captureOriginal('single-paper-' + mode, 'paper.txt', '单题' + mode, 'save_only');
    const saved = await linkQuestion(sheet.id, 'single-bank-' + mode, {
      draftId: 'q', title: '题', stem: '单题', conceptTags: ['概念-' + mode],
    });
    const id = factId(saved.questionIds[0]!);
    const edge = await intakeQuestionConceptEdgeId(id, factId(saved.conceptIds[0]!));
    const read = () => studioHost(db).snapshot(tx => openOverviewEdge(tx, {
      learner: tx.learner, read: teachingRead(tx), purpose: 'teaching',
    }, edge));
    if (mode === 'legacy') {
      const workspace = openWorkspaceAccess(db, activity, content, captureModule, plan);
      await workspace.setTeaching(sheet.id, { expectedRev: 1, enabled: true });
      const { send } = studioTestCommands(db, [content], 'old-writer', 'storage');
      await send('content.setQuestionTeaching', mode, { id, expectedRev: 1, allowed: true });
      await backfillTeachingGraph(db, hooks);
    } else {
      await iqdb.setTeaching(id, {
        requestId: 'single-teach', expectedRev: 1, allowed: true, includeSourceMaterial: true,
      });
    }
    const basis = (await read())!.basis;
    expect(basis.map(f => f.ref.id)).toEqual([id, saved.conceptIds[0]]);
    await iqdb.setTeaching(id, { requestId: 'single-stop-' + mode, expectedRev: basis[0]!.ref.rev, allowed: false });
    await expect(read()).rejects.toThrow();
  });

  it('题库连带授权不能解封来源，冲突不改原件或文档', async () => {
    const saved = await captureOriginal('sealed-source', 'source.txt', '试题', 'save_only', '【考后封存】复习卷');
    const id = stableId('sealed-question');
    const basis = [{ id: saved.id, rev: 1, epoch: '0', type: 'activity.textMaterial' }];
    await studioTestCommands(db, [content], 'sealed', 'storage').send('content.saveQuestion', id, {
      id, purpose: 'storage', asset: { ...simpleQuestionAsset('练习'), basis },
    });
    const iqdb = sourceBank();
    await expect(iqdb.setTeaching(id, { requestId: 'sealed-source', expectedRev: 1, allowed: true,
      includeSourceMaterial: true })).rejects.toMatchObject({ status: 409 });
    expect(await intake.metadata(saved.id)).toMatchObject({ revision: 1, materialRev: 1, teaching: false });
    const direct = await upload({ requestId: 'sealed-direct', title: '【考后封存】复习卷', purposePreset: 'learning' },
      [{ filename: 'exam.txt', content: '试题', mediaType: 'text/plain' }]);
    expect(direct.response.status).toBe(400);
  });

  it('题库连带授权在单锁多命令中刷新读取并同步拍卷共用母题', async () => {
    const material = await captureOriginal('shared-parent-source', 'shared.txt', '一段共用材料', 'save_only', '共用材料原件');
    const saved = await linkQuestion(material.id, 'shared-parent-confirm', {
      draftId: 'child', title: '子题', stem: '请解答', sharedMaterial: { title: '共用母题', text: '共用材料内容' },
    });
    const child = saved.questionIds[0]!;
    const iqdb = sourceBank();
    expect(await iqdb.setTeaching(child, { requestId: 'shared-parent-teach', expectedRev: 1, allowed: true,
      includeSourceMaterial: true })).toMatchObject({ teachingAuthorized: true, sourceMaterialAuthorized: true });
    const parent = (await db.query<{ id: string }>(`SELECT r.data#>>'{blocks,0,body,source,fact,id}' AS id
      FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE f.learner_id=$1 AND f.id=$2`, [studioLearner, child])).rows[0]!.id;
    expect(parent).not.toBe(child);
    const purposes = async (id: string) => (await db.query<{ purpose: string[] }>(
      'SELECT purpose FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, id])).rows[0]!.purpose;
    expect(await purposes(material.id)).toContain('teaching');
    expect(await purposes(child)).toContain('teaching');
    expect(await purposes(parent)).toContain('teaching');
  });

  it('全局教研开启仍按封存件用途排队，撤回后旧授权重放不能重新开放',
    { timeout: 40_000 }, async () => {
    const research = openResearch(db, activity, companion, { route: 'isolated', cost: 0, async sample() { throw Error(); } });
    await research.configure({ requestId: 'enable-research', revision: 0, enabled: true });
    const host = openIntake(db, captureModule, content, createStudioCommandHooks({
      async afterFactsChanged(tx, tick, changes) {
        await research.activityChanged(tx, tick, changes);
        await enqueueFacultyFactWakes(tx, tick, changes);
        await onLearningChanges(tx, tick, changes);
      },
    }));
    const queue = async () => (await db.query<{ slot_type: string; generation: string }>(
      "SELECT slot_type, generation FROM work WHERE family<>'projection' ORDER BY id",
    )).rows;
    const wakes = (rows: Awaited<ReturnType<typeof queue>>) =>
      rows.filter(row => row.slot_type === 'companion.researchWake' || row.slot_type === 'companion.facultyWake');
    const before = await queue();
    for (const backgroundResearch of [false, true]) {
      const saved = await captureOriginal('sealed-' + backgroundResearch, 'exam.txt', '原文',
        'save_only', '【考后封存】复盘', host);
      const id = intakeIdFor(factId(saved.id));
      const choice = { expectedRev: 1, expectedMaterialRev: 1, teachingConfirmed: true, unsealConfirmed: true, backgroundResearch };
      const enable = () => host.enableLearning(saved.id, choice);
      await expect(host.enableLearning(saved.id, { ...choice, expectedMaterialRev: 2 })).rejects.toMatchObject({ status: 409 });
      expect(await queue()).toEqual(before);
      const learned = await enable();
      const event = () => db.snapshot({ learner: studioLearner }, tx => readFacultyWakeEvent(tx, 'intake.authorized', id));
      expect(Boolean(await event())).toBe(backgroundResearch);
      if (!backgroundResearch) expect(await queue()).toEqual(before);
      else {
        const pending = await queue();
        expect(pending).toHaveLength(before.length + 2);
        expect(wakes(pending).slice(wakes(before).length).map(row => row.slot_type).sort())
          .toEqual(['companion.facultyWake', 'companion.researchWake']);
        await host.setResearch(saved.id, { expectedRev: learned.revision, enabled: false });
        expect(await event()).toBeUndefined();
        expect(await enable()).toMatchObject({ revision: 4, backgroundResearch: 'private' });
        expect(await queue()).toEqual(pending);
      }
    }
    const hooks = async () => (await db.query<{ slot_key: string }>(
      "SELECT slot_key FROM work WHERE slot_type='companion.agentHook' ORDER BY requested_tick, id"
    )).rows;
    const beforeHooks = (await hooks()).length;
    await captureOriginal('man662-ocr-race', 'paper.png', Buffer.from(png), 'learning', undefined, host);
    expect((await hooks()).length).toBe(beforeHooks);
    await scanNext(ocr, host);
    expect(
      (await hooks()).slice(beforeHooks)
        .map(row => JSON.parse(row.slot_key).sources.map((source: { rev: number }) => source.rev))
    ).toEqual([[2, 2]]);
  });

  it('MAN-679 keeps held material out of an explicit original-answer preview', async () => {
    const { id } = await scanFixture('original-hold', ocr);
    const preview = () => previewOriginalAnswer(db, 'preview', { number: '1', text: '3', previous: undefined }, { id });
    expect(await preview()).toMatchObject({ proposal: { materialId: id } });
    await seedMemoryHold(db, stableId('hold', id), id);
    expect(await preview()).not.toHaveProperty('proposal');
  });
});
