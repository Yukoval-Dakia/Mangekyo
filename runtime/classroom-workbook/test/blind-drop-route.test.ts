import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { rasterizeIntakePdf } from '@mangekyo/executor-document-extraction/local';
import { acknowledgeStartedWork, relayPending, type WorkRef } from '../../../kernel/src/work/index.ts';
import { withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { closeServer, freePort, jsonBody, listenLoopback, startMockServer, uploadForm } from '../../companion/test/fixtures/studio-http.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { createHostCoreHttp } from '../../host-core/http.ts';
import { studioLearner } from '../../host-core/identity.ts';
import { handleIntakeRequest, openIntake } from '../../host-core/intake.ts';
import { visionIntakeRoute } from '../../host-core/intake-vision.ts';
import { openVisionIntakeWork } from '../../knowledge/intake-vision.ts';
import { startStudioHttp } from '../../companion/test/fixtures/studio-http.ts';
import { openIqdb } from '../../knowledge/iqdb.ts';
import { createStudioCommandHooks } from '../../host-core/command-hooks.ts';
import { openWorkbook } from '../workbook.ts';
import { openCapturePapers } from '../capture-papers.ts';
import { paperProcessReviewRoutePack } from '../paper-process-review.ts';
import { registerBlindDropRoutes } from '../index.ts';

const requireImage = createRequire(new URL('../../../executors/document-extraction/package.json', import.meta.url));
const { PDFDocument, grayscale }: typeof import('../../../executors/document-extraction/node_modules/pdf-lib/cjs/index.js') = requireImage('pdf-lib');
const sharp: (bytes: Buffer) => {
  png(): { toBuffer(): Promise<Buffer> };
  metadata(): Promise<{ width?: number; height?: number }>;
} = requireImage('sharp');

it('queues anchorless PDF and photo, preserves diagnosed diagrams and serves printable four-corner paper', { timeout: 60_000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    const config = openStudioTestConfig('mangekyo-blind-drop-', {}, { intake: true });
    const [capture, content, activity] = await loadStudioTestModules('capture', 'content', 'activity');
    const hooks = createStudioCommandHooks();
    const workbook = openWorkbook(db, activity);
    const intake = openIntake(db, capture, content, hooks, workbook);
    const iqdb = openIqdb(db, false, workbook.issueBank, content, hooks, activity, capture);
    const port = await freePort();
    const papers = openCapturePapers(db, capture, activity, hooks);
    const server = createHostCoreHttp({ port, routePacks: [kit => registerBlindDropRoutes(kit, intake, db), paperProcessReviewRoutePack(papers)],
      beforeRoutes: (req, res, path, method) => handleIntakeRequest(intake, req, res, path, method) });
    const origin = `http://127.0.0.1:${await listenLoopback(server, port)}`;
    const endpoint = origin + '/api/papers/blind-drop';
    let sends = 0;
    const model = await startMockServer((_req, res, raw) => {
      sends++;
      const content = raw.includes('高清答题区') ? { steps: [{ text: 'P', ink: 'student', trace: 'clear',
        bbox: [100, 200, 500, 800] }], audits: [] } : {
        subject: '物理', items: raw.includes('2 / 2') ? [{ index: 1, number: '1', result: 'incorrect', bbox: [100, 200, 500, 800] }] : [],
        questions: [{ number: '1', questionType: 'calculation', stem: '标出接点',
        studentAnswer: { status: 'present', text: 'P 点' }, diagramBox: [100, 200, 500, 800], diagramDescription: '两根导线在接点相连' }] };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ model: 'vision-strong', choices: [{ message: { content: JSON.stringify(content) } }] }));
    });
    const studio = await startStudioHttp(db, { intake, workbook, iqdb, capturePapers: papers });
    try {
      const template = await fetch(endpoint + '/template');
      expect(template.headers.get('content-type')).toBe('application/pdf');
      const pdf = new Uint8Array(await template.arrayBuffer());
      const pages = await rasterizeIntakePdf(Buffer.from(pdf), 1);
      expect(pages).toHaveLength(1);
      if (!pages[0]) throw new Error('A4 template could not be rasterized');
      expect(await sharp(pages[0]).metadata()).toMatchObject({ width: 1190, height: 1684 });
      const photo = new Uint8Array(await sharp(Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="240"><rect width="400" height="240" fill="white"/><path d="M40 48H200V192H40Z" fill="none" stroke="black" stroke-width="3"/></svg>',
      )).png().toBuffer());
      const doc = await PDFDocument.create();
      for (const width of [500, 400]) {
        const page = doc.addPage([width, 300]);
        for (let y = 20; y < 250; y += 20) page.drawRectangle({ x: 40, y, width: 200, height: 3, color: grayscale(0) });
      }
      const ordinaryPdf = await doc.save();
      const originalRasters = await rasterizeIntakePdf(Buffer.from(ordinaryPdf), 2);
      const pdfResponse = await fetch(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/pdf', 'X-Filename': 'ordinary.pdf', 'X-Request-Id': 'man28-raw-pdf',
          'X-Deletion-Watermark': '0' }, body: ordinaryPdf,
      });
      const photoResponse = await fetch(origin + '/api/intake', { method: 'POST', body: uploadForm({
        requestId: 'man28-photo', purposePreset: 'learning', extraction: 'vision_llm', deletionWatermark: '0',
      },
        [{ filename: 'paper.png', content: photo, mediaType: 'image/png' }]) });
      expect([pdfResponse.status, photoResponse.status]).toEqual([202, 202]);
      const worker = openVisionIntakeWork(db, intake, { resolveVisionConfig: () => ({ baseUrl: model.origin, model: 'vision-strong' }) });
      const work: WorkRef[] = [];
      await relayPending(db, async (_, intent) => {
        const ref = await acknowledgeStartedWork(db, intent, visionIntakeRoute);
        if (ref) work.push(ref);
      }, visionIntakeRoute);
      expect(work).toHaveLength(2);
      for (const ref of work) await worker.execute(ref);
      expect(sends).toBe(4);
      for (const [response, file, size] of [[pdfResponse, ordinaryPdf, { width: 400, height: 360 }],
        [photoResponse, photo, { width: 160, height: 144 }]] as const) {
        const receipt = await response.json();
        if (!receipt || typeof receipt !== 'object' || !('id' in receipt) || typeof receipt.id !== 'string') {
          throw new Error('Blind drop did not return a material ID');
        }
        const { id } = receipt;
        const metadata = await intake.metadata(id);
        const sha256 = createHash('sha256').update(file).digest('hex');
        expect(metadata.extraction.drafts?.subject).toBe('物理');
        expect(metadata.questionCards[0]).toMatchObject({ studentAnswer: { text: 'P 点' },
          diagramDescription: '两根导线在接点相连', diagramCropRef: { page: 1, sha256, bbox: [100, 200, 500, 800] } });
        if (response === pdfResponse) {
          expect(metadata.extraction.paperProcess).toMatchObject(originalRasters.map((raster, i) => ({
            page: i + 1, originalSha256: sha256, sha256: createHash('sha256').update(raster).digest('hex'), height: 600,
          })));
          const second = await fetch(`${origin}/api/materials/${id}/paper-process/image?page=2`);
          expect(second.headers.get('content-type')).toBe('image/png');
          expect(Buffer.from(await second.arrayBuffer())).toEqual(originalRasters[1]);
          const step = metadata.extraction.paperProcess?.[1]?.questions[0]?.steps[0];
          expect(step?.evidenceCropRef).toMatchObject({ page: 2, bbox: [112, 192, 240, 408] });
          const processPath = `${origin}/api/materials/${id}/paper-process`;
          const review: Awaited<ReturnType<typeof papers.intakeReview>> = JSON.parse(await (await fetch(processPath)).text());
          const stepId = review.pages[1]?.assessment.steps[0]?.id;
          if (!stepId) throw new Error('Page two did not publish its review step');
          const evidence = await fetch(`${processPath}/image?page=2&stepId=${encodeURIComponent(stepId)}`);
          expect(await sharp(Buffer.from(await evidence.arrayBuffer())).metadata()).toMatchObject({ width: 128, height: 216 });
        }
        const draftId = metadata.questionCards[0]?.draftId;
        if (!draftId) throw new Error('Blind drop did not persist a question');
        const crop = await fetch(`${endpoint}/${id}/diagram/${draftId}`);
        expect(crop.headers.get('content-type')).toBe('image/png');
        const png = Buffer.from(await crop.arrayBuffer());
        expect(await sharp(png).metadata()).toMatchObject(size);
        const revision = metadata.revision;
        const confirm = (data: object) => fetch(`${origin}/api/materials/${id}/confirm-drafts`, { method: 'POST', ...jsonBody({
          expectedIntakeRev: revision, ...data,
        }) });
        const bundle = await (await fetch(`${origin}/api/materials/${id}/question-cards`)).json();
        expect(bundle).toHaveProperty('materialRev');
        if (typeof bundle !== 'object' || !bundle || !('materialRev' in bundle) || typeof bundle.materialRev !== 'number')
          throw new Error('Question cards did not return a material revision');
        const bank = await confirm({ mode: 'bank', requestId: `bank-${id}`, confirmedByLearner: true, purpose: 'storage',
          expectedMaterialRev: bundle.materialRev, items: [{ draftId, title: '接点', stem: '标出接点' }] });
        expect(bank.status).toBe(201);
        const saved = await bank.json();
        if (typeof saved !== 'object' || !saved || !('questionIds' in saved) || !Array.isArray(saved.questionIds)) throw new Error('Bank receipt is invalid');
        const [qid] = saved.questionIds;
        if (typeof qid !== 'string') throw new Error('Bank did not return a question ID');
        const bankImage = `/api/iqdb/questions/${qid}/image?rev=1&blockId=diagram`;
        expect((await fetch(studio.origin + bankImage)).status).toBe(404);
        const taught = await iqdb.setTeaching(qid, { requestId: `teach-${id}`, expectedRev: 1, allowed: true });
        const grantedImage = bankImage.replace('rev=1', `rev=${taught.rev}`);
        expect(Buffer.from(await (await fetch(studio.origin + grantedImage)).arrayBuffer())).toEqual(png);
        const practice = await confirm({ mode: 'workbook', requestId: `practice-${id}`, items: [draftId] });
        expect(practice.status).toBe(201);
        const created = await practice.json();
        if (typeof created !== 'object' || !created || !('paperId' in created) || typeof created.paperId !== 'string')
          throw new Error('Practice receipt is invalid');
        const { paperId } = created;
        const detail = await workbook.get(paperId);
        expect(detail.questions).toMatchObject([{ blocks: [{ kind: 'image', workbook: { id: paperId, rev: 1, itemId: 'q1' } }] }]);
        const workbookImage = `/api/iqdb/questions/${paperId}/image?rev=1&itemId=q1`;
        expect(Buffer.from(await (await fetch(studio.origin + workbookImage)).arrayBuffer())).toEqual(png);
        const print = (paperId: string) => fetch(`${studio.origin}/api/papers/export-pdf`, { method: 'POST', ...jsonBody({ paperId }) });
        const pdf = await print(paperId);
        expect(pdf.status, pdf.ok ? '' : await pdf.text()).toBe(200);
        expect(Buffer.from(await pdf.arrayBuffer()).includes('/Subtype /Image')).toBe(true);
        expect(await papers.pdfImage({ question: { id: qid, rev: taught.rev }, blockId: 'diagram' })).toEqual(png);
        expect((await print(qid)).status).toBe(409); // The draft has no verified reference answer.
        expect((await fetch(`${origin}/api/materials/${id}/erasure`, { method: 'POST', ...jsonBody({ requestId: `erase-${id}`,
          expectedRev: revision, confirmation: 'permanently-delete-original' }) })).status).toBe(200);
        expect((await print(paperId)).ok).toBe(false);
        expect(await Promise.all([fetch(`${endpoint}/${id}/diagram/${draftId}`), fetch(studio.origin + grantedImage),
          fetch(studio.origin + workbookImage)].map(async resp => (await resp).status))).toEqual([404, 404, 404]);
      }
    } finally {
      await Promise.all([closeServer(server), model.close(), studio.close()]);
      config.close();
    }
  }, { postgres: false }));
