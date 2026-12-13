import { openCapturePapers } from '../../classroom-workbook/capture-papers.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { queuedVision } from '../../classroom-workbook/test/fixtures/queued-vision.ts';
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import type { Db } from '@mangekyo/kernel/host-api';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import type { PaperBox } from '@mangekyo/module-capture/views/paper-process';
import { openActivityCaptureStudio } from './support/studio-harness.ts';
import { studioLearner } from '../../core/identity.ts';
import { loadStudioTestModules } from './modules.ts';
import { openStudioTestConfig } from './fixtures/studio-config.ts';
import { jsonBody, startMockServer, startStudioHttp, uploadForm } from './fixtures/studio-http.ts';
import { mutateFactAccess } from './fixtures/studio-pg.ts';

const pdfRequire = createRequire(new URL('../../../../executors/document-extraction/package.json', import.meta.url));
const pdfLib: typeof import('../../../../executors/document-extraction/node_modules/pdf-lib/cjs/index.js') = pdfRequire('pdf-lib');
const sharp: typeof import('../../../../executors/document-extraction/node_modules/sharp/dist/index.cjs') = pdfRequire('sharp');
const token = 'man25-diagnostic-fixture-token';
const auth = { Authorization: `Bearer ${token}` };
const post = (url: string, input: unknown) => fetch(url, {
  method: 'POST', ...jsonBody(input), headers: { ...auth, 'Content-Type': 'application/json' },
});
const normalized = (box: PaperBox, width: number, height: number): PaperBox =>
  [Math.floor(box[0] * 1000 / width), Math.floor(box[1] * 1000 / height),
    Math.ceil(box[2] * 1000 / width), Math.ceil(box[3] * 1000 / height)];
const studentStep = (text: string, bbox: PaperBox) => ({
  text, bbox, ink: 'student', trace: 'clear',
});
const local = (name: string, run: (db: Db) => Promise<void>) =>
  it(name, { timeout: 30_000 }, () => withLearnerDatabase(studioLearner, run, { postgres: Boolean(testDatabaseUrl) }));

type Options = { readonly emptyFine?: true; readonly breakTransport?: true; readonly revoke?: true; readonly rollback?: true };
type View = { readonly revision: number; readonly pages: readonly { readonly width: number; readonly height: number;
  readonly assessment: { readonly steps: readonly { readonly text: string; readonly id: string;
    readonly evidenceCropRef: { readonly bbox: PaperBox } }[] } }[] };

