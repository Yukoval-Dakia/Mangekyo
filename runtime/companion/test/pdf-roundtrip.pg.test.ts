import { expect } from 'vitest';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { factId } from '../../../kernel/src/host-api.ts';
import { freezeQuestionAssessment, questionAsset } from '../../../modules/content/asset.ts';
import { revision } from '../../../modules/content/parse.ts';
import { questionStateId } from '../../../modules/content/question-state.ts';
import { anchoredPdfVersion, pageLayoutManifest } from '../../../modules/capture/anchored-pdf.ts';
import { createStudioCommandHooks } from '../../host-core/command-hooks.ts';
import { openIntake } from '../../host-core/intake.ts';
import { openIntakeObjects } from '../../host-core/intake-objects.ts';
import { stableId, studioLearner } from '../../host-core/identity.ts';
import { openCapturePapers } from '../../classroom-workbook/capture-papers.ts';
import { openClassrooms } from '../../classroom-workbook/classroom.ts';
import { mountArtifact } from '../../classroom-workbook/presentation-store.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { loadStudioTestModules } from './modules.ts';
import { openStudioTestConfig } from './fixtures/studio-config.ts';
import { jsonBody, startMockServer, startStudioHttp, uploadForm } from './fixtures/studio-http.ts';
import { mutateFactAccess, questionAssessmentContract, seedStudioFact, seedStudioTurn, studioPgTest } from './fixtures/studio-pg.ts';
import { readyVerification, seedVerification } from './fixtures/question-verification.ts';

const pdfRequire = createRequire(new URL('../../../executors/document-extraction/package.json', import.meta.url));
const pdfLib: typeof import('../../../executors/document-extraction/node_modules/pdf-lib/cjs/index.js') = pdfRequire('pdf-lib');
const pdfium: typeof import('../../../executors/document-extraction/node_modules/@hyzyla/pdfium/dist/index.esm.js') = pdfRequire('@hyzyla/pdfium');
const sharp: typeof import('../../../executors/document-extraction/node_modules/sharp/dist/index.cjs') = pdfRequire('sharp');

