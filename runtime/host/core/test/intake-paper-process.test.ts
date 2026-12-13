import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { acknowledgeStartedWork, relayPending, type WorkRef } from '../../../../kernel/src/work/index.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { closeServer, freePort, jsonBody, listenLoopback, startMockServer, uploadForm } from '../../companion/test/fixtures/studio-http.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { openCapturePapers } from '../../classroom-workbook/capture-papers.ts';
import { paperProcessReviewRoutePack } from '../../classroom-workbook/capture-papers.ts';
import { createStudioCommandHooks } from '../command-hooks.ts';
import { createHostCoreHttp } from '../../companion/http.ts';
import { studioLearner } from '../identity.ts';
import { openVisionIntakeWork } from '../intake-vision.ts';
import { visionIntakeRoute } from '../intake-vision.ts';
import { handleIntakeRequest, openIntake } from '../intake.ts';

type Review = Awaited<ReturnType<ReturnType<typeof openCapturePapers>['intakeReview']>>;

it('publishes a full captured-paper review, resolves the original crop, and keeps optional choices across reload', { timeout: 20_000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    const config = openStudioTestConfig('mangekyo-paper-process-', {}, { intake: true });
    const [capture, content, activity] = await loadStudioTestModules('capture', 'content', 'activity');
    const intake = openIntake(db, capture, content);
    const papers = openCapturePapers(db, capture, activity, createStudioCommandHooks());
    const port = await freePort();
    const server = createHostCoreHttp({ port, routePacks: [paperProcessReviewRoutePack(papers)],
      beforeRoutes: (req, res, path, method) => handleIntakeRequest(intake, req, res, path, method, papers) });
    const api = `http://127.0.0.1:${await listenLoopback(server, port)}`;
    const ocr = { questions: [1, 2, 3, 4].map(index => ({
      number: String(index), questionType: 'calculation', stem: `${index} + 1`,
      studentAnswer: index <= 2 ? { status: 'present', text: '5' } : { status: 'absent' },
      redInk: { verdict: index <= 2 ? 'wrong' : 'none' },
    })) };
    const layout = { items: Array.from({ length: 125 }, (_, i) => i + 1).map(index => ({
      index, number: String(index), result: index <= 2 ? 'incorrect' : index >= 124 ? 'blank' : 'correct',
      bbox: index <= 2 ? [0, (index - 1) * 250, 1000, index * 250] : [0, 500, 1000, 1000],
      ...(index <= 2 ? { observedLoss: { kind: 'quick_recovery', quote: '-2', points: 2,
        bbox: index === 1 ? [235, 32, 400, 190] : [235, 292, 400, 440] } } : {}),
    })) };
    let sends = 0;
    const model = await startMockServer((_req, res, raw) => {
      sends++;
      const result = raw.includes('高清答题区') ? {
        steps: [{ text: '5', ink: 'student', bbox: [100, 100, 350, 400],
          ...(raw.includes('第 2 题') ? { trace: 'ambiguous', changesConclusion: true, downstreamResolves: false, alternatives: ['5', '6'] }
            : { trace: 'clear', execution_slip_type: 'copied_symbol',
              redCorrectionAlignment: { status: 'answer_only', note: '红笔只写了结果' } }) }],
        audits: [{ kind: 'anchor', step: 0 }],
      } : { ...ocr, ...layout };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ model: 'vision-strong', choices: [{ message: { content: JSON.stringify(result) } }] }));
    });
    try {
      const requireImage = createRequire(new URL('../../../../executors/document-extraction/package.json', import.meta.url));
      const sharp: (bytes: Buffer) => { png(): { toBuffer(): Promise<Buffer> }; metadata(): Promise<unknown> } = requireImage('sharp');
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="240"><rect width="400" height="240" fill="white"/>
        ${Array.from({ length: 22 }, (_, index) => `<rect x="34" y="${10 + index * 10}" width="270" height="3"/>`).join('')}
        <path d="M100 23h10 M115 16h12v6l-12 9h12" stroke="#dc120a" stroke-width="3" fill="none"/></svg>`;
      const bytes = new Uint8Array(await sharp(Buffer.from(svg)).png().toBuffer());
      const uploaded = await fetch(api + '/api/intake', { method: 'POST', body: uploadForm({
        requestId: 'man13-capture', deletionWatermark: '0', purposePreset: 'learning', extraction: 'vision_llm',
      }, [{ filename: 'exam.png', content: bytes, mediaType: 'image/png' }]) });
      expect(uploaded.status).toBe(202);
      const { id }: { id: string } = JSON.parse(await uploaded.text());
      let work: WorkRef | undefined;
      await relayPending(db, async (_, intent) => {
        work = await acknowledgeStartedWork(db, intent, visionIntakeRoute) ?? undefined;
      }, visionIntakeRoute);
      if (!work) throw new Error('missing vision work');
      await openVisionIntakeWork(db, intake, {
        resolveVisionConfig: () => ({ baseUrl: model.origin, model: 'vision-strong' }),
      }).execute(work);
      expect(sends).toBe(3);
      const blurred = await fetch(api + '/api/intake', { method: 'POST', body: uploadForm({
        requestId: 'man13-blurred', deletionWatermark: '0', purposePreset: 'learning',
      }, [{ filename: 'blank.png', content: new Uint8Array(await sharp(Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="240"><rect width="400" height="240" fill="white"/></svg>',
      )).png().toBuffer()), mediaType: 'image/png' }]) });
      expect(blurred.status).toBe(202);
      const blank = await blurred.json();
      if (typeof blank !== 'object' || !blank || !('id' in blank) || typeof blank.id !== 'string') throw new Error('Blurred receipt is invalid');
      work = undefined;
      await relayPending(db, async (_, intent) => { work = await acknowledgeStartedWork(db, intent, visionIntakeRoute) ?? undefined; }, visionIntakeRoute);
      if (!work) throw new Error('missing blurred vision work');
      await openVisionIntakeWork(db, intake, { resolveVisionConfig: () => ({ baseUrl: model.origin, model: 'vision-strong' }),
        fallbackExtractLocal: async () => ({ status: 'failed', method: 'vision', text: '', error: '无可读文字', warnings: [],
          pages: null, truncated: false, characterCount: 0 }), }).execute(work);
      expect(sends).toBe(3);
      expect((await intake.metadata(blank.id)).extraction.paperProcess).toMatchObject([{ state: 'blurred' }]);
      const path = `${api}/api/materials/${id}/paper-process`;
      const view: Review = JSON.parse(await (await fetch(path)).text());
      const [page] = view.pages;
      expect(page?.assessment.redCorrectionAlignment).toEqual([{
        stepId: page?.assessment.steps[0]?.id, status: 'answer_only', note: '红笔只写了结果',
      }]);
      const firstPass = await fetch(`${path}/image?page=1&layer=ink`);
      const original = await fetch(`${path}/image?page=1`);
      expect(firstPass.status).toBe(200);
      expect(Buffer.from(await original.arrayBuffer())).toEqual(Buffer.from(bytes));
      expect(Buffer.from(await firstPass.arrayBuffer())).not.toEqual(Buffer.from(bytes));
      expect(page?.assessment).toMatchObject({ competence_evidence: [],
        steps: [{ question: 1, track: 'execution', text: '5' }, { question: 2, track: 'unverified_hypothesis' }],
        grader_audit: [{ index: 1, kind: 'anchor' }], clarification: [{ alternatives: ['5', '6'], state: 'optional' }] });
      const stepId = page?.assessment.clarification[0]?.id;
      if (!stepId) throw new Error('missing optional choice');
      const crop = await fetch(`${path}/image?page=1&stepId=${encodeURIComponent(stepId)}`);
      expect(crop.headers.get('content-type')).toBe('image/png');
      expect(await sharp(Buffer.from(await crop.arrayBuffer())).metadata()).toMatchObject({ width: 100, height: 18 });
      const recorded = await fetch(path, { method: 'POST', ...jsonBody({ revision: view.revision,
        review: { realExam: true, choices: { [stepId]: 'insufficient-evidence' }, tailReason: 'no_time' } }) });
      expect(recorded.status).toBe(200);
      const reloaded: Review = JSON.parse(await (await fetch(path)).text());
      expect(reloaded.pages[0]?.assessment.clarification).toMatchObject([{ state: 'insufficient-evidence' }]);
      expect(reloaded.postmortem).toMatchObject({ complete: true, tailItems: [124, 125], tailReason: 'no_time' });
      expect(reloaded.postmortem?.layers.map(entry => entry.points)).toEqual([2, 0, 0, 0]);
    } finally {
      await Promise.all([closeServer(server), model.close()]);
      config.close();
    }
  }, { postgres: false }));