async function withReturnedPaper(db: Db, options: Options, run: (fixture: {
  readonly sourceId: string; readonly sent: readonly (readonly Buffer[])[]; readonly origin: string; readonly url: string;
  readonly diagnose: () => Promise<Response>;
  readonly slotImage: string; readonly outside: PaperBox; readonly fourthSlot: PaperBox;
  readonly sheet: { readonly width: number; readonly height: number };
}) => Promise<void>) {
  const sent: Buffer[][] = [];
  let paperId = '';
  let overview: object = {};
  const model = await startMockServer(async (_req, res, raw) => {
    const payload: { messages: { content: string | { image_url?: { url: string } }[] }[] } = JSON.parse(raw);
    const images = payload.messages.flatMap(message => typeof message.content === 'string' ? [] : message.content)
      .flatMap(part => part.image_url ? [Buffer.from(part.image_url.url.split(',')[1] ?? '', 'base64')] : []);
    if (!images.length) { res.writeHead(422).end(); return; }
    sent.push(images);
    if (options.breakTransport) { res.destroy(); return; }
    if (options.revoke) await mutateFactAccess(db, paperId, { bumpEpoch: true });
    const fine = sent.length === 2 ? 1 : sent.length === 3 || sent.length === 4 ? 2 : 3;
    const box = [400, 400, 600, 600] as const;
    const output=sent.length===1?overview:{slots:[{slot:fine,steps:[studentStep(`精读 ${fine}`,box)],audits:[{kind:'anchor',step:0}]}]};
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ model: 'test-vision', choices: [{ finish_reason: 'stop', message: {
      content: options.emptyFine && sent.length === 3 ? '' : JSON.stringify(output),
    } }], usage: { prompt_tokens: 20, completion_tokens: 10 } }));
  });
  const vision = { id: 'vision', label: '测试视觉', baseUrl: model.origin, protocol: 'openai' as const, model: 'test-vision',
    reasoningEffort: 'default', apiKey: 'test-key', credentialRevision: 'dhfpo-gkvw-2' };
  const config=openStudioTestConfig('man25-diagnostic-',{MANGEKYO_ACCESS_TOKEN:token},{intake:true});
  config.writeSettings({ version: 2, activeProviderId: vision.id, mcpServers: [], allowSearch: false, providers: [vision], routes: { vision: vision.id } });
  config.writeAccess({ version: 1, routes: { [vision.id]: { enabled: true, baseUrl: vision.baseUrl, protocol: vision.protocol,
    revision: 'vision-grant-2', credentialRevision: vision.credentialRevision } } });
  const { activity, capture, papers, studio, workbook } = await openActivityCaptureStudio(db);
  const { origin } = studio;
  try {
    ({ id: paperId } = await workbook.save({ requestId: 'man25-diagnostic', title: '题位诊断卷',
      questions: Array.from({ length: 5 }, (_, i) => ({ kind: 'rubric', prompt: `作答 ${i + 1}。`,
        rubric: 'private', explanation: 'private',
        ...(i === 1 ? { diagramOverlay: { slotId: 'answer', lines: [[0.1, 0.6, 0.9, 0.6]], labels: [] } } : {}),
      })),
    }));
    const lifecycle = await (await fetch(origin + '/api/lifecycle', { headers: auth })).json() as { watermark: string };
    const exported = await post(origin + '/api/papers/export-pdf', { paperId });
    expect(exported.status, exported.ok ? '' : await exported.clone().text()).toBe(200);
    const issuance = (await papers.list()).issued[0];
    if (!issuance) throw new Error('Missing issued PDF');
    const sheet = (await papers.pdfBasis(issuance.issuanceId)).issue.pdfSnapshot?.pages[0];
    const fourth = sheet?.slots[3];
    if (!sheet || !fourth) throw new Error('Missing printed slots');
    const pdf = await pdfLib.PDFDocument.load(await exported.arrayBuffer());
    const page = pdf.getPage(0);
    const deductions: PaperBox[] = [];
    const coarse = sheet.slots.map(({ bbox: [l, t, r, b] }, i) => {
      const slot = i + 1, x = (l + r) / 2, y = (t + b) / 2;
      if (slot !== 5)
        page.drawLine({ start: { x: x - 16, y: sheet.height - y }, end: { x: x + 16, y: sheet.height - y + 3 }, thickness: 3 });
      const heading = sheet.text.find(line => line.text.startsWith(`${slot}. `));
      if (!heading) throw new Error('Missing printed question number');
      const rx = slot >= 4 ? heading.x - 19 : x + 46, ry = slot >= 4 ? heading.y + 8 : y;
      page.drawText(`-${slot}`, { x: rx, y: sheet.height - ry, size: 9, color: pdfLib.rgb(1, 0, 0) });
      const loss = normalized([rx - 1, ry - 9, rx + 12, ry + 1], sheet.width, sheet.height);
      deductions.push(loss);
      return { slot, result: 'incorrect', annotationBox: loss, observedLoss: {
        quote: `-${slot}`, bbox: loss, kind: slot === 5 ? 'strategic_release' : 'partial_credit',
      }, steps: [studentStep(`扫读 ${slot}`, normalized([x - 20, y - 6, x + 20, y + 6], sheet.width, sheet.height))], audits: [] };
    });
    const outside = deductions[3];
    const third = coarse[2];
    if (!outside || !third) throw new Error('Missing outside mark or neighboring answer');
    // A claim against Q3 using the actual Q4 margin mark must not steal it.
    coarse[2] = { ...third, observedLoss: { quote: '-4', bbox: outside, kind: 'partial_credit' } };
    overview = { slots: coarse };
    const returned = await fetch(origin + '/api/papers/return-pdf', { method: 'POST',
      headers: { ...auth, 'X-Deletion-Watermark': lifecycle.watermark },
      body: uploadForm({}, [{ filename: 'marked.pdf', content: new Uint8Array(await pdf.save()), mediaType: 'application/pdf' }]),
    });
    expect(returned.status, returned.ok ? '' : await returned.clone().text()).toBe(201);
    const receipt = await returned.json() as { issuanceId: string; pages: readonly { source: { id: string } }[] };
    const receiptPage = receipt.pages[0];
    if (!receiptPage) throw new Error('Missing returned page');
    const { id: sourceId } = receiptPage.source;
    const slotImage = `${origin}/api/papers/return-pdf/${sourceId}?slot=3&layer=ink`;
    const url = `${origin}/api/capture/papers/${receipt.issuanceId}/process`;
    expect(sent).toEqual([]);
    expect(await(await fetch(url,{headers:auth})).json()).toMatchObject({pages:[{canDiagnosePdf:true,assessment:{steps:[],grader_audit:[]}}],});
    expect(sent).toEqual([]);
    const diagnose = async () => {
      const count = sent.length;
      const response = await post(url + '/diagnostic', { sourceId });
      if (response.status !== 202) return response;
      const pending = await response.json() as { generation: string };
      expect(pending).toMatchObject({ state: 'pending', generation: expect.any(String) });
      const poll = () => post(url + '/diagnostic', { sourceId, generation: pending.generation });
      expect(await (await poll()).json()).toEqual(pending);
      expect(await (await post(url + '/diagnostic', { sourceId })).json()).toEqual(pending);
      expect((await post(url + '/diagnostic', { sourceId, generation: 'stale' })).status).toBe(409);
      expect(sent).toHaveLength(count);
      const ref = await queuedVision(db, sourceId);
      if (options.rollback) {
        const worker = openCapturePapers(db, capture, activity, createStudioCommandHooks({
          afterFactsChanged: async () => { throw new Error('temporary publish failure'); },
        }));
        await expect(worker.executePageVision(ref, false)).rejects.toThrow('temporary publish failure');
        expect(await (await poll()).json()).toEqual(pending);
        expect(sent).toHaveLength(4);
      }
      await papers.executePageVision(ref, false);
      await papers.executePageVision(ref, false);
      return poll();
    };
    await run({ diagnose, sourceId, origin, url, slotImage, outside, fourthSlot: fourth.bbox, sent, sheet });
  } finally { await studio.close(); config.close(); await model.close(); }
}