studioPgTest('MAN-25 an authorized inline diagram survives save, export and zero-selection Bearer return', async db => {
  const token = 'man25-local-test-token';
  let modelCalls = 0;
  const model = await startMockServer((_req, res) => { modelCalls++; res.writeHead(503).end(); });
  const config = openStudioTestConfig('man25-return-', {
    MANGEKYO_ACCESS_TOKEN: token, MANGEKYO_VISION_OCR_MODEL: 'test-vision', MANGEKYO_VISION_OCR_BASE_URL: model.origin,
  }, { intake: true });
  const [activity, capture, content] = await loadStudioTestModules('activity', 'capture', 'content');
  const papers = openCapturePapers(db, capture, activity, createStudioCommandHooks());
  const workbook = openWorkbook(db, activity);
  const studio = await startStudioHttp(db, { workbook, capturePapers: papers, intake: openIntake(db, capture, content) });
  const auth = { Authorization: `Bearer ${token}` };
  const postJson = (path: string, input: unknown) => fetch(studio.origin + path, {
    method: 'POST', ...jsonBody(input), headers: { ...auth, 'Content-Type': 'application/json' },
  });
  try {
    const lifecycle = await fetch(studio.origin + '/api/lifecycle', { headers: auth });
    expect(lifecycle.status).toBe(200);
    const { watermark } = await lifecycle.json() as { watermark: string };
    const template = await fetch(studio.origin + '/api/papers/blind-drop/template', { headers: auth });
    expect(template.status).toBe(200);
    const drop = new Uint8Array(await template.arrayBuffer());
    const requestId = createHash('sha256').update(drop).digest('hex');
    const dropHeaders = { ...auth, 'Content-Type': 'application/octet-stream', 'X-Deletion-Watermark': watermark };
    const blindDrop = (headers: Record<string, string>) =>
      fetch(studio.origin + '/api/papers/blind-drop', { method: 'POST', headers, body: drop });
    expect((await blindDrop(dropHeaders)).status).toBe(400);
    const firstDrop = await blindDrop({ ...dropHeaders, 'X-Request-Id': requestId });
    const repeatDrop = await blindDrop({ ...dropHeaders, 'X-Request-Id': requestId });
    expect([firstDrop.status, repeatDrop.status]).toEqual([202, 202]);
    const firstMaterial = await firstDrop.json() as { id: string };
    expect(firstMaterial.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(await repeatDrop.json()).toMatchObject({ id: firstMaterial.id, purposePreset: 'learning' });
    const diagramOverlay = { slotId: 'answer',
      lines: [[0.1, 0.6, 0.9, 0.6], [0.45, 0.1, 0.45, 0.9]],
      labels: [{ x: 0.8, y: 0.64, text: 'axis-x' }, { x: 0.47, y: 0.12, text: 'axis-y' }],
    };
    const question = { kind: 'rubric', prompt: '在图上标出受力方向。', rubric: 'RUBRIC-PRIVATE', explanation: 'EXPLANATION-PRIVATE', diagramOverlay };
    const draft = { requestId: 'man25-first-paper', title: '回收验收卷', questions: [question] };
    const invalid = await postJson('/api/papers', { ...draft, questions: [
      { ...question, diagramOverlay: { ...diagramOverlay, lines: [[0, 0, 1.01, 1]] } },
    ] });
    expect(invalid.status).toBe(400);
    const saved = await postJson('/api/papers', draft);
    expect(saved.status, saved.ok ? '' : await saved.clone().text()).toBe(201);
    const savedBody: { id: string } = JSON.parse(await saved.text());
    const readBack = await fetch(`${studio.origin}/api/papers/${savedBody.id}`, { headers: auth });
    expect(readBack.status).toBe(200);
    const publicPaper = await readBack.json();
    expect(publicPaper).toMatchObject({ questions: [{ diagramOverlay }] });
    expect(JSON.stringify(publicPaper)).not.toMatch(/RUBRIC-PRIVATE|EXPLANATION-PRIVATE/);
    const exported = await postJson('/api/papers/export-pdf', { paperId: savedBody.id });
    expect(exported.status, exported.ok ? '' : await exported.clone().text()).toBe(200);
    expect(exported.headers.get('content-type')).toBe('application/pdf');
    const clean = Buffer.from(await exported.arrayBuffer());
    const renderer = await pdfium.PDFiumLibrary.init();
    try {
      const printable = await renderer.loadDocument(clean);
      try {
        const text = printable.getPage(0).getText();
        expect(text).toContain('axis-x');
        expect(text).toContain('axis-y');
        expect(text).not.toMatch(/RUBRIC-PRIVATE|EXPLANATION-PRIVATE/);
      } finally { printable.destroy(); }
    } finally { renderer.destroy(); }
    const doc = await pdfLib.PDFDocument.load(clean);
    const page = doc.getPage(0);
    page.drawLine({ start: { x: 55, y: page.getHeight() - 125 }, end: { x: 115, y: page.getHeight() - 127 }, thickness: 3 });
    page.drawLine({ start: { x: 120, y: page.getHeight() - 130 }, end: { x: 145, y: page.getHeight() - 137 },
      thickness: 3, color: pdfLib.rgb(0.85, 0.08, 0.09) });
    const marked = new Uint8Array(await doc.save());
    const url = `${studio.origin}/api/papers/return-pdf`;
    const share = (deletionWatermark: string) => fetch(url, { method: 'POST', body: marked,
      headers: { ...auth, 'Content-Type': 'application/octet-stream', 'X-Deletion-Watermark': deletionWatermark } });
    expect((await fetch(url, { method: 'POST', body: marked, headers: { 'Content-Type': 'application/pdf' } })).status).toBe(401);
    expect((await fetch(url, { method: 'POST', body: marked,
      headers: { 'Content-Type': 'application/pdf', Authorization: 'Bearer wrong-token' } })).status).toBe(401);
    expect((await share((BigInt(watermark) + 1n).toString())).status).toBe(409);
    const strokeTrace = { version: 1, pages: [{ page: 1, strokes: [{
      ink: 'black', points: [{ x: 55, y: 125, t: 402.5, pressure: 0.7 }, { x: 115, y: 127, t: 440.2 }],
    }], intervals: [{ kind: 'pause', start: 441, end: 500 }] }] };
    const returned = await fetch(url, { method: 'POST', headers: { ...auth, 'X-Deletion-Watermark': watermark },
      body: uploadForm({ strokeTrace: JSON.stringify(strokeTrace) }, [{ filename: 'marked.pdf', content: marked, mediaType: 'application/pdf' }]),
    });
    expect(returned.status, returned.ok ? '' : await returned.clone().text()).toBe(201);
    const uploadSize = (size: number, padding?: string) => fetch(url, { method: 'POST',
      headers: { ...auth, 'X-Deletion-Watermark': watermark }, body: uploadForm({ padding }, [
        { filename: 'boundary.pdf', content: new Uint8Array(size), mediaType: 'application/pdf' },
      ]),
    });
    const limit = 25 * 1024 * 1024;
    expect((await uploadSize(limit)).status).toBe(422); // Reached PDF decoding.
    expect((await uploadSize(limit + 1)).status).toBe(413);
    expect((await uploadSize(1, 'x'.repeat(4 * 1024 * 1024))).status).toBe(413);
    const receipt: { attemptId: string; issuanceId: ReturnType<typeof factId>; reviewUrl: string; pages: {
      source: { id: string }; slots: { inkMaskRef: string; redInkRef: string; compositeOverlayRef: string }[];
    }[] } = JSON.parse(await returned.text());
    expect(receipt.pages).toHaveLength(1);
    const returnedPage = receipt.pages[0];
    const slot = returnedPage?.slots[0];
    if (!returnedPage || !slot) throw new Error('Missing the returned answer slot');
    const shares = await Promise.all([share(watermark), share(watermark)]);
    for (const shared of shares) {
      expect(shared.status).toBe(201);
      expect(await shared.json()).toMatchObject({ attemptId: receipt.attemptId, pages: [{ created: false, source: returnedPage.source }] });
    }
    expect(slot).toMatchObject({ itemId: 'q1', slotId: 'answer', slotKind: 'diagram_overlay' });
    for (const path of [slot.inkMaskRef, slot.redInkRef, slot.compositeOverlayRef]) {
      const crop = await fetch(studio.origin + path, { headers: auth });
      expect(crop.status).toBe(200);
      expect(Buffer.from(await crop.arrayBuffer()).subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    }
    expect(receipt.reviewUrl).toBe(`/papers/issued?issuanceId=${receipt.issuanceId}`);
    const browserHeaders = { Cookie: `mangekyo_token=${token}` };
    const catalog = await fetch(`${studio.origin}/api/capture/papers`, { headers: browserHeaders });
    expect(await catalog.json()).toMatchObject({ issued: [{ issuanceId: receipt.issuanceId }] });
    const review = await fetch(`${studio.origin}/api/capture/papers/${receipt.issuanceId}/process`, { headers: browserHeaders });
    expect(review.status).toBe(200);
    expect(await review.json()).toMatchObject({ pages: [{ state: 'ready', assessment: {
      independence: 'unknown', competence_evidence: [], grader_audit: [],
    } }] });
    const { rows: [original] } = await db.query<{ data: { pdfReturn: unknown } }>(
      'SELECT data FROM fact_revs WHERE fact_id=$1', [returnedPage.source.id]);
    expect(original?.data.pdfReturn).toMatchObject({ strokeTrace });
    const { issue } = await papers.pdfBasis(receipt.issuanceId);
    expect(issue.pdfSnapshot).toMatchObject({ pages: [{ slots: [{ itemId: 'q1', slotId: 'answer', page: 1,
      slotKind: 'diagram_overlay', diagram: { lines: diagramOverlay.lines, labels: diagramOverlay.labels },
    }] }] });
    expect(JSON.stringify(issue.pdfSnapshot)).not.toMatch(/RUBRIC-PRIVATE|EXPLANATION-PRIVATE/);
    expect(issue.cleanPdf).toEqual({ data: clean.toString('base64'), sha256: createHash('sha256').update(clean).digest('hex') });
    const reprint = await fetch(`${studio.origin}/api/papers/export-pdf`, {
      method: 'POST', ...jsonBody({ issuanceId: receipt.issuanceId }), headers: { ...auth, 'Content-Type': 'application/json' },
    });
    expect(reprint.status).toBe(200);
    expect(Buffer.from(await reprint.arrayBuffer())).toEqual(clean);
    const paperAction = (action: string, payload: object) => fetch(studio.origin + `/api/capture/papers/${action}`, {
      method: 'POST', ...jsonBody(payload), headers: { ...browserHeaders, 'Content-Type': 'application/json' },
    });
    const displayedPaper = await paperAction('reprint', { issuanceId: receipt.issuanceId });
    expect(displayedPaper.status).toBe(200);
    const { presentation }: { presentation: { permit: string } } = JSON.parse(await displayedPaper.text());
    const displayed = await paperAction('displayed', { issuanceId: receipt.issuanceId, permit: presentation.permit });
    expect(displayed.status, displayed.ok ? '' : await displayed.clone().text()).toBe(200);
    const six = await workbook.save({ requestId: 'man25-six-questions', title: '六题槽位验收',
      questions: [
        ...Array.from({ length: 5 }, (_, i) => ({ kind: 'numeric', prompt: `计算 ${i} + 1。`, answer: i + 1, unit: null, tolerance: 0 })),
        { ...question, prompt: '（1）写出受力方向。\n（2）在图上标出受力方向。', diagramOverlay: { ...diagramOverlay, slotId: 'plot' } },
      ],
    });
    expect((await postJson('/api/papers/export-pdf', { paperId: six.id })).status).toBe(200);
    const sixIssue = (await papers.list()).issued.find(row => row.title === '六题槽位验收');
    if (!sixIssue) throw new Error('Missing the six-question issuance');
    const sixManifest = (await papers.pdfBasis(sixIssue.issuanceId)).issue.pdfSnapshot;
    expect(sixManifest?.pages.map(page => page.slots.length)).toEqual([5, 2]);
    expect(sixManifest?.pages[1]?.slots).toMatchObject([
      { itemId: 'q6', slotId: 'answer', number: '6(1)', slotKind: 'answer' },
      { itemId: 'q6', slotId: 'plot', number: '6(2)', slotKind: 'diagram_overlay' },
    ]);
    expect(sixManifest?.pages[1]?.text.map(line => line.text)).toEqual(expect.arrayContaining(['(1)', '(2)']));
    await mutateFactAccess(db, savedBody.id, { retract: true });
    expect((await share(watermark)).status).toBe(404);
    expect(modelCalls).toBe(0);
  } finally {
    await studio.close();
    config.close();
    await model.close();
  }
}, { timeout: 30_000 });

studioPgTest('MAN-25 exports legacy shared material with public structures, safe crops and continuation pages', async db => {
  const config = openStudioTestConfig('man25-legacy-', {}, { intake: true });
  const [activity, capture] = await loadStudioTestModules('activity', 'capture');
  const papers = openCapturePapers(db, capture, activity, createStudioCommandHooks());
  const studio = await startStudioHttp(db, { workbook: openWorkbook(db, activity), capturePapers: papers });
  const ids = { paper: factId(stableId('legacy-test-paper')), part: factId(stableId('legacy-test-part')),
    material: factId(stableId('legacy-test-material')), photo: factId(stableId('legacy-test-photo')) };
  const exportPdf = (input: unknown) => fetch(studio.origin + '/api/papers/export-pdf', { method: 'POST', ...jsonBody(input) });
  try {
    const ref = { id: ids.part, rev: revision(1) };
    const basis = (id: string, type: string) => ({ id, type, rev: 1, epoch: '0' });
    const source = (id: string, type: string, blockId: string) => ({
      fact: { learner: studioLearner, id, rev: 1 }, type, anchor: { kind: 'block', blockId },
    });
    const block = (id: string, body: object, parentId: string | null = 'prompt') => ({ id, parentId, body });
    const text = (text: string) => ({ kind: 'text', text });
    const image = (id: string, alt: string) => block(id, { kind: 'image', alt, source: source(ids.photo, 'capture.source', id) });
    const asset = { kind: 'question', title: 'Part', promptBlockId: 'prompt',
      basis: [basis(ids.photo, 'capture.source'), basis(ids.material, 'content.asset')], ...questionAssessmentContract('1'),
      blocks: [block('prompt', text('Part prompt'), null), block('shared', {
        kind: 'sharedMaterial', source: source(ids.material, 'content.asset', 'prompt'),
      }, null), block('formula', { kind: 'formula', latex: 'x^2+1' }), image('part-image', 'Part image'),
      block('solution', text('PRIVATE-SOLUTION'), null)] };
    const material = { kind: 'question', title: 'Passage', promptBlockId: 'prompt', basis: [basis(ids.photo, 'capture.source')],
      blocks: [block('prompt', text('Shared passage'), null), block('table', { kind: 'table', rows: [['Region', 'Score'], ['North', '42']] }),
        image('shared-image', 'Shared image')] };
    const photoBlocks = [
      ['part-image', 'prompt', [0, 0, 0.5, 0.5]], ['shared-image', 'material', [0.5, 0, 1, 0.5]], ['private', 'answer', [0, 0.5, 1, 1]],
    ].map(([id, layer, bbox]) => ({ id, parentId: null, body: { kind: 'capture', layer, status: 'known', text: 'Crop',
      ...(layer === 'prompt' && { itemId: 'q1' }), crop_ref: { original: 0, page: 1, bbox } } }));
    const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#eb390c' } }).png().toBuffer();
    const original = { blobRef: ids.photo, name: 'fixture.png', mediaType: 'image/png', size: png.length,
      sha256: createHash('sha256').update(png).digest('hex') };
    const [contract] = freezeQuestionAssessment(questionAsset(asset), ref).items;
    const bankRows = Array.from({ length: 6 }, (_, i) => ({
      id: `q${i + 1}`, kind: 'bank', prompt: 'Part prompt', explanation: null, sourceQuestionRef: ref, sourceAccessEpoch: '0',
      sourceBasis: asset.basis, verification: {},
      sharedMaterials: [{ blockId: 'shared', pieces: [{ blockId: 'prompt', text: 'Shared passage' }] }],
    }));
    const layout = { pdf: anchoredPdfVersion, lines: 20, columns: 72 };
    const oldId = factId(createHash('sha256').update(JSON.stringify(['capture.paper', ids.paper, 1, '0', 20, 72, layout.pdf]))
      .digest('hex').slice(0, 26).toUpperCase());
    const { layoutHash: _hash, ...previous } = await pageLayoutManifest({ issuanceId: oldId, paperRev: 1, title: 'Legacy',
      pages: bankRows.map(({ id, prompt }, i) => ({ number: i + 1, pieces: [{ blockId: id, itemId: id, text: prompt }] })) });
    const oldLayout = { ...previous, pages: previous.pages.map(page => ({
      ...page, text: page.text.map(({ width: _width, ...row }) => row),
    })) };
    const oldManifest = { ...oldLayout, layoutHash: createHash('sha256').update(JSON.stringify(oldLayout)).digest('hex') };
    const tick = await openIntakeObjects(db).withOriginal(ids.photo, png, original, (_path, install) =>
      db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
        const teach = ['storage', 'teaching'];
        await seedStudioFact(tx, tick, ids.part, 'content.asset', asset, teach);
        await seedStudioFact(tx, tick, ids.material, 'content.asset', material, teach);
        await seedStudioFact(tx, tick, ids.photo, 'capture.source', { kind: 'photo', occurredAt: null, recordedAt: null,
          retentionPolicy: 'retained', originals: [original], unit: { kind: 'capture', title: 'Photo', blocks: photoBlocks } }, teach);
        await seedStudioFact(tx, tick, await questionStateId(ids.part), 'content.questionState',
          { questionId: ids.part, recheck: 0, last: null, restrictions: [] }, teach);
        await seedStudioFact(tx, tick, ids.paper, 'activity.workbookPaper', { title: 'Legacy', materialId: null,
          savedAt: '2026-01-01T00:00:00.000Z', questions: bankRows,
          assessmentRelease: { releaseRef: { id: ids.paper, rev: 1 }, items: bankRows.map(({ id }) => ({ ...contract, itemId: id })) } }, ['storage']);
        await seedStudioFact(tx, tick, oldId, 'capture.paperIssuance',
          { source: { id: ids.paper, rev: 1 }, epoch: '0', layout, pdfSnapshot: oldManifest }, ['storage']);
        await install();
        return tick;
      })));
    const verification = { ...ref, recheck: 0, accessEpoch: '0' };
    await seedVerification(db, studioLearner, verification, tick, 'content/question-verification', readyVerification(verification, '1'));
    const exported = await exportPdf({ paperId: ids.paper });
    expect(exported.status, exported.ok ? '' : await exported.clone().text()).toBe(200);
    const bytes = Buffer.from(await exported.arrayBuffer());
    const renderer = await pdfium.PDFiumLibrary.init();
    try {
      const doc = await renderer.loadDocument(bytes);
      try {
        const first = doc.getPage(0).getText(), second = doc.getPage(1).getText();
        for (const publicText of ['Shared passage', 'North', '42', 'x^2+1', 'Part image', 'Shared image']) expect(first).toContain(publicText);
        expect(first).not.toContain('PRIVATE-SOLUTION');
        expect(second).toContain('材料 1 见第 1 页');
        expect(second).toContain('6. Part prompt');
        expect(second).not.toContain('Shared passage');
      } finally { doc.destroy(); }
    } finally { renderer.destroy(); }
    const pdf = await pdfLib.PDFDocument.load(bytes);
    expect(pdf.getPageCount()).toBe(2);
    const resources = pdf.getPage(0).node.Resources()?.lookup(pdfLib.PDFName.of('XObject'), pdfLib.PDFDict);
    const images = new Set(resources?.values().map(value => value.toString()));
    expect(images.size).toBe(2);
    for (const key of resources?.keys() ?? []) {
      const image = resources?.lookup(key, pdfLib.PDFStream);
      expect(image?.dict.lookup(pdfLib.PDFName.of('Width'), pdfLib.PDFNumber)?.asNumber()).toBe(16);
      expect(image?.dict.lookup(pdfLib.PDFName.of('Height'), pdfLib.PDFNumber)?.asNumber()).toBe(16);
    }
    const old = await exportPdf({ issuanceId: oldId });
    expect(old.status).toBe(200);
    const oldPdf = await pdfLib.PDFDocument.load(await old.arrayBuffer());
    expect(oldPdf.getPages().map(page => page.getSize())).toEqual(oldManifest.pages.map(({ width, height }) => ({ width, height })));
    expect((await papers.pdfBasis(oldId)).printed.questionAnchors[5]).toEqual({ itemId: 'q6', number: 6, pages: [6] });
    await mutateFactAccess(db, ids.photo, { retract: true });
    expect((await exportPdf({ paperId: ids.paper })).status).toBe(404);
  } finally { await studio.close(); config.close(); }
}, { timeout: 30_000 });