local('MAN-13/25 reads every slot, refines only three wrong questions, resumes known empty, and erases the receipts', db =>
  withReturnedPaper(db, { emptyFine: true }, async ({ diagnose, sourceId, origin, url, slotImage, outside, fourthSlot, sent, sheet }) => {
    const empty = await diagnose();
    expect(empty.status, empty.ok ? '' : await empty.clone().text()).toBe(409);
    expect(await empty.json()).toMatchObject({ code: 'pdf_diagnostic_empty' });
    expect(sent.map(images => images.length)).toEqual([2, 1, 1]);
    expect(await (await fetch(url, { headers: auth })).json()).toMatchObject({ pages: [{ canDiagnosePdf: true }] });
    const diagnosis = await diagnose();
    expect(diagnosis.status, diagnosis.ok ? '' : await diagnosis.clone().text()).toBe(200);
    expect(sent.map(images => images.length)).toEqual([2, 1, 1, 1, 1]);
    expect(sent[3]).toEqual(sent[2]);
    const pageImage = sent[0]?.[0], diagramImage = sent[3]?.[0];
    if (!pageImage || !diagramImage) throw new Error('Missing page and diagram images');
    expect((await sharp(pageImage).metadata()).height).toBe(1800);
    const { data, info } = await sharp(diagramImage).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    expect(data.some((value, i) => i % 3 === 0 && value === 22 && data[i + 1] === 68 && data[i + 2] === 177)).toBe(true);
    const lineX = Math.floor(info.width * 0.3);
    const lineY = Math.round(info.height * 0.6);
    const axis = [-1, 0, 1].map(dy => data[((lineY + dy) * info.width + lineX) * 3] ?? 255);
    expect(Math.min(...axis)).toBeLessThan(240);
    const view = await diagnosis.json() as View;
    expect(view).toMatchObject({pages:[{assessment:{independence:'unknown',competence_evidence:[],steps:['精读 1','精读 2','精读 3','扫读 4'].map(text=>({text,ekfWeight:0})),grader_audit:[1,2,3].map(index=>({kind:'anchor',index,step:0})),}}]});
    const reviewed = view.pages[0];
    if (!reviewed) throw new Error('Missing reviewed page');
    const { width, height, assessment: { steps } } = reviewed;
    const fourthStep = steps[3];
    if (!fourthStep) throw new Error('Missing coarse step');
    expect(fourthStep.evidenceCropRef.bbox[1]).toBeGreaterThanOrEqual(Math.round(fourthSlot[1] * height / sheet.height));
    const crop = await fetch(`${url}/image?${new URLSearchParams({ sourceId, stepId: fourthStep.id })}`, { headers: auth });
    expect(crop.status).toBe(200);
    const saved = await db.query<{ data: unknown }>('SELECT data FROM fact_revs WHERE fact_id=$1 AND rev=2', [sourceId]);
    expect(saved.rows[0]?.data).toMatchObject({paperProcess:[{items:['incorrect','incorrect','incorrect','incorrect','blank'].map(result=>({result}))}],pdfReturn:{diagnostic:[{observedLoss:{points:1}},{observedLoss:{points:2}},{question:{index:3}},{observedLoss:{points:4,bbox:[Math.floor(outside[0]*width/1000),Math.floor(outside[1]*height/1000),Math.ceil(outside[2]*width/1000),Math.ceil(outside[3]*height/1000)]}},{question:{index:5,steps:[]}},]},});
    const record = await post(url, { revision: view.revision, review: { realExam: true, choices: {} } });
    expect(record.status).toBe(200);
    const afterReview = await record.json() as { postmortem: { layers: unknown[] } };
    expect(afterReview.postmortem.layers).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'partial_credit', points: 7 })]));
    expect(afterReview.postmortem.layers).toContainEqual(expect.objectContaining({ kind: 'strategic_release', points: 0, entries: [] }));
    const repeat = await diagnose();
    expect(repeat.status).toBe(200);
    expect(await repeat.json()).toEqual(afterReview);
    expect(sent).toHaveLength(5);

    const erased = await post(`${origin}/api/materials/${sourceId}/erasure`, {
      requestId: 'erase-pdf-diagnostic', expectedRev: 2, confirmation: 'permanently-delete-original',
    });
    expect(erased.status, erased.ok ? '' : await erased.clone().text()).toBe(200);
    expect(await erased.json()).toMatchObject({ original: 'removed', blocked: true });
    expect((await db.query('SELECT result FROM effects WHERE owner_id=$1', [sourceId])).rows).toEqual([]);
    expect((await db.query('SELECT rev FROM fact_revs WHERE fact_id=$1', [sourceId])).rows).toEqual([]);
    expect([404, 410]).toContain((await diagnose()).status);
    expect([404, 410]).toContain((await fetch(slotImage, { headers: auth })).status);
    expect(sent).toHaveLength(5);
  }));

local('MAN-25 never resends an unclear transport effect on another explicit diagnostic request', db =>
  withReturnedPaper(db, { breakTransport: true }, async ({ diagnose, sourceId, sent }) => {
    for (let i = 0; i < 2; i++) {
      const response = await diagnose();
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'pdf_diagnostic_outcome_unknown' });
    }
    expect(sent).toHaveLength(1);
  }));

local('MAN-25 stops diagnostic sends and publication when the original issuance access changes mid-call', db =>
  withReturnedPaper(db, { revoke: true }, async ({ diagnose, sourceId, sent }) => {
    const response = await diagnose();
    expect(response.status).toBe(409);
    expect(sent).toHaveLength(1);
    const { rows } = await db.query('SELECT rev FROM fact_revs WHERE fact_id=$1', [sourceId]);
    expect(rows).toEqual([{ rev: 1 }]);
  }));

local('MAN-298 retries a rolled-back PDF publication on another worker without resending any vision stage', db =>
  withReturnedPaper(db, { rollback: true }, async ({ diagnose, sent }) => {
    expect((await diagnose()).status).toBe(200);
    expect(sent).toHaveLength(4);
  }));