studioPgTest('MAN-25 exports the authorized classroom print snapshot including the mounted view', async db => {
  const [activity, capture] = await loadStudioTestModules('activity', 'capture');
  const hooks = createStudioCommandHooks(), classrooms = openClassrooms(db, activity, hooks);
  const session = factId(stableId('pdf-session')), reply = stableId('pdf-reply'), id = factId(stableId('classroom', session));
  const tick = await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioTurn(tx, tick, session, reply, { sessionId: session, parentId: null,
      answer: 'PRIVATE-INPUT', classroom: { mode: 'start', evidence: [] } }, { message: 'Visible explanation' });
    await seedStudioFact(tx, tick, id, 'activity.classroom', { topic: 'Classroom print', minutes: 20, sessionId: session,
      status: 'active', plans: [], lastTurnId: session, steps: [
        { id: 'current', status: 'active', turnId: session, title: 'Visible step' },
        { id: 'later', status: 'pending', title: 'PENDING-STEP' },
      ] }, ['storage', 'teaching']);
    return tick;
  }));
  const mounted = await mountArtifact(db, session, 1, { view: {
    version: 1, id: 'board', revision: 'v1', title: 'Visible board', fallback: 'Board',
    sections: [{ id: 'demo', title: 'Board details', layout: 'stack', nodes: [
      { id: 'text', kind: 'text', text: 'Mounted notes' },
      { id: 'scene', kind: 'scene', label: 'Visible diagram', description: 'Demonstration', width: 100, height: 100,
        objects: [{ id: 'line', kind: 'line', stroke: 'ink', points: [{ x: 5, y: 10 }, { x: 90, y: 90 }] }] },
    ] }],
  } }, async () => ({ version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick, inputs: [] }));
  if (!('mountId' in mounted)) throw new Error('Missing the classroom mount');
  expect(mounted.state).toBe('done');
  const papers = openCapturePapers(db, capture, activity, hooks);
  const studio = await startStudioHttp(db, { capturePapers: papers }, { sessions: { classrooms } });
  try {
    const exportPdf = (input: unknown) => fetch(studio.origin + '/api/papers/export-pdf', { method: 'POST', ...jsonBody(input) });
    const exported = await exportPdf({ classroomId: id });
    expect(exported.status, exported.ok ? '' : await exported.clone().text()).toBe(200);
    const renderer = await pdfium.PDFiumLibrary.init();
    try {
      const doc = await renderer.loadDocument(Buffer.from(await exported.arrayBuffer()));
      try {
        const text = doc.getPage(0).getText();
        for (const visible of ['Visible step', 'Visible explanation', 'Visible board', 'Mounted notes', 'Visible diagram'])
          expect(text).toContain(visible);
        expect(text).not.toMatch(/PENDING-STEP|PRIVATE-INPUT/);
      } finally { doc.destroy(); }
    } finally { renderer.destroy(); }
    const issued = (await papers.list()).issued.find(row => row.title === 'Classroom print');
    if (!issued) throw new Error('Missing the frozen classroom PDF');
    await mutateFactAccess(db, mounted.mountId, { retract: true });
    expect((await exportPdf({ issuanceId: issued.issuanceId })).status).toBe(409);
  } finally { await studio.close(); }
});
