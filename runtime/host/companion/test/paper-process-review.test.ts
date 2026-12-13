import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { digest } from '../../../../executors/document-extraction/original.ts';
import { extractIntakePaperProcess } from '../../../../executors/document-extraction/paper-process-vision.ts';
import { createCommandReadContext, factId, readFactRevHistory, type Revision } from '@mangekyo/kernel/host-api';
import type { FactWrite } from '@mangekyo/kernel';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { openPaperRun } from '@mangekyo/module-capture/views/paper-answers';
import { paperReturnCaptureInput, paperRunType } from '@mangekyo/module-capture/views/paper';
import { paperProcessDecoders } from '@mangekyo/module-capture/views/paper-process-decode';
import type { PaperProcessPage } from '@mangekyo/module-capture/views/paper-process';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { intakeWriteTargets } from '../../core/intake.ts';
import { intakeIdFor } from '../../core/intake-lifecycle.ts';
import { openCapturePapers } from '../../classroom-workbook/capture-papers.ts';
import { startMockServer } from './fixtures/studio-http.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';

const id = (name: string) => factId(stableId('man13-review', name));
const at = '2026-12-01T12:00:00.000Z';

it('unblocks the same handwriting with an optional reading and excludes later issued runs past the history window', { timeout: 25_000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    const [activity, capture] = await loadStudioTestModules('activity', 'capture');
    const { send } = studioTestCommands(db, [activity, capture], 'man13-review', 'storage');
    const papers = openCapturePapers(db, capture, activity, createStudioCommandHooks());
    const questions = [1, 2, 3, 4, 5];
    const paper = id('workbook');
    await send('activity.saveWorkbookPaper', 'workbook', { id: paper, data: { title: '手写验收', materialId: null, savedAt: at,
      questions: questions.map(i => ({ id: `q${i}`, kind: 'numeric', prompt: `${i} + 1 = ?`, answer: i + 1, tolerance: 0, unit: null })),
    } });
    const issued = await send('capture.issuePaper', 'issue', { source: { id: paper, rev: 1 }, epoch: '0', layout: { lines: 60, columns: 80 } });
    const receipt = issued.wrote[0];
    if (!receipt) throw new Error('Fixture workbook was not issued.');
    const issuanceId = receipt.id;
    const requireImage = createRequire(new URL('../../../../executors/document-extraction/package.json', import.meta.url));
    const sharp: (bytes: Buffer) => { png(): { toBuffer(): Promise<Buffer> } } = requireImage('sharp');
    const strokes = questions.map(i => `<path transform="translate(25 ${65 * (i - 1) + 10})"
      d="M1 13 Q8 0 18 5 Q22 11 6 20 L23 21 M31 22 L34 6 L48 6 M35 12 Q51 8 49 17 Q43 25 33 21
      M0 30 L270 31 M5 39 L245 40 M4 48 L260 49"/>`).join('');
    const bytes = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="400" height="325">
      <rect width="400" height="325" fill="white"/><g fill="none" stroke="#222" stroke-width="3">${strokes}</g></svg>`)).png().toBuffer();
    const original = { name: 'same-handwriting.png', mediaType: 'image/png', size: bytes.length, sha256: digest(bytes) };
    // Both providers replay observations from these same five handwritten regions.
    const blocks = questions.map((i, row) => ({ id: `ink-${i}`, parentId: null, body: {
      kind: 'capture', status: 'unknown', layer: 'handwriting', candidates: ['2', '5'], itemId: `q${i}`, slotId: 'answer',
      crop_ref: { original: 0, page: 1, bbox: [0.05, row / 5, 0.8, (row + 1) / 5] },
    } }));
    const collect = async (name: string, process?: PaperProcessPage) => {
      const source = id(name), runId = id(`${name}-run`);
      const assignment = { issuanceId, page: 1, original: 0, retryId: runId };
      const payload = paperReturnCaptureInput(source, assignment, original, '手写原件', at, 'teaching', process);
      await send('capture.ingest', name, {
        ...payload, envelope: { ...payload.envelope, unit: { ...payload.envelope.unit, blocks } },
      });
      await send('capture.collectPaper', `${name}-collect`, { ...assignment, source: { id: source, rev: 1 } });
      return { issuanceId, runId };
    };
    const legacy = await collect('legacy');
    const previous = await db.snapshot({ learner: studioLearner }, tx => openPaperRun(createCommandReadContext(tx, 'storage'), legacy));
    expect(previous.items.map(item => item.status)).toEqual(questions.map(() => 'waiting'));
    expect(previous.items.map(item => item.answers[0])).toMatchObject(questions.map(() => ({
      witness: { originalSha256: original.sha256 }, value: { status: 'waiting', region: { clarification: 'pending' } },
    })));
    const legacyForced = previous.items.filter(item => item.status === 'waiting').length;
    const model = await startMockServer((_req, res, body) => {
      const result = body.includes('第一阶段') ? { items: questions.map((index, row) => ({
        index, number: String(index), result: 'incorrect', bbox: [0, row * 200, 1000, (row + 1) * 200],
      })) } : { steps: [{ text: '2', ink: 'student', bbox: [50, 50, 150, 400], trace: 'ambiguous',
        alternatives: ['2', '5'], changesConclusion: body.includes('第 2 题'), downstreamResolves: !body.includes('第 2 题') }], audits: [] };
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] }));
    });
    let process;
    try {
      process = await extractIntakePaperProcess({ ...original, bytes }, { page: 1, allowedIndices: questions,
        visionConfig: { baseUrl: model.origin, model: 'vision-strong' }, decode: paperProcessDecoders });
    } finally {
      await model.close();
    }
    if (!process) throw new Error('Paper fixture did not produce a review.');
    const current = await collect('capture', process);
    const ready = await papers.review(current);
    expect(ready.pages).toMatchObject([{ state: 'ready', assessment: {
      independence: 'unknown', competence_evidence: [],
      clarification: [{ state: 'optional', alternatives: ['2', '5'], evidenceCropRef: { sha256: original.sha256 } }],
    } }]);
    const recorded = await papers.recordReview({ ...current, revision: ready.revision, review: { realExam: true, choices: {} } });
    expect(recorded.postmortem).toMatchObject({ complete: true });
    // A completed review with empty choices proves it required no manual answers.
    const newForced = Object.keys(recorded.review.choices).length;
    expect({ legacyForced, newForced, reduction: (legacyForced - newForced) / legacyForced }).toEqual({
      legacyForced: 5, newForced: 0, reduction: 1,
    });

    const reading = recorded.pages[0]?.assessment.clarification[0];
    if (!reading) throw new Error('缺少模糊读法');
    await papers.recordReview({ ...current, revision: recorded.revision, review: { realExam: true, choices: { [reading.id]: 'second' } } });
    const [saved] = await db.snapshot({ learner: studioLearner }, tx =>
      readFactRevHistory(tx, { factIds: [current.runId], order: 'rev_desc', limit: 1 }));
    expect(saved).toMatchObject({ sticky: true, correctsRev: recorded.revision });
    const reloaded = (await papers.review(current)).pages[0]?.assessment;
    expect(reloaded?.clarification).toMatchObject([{ state: 'second' }]);
    expect(reloaded?.steps.find(s => s.id === reading.id)).toMatchObject({ text: '5', ekfWeight: 0 });

    const step = process.questions[0]?.steps[0];
    if (!step) throw new Error('Paper fixture has no refined steps.');
    await collect('later', { ...process, questions: [{ index: 1, number: '1', audits: [],
      steps: [{ ...step, trace: 'clear', execution_slip_type: 'copied_symbol' }],
    }] });
    await factWriter(db, { learner: studioLearner, purpose: 'teaching' })(Array.from({ length: 99 }, (_, i): FactWrite => ({
      kind: 'create', id: id(`issued-filler-${i}`), factType: paperRunType, purpose: ['teaching'], data: { issuanceId, pages: [] },
    })), 13);
    expect((await papers.review(current)).execution_fingerprint.counts).toEqual([]);
  }, { postgres: false }));

it('uses only prior intake documents with readable material and skips history when the anchor is absent', { timeout: 20_000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    const [activity, capture, content] = await loadStudioTestModules('activity', 'capture', 'content');
    const { send } = studioTestCommands(db, [activity, capture, content], 'man13-intake-history', 'storage', { crossModuleWrites: intakeWriteTargets });
    const write = factWriter(db, { learner: studioLearner, purpose: 'storage' });
    const papers = openCapturePapers(db, capture, activity, createStudioCommandHooks());
    const sha256 = 'd'.repeat(64);
    const intake = async (key: string, slip?: 'copied_symbol' | 'missed_negation') => {
      const materialId = id(key);
      const page: PaperProcessPage = { page: 1, sha256, width: 100, height: 100, state: 'ready', questions: [{
        index: 1, number: '1', audits: [], steps: [{
          text: '3', ink: 'student', trace: 'clear', evidenceCropRef: { sha256, page: 1, bbox: [5, 5, 50, 50] },
          changesConclusion: false, downstreamResolves: true, ...(slip ? { execution_slip_type: slip } : {}),
        }],
      }] };
      await send('activity.captureIntake', key, { materialId, intakeId: intakeIdFor(materialId), title: '手写卷',
        purposePreset: 'learning', requestedExtraction: 'vision_llm',
        original: { name: 'capture.png', mediaType: 'image/png', size: 32, sha256 },
        extraction: { status: 'ok', method: 'vision_llm', text: '1+2', error: null, warnings: [], pages: 1,
          truncated: false, characterCount: 3, paperProcess: [page] },
      });
      return materialId;
    };
    await intake('authorized-older', 'missed_negation');
    const denied = await intake('denied-older', 'copied_symbol');
    const current = await intake('intake-current');
    await write([{ kind: 'set_purpose', id: denied, expectedRev: 1 as Revision, purpose: ['teaching'] }], 14);
    expect((await papers.intakeReview(current)).execution_fingerprint.counts)
      .toEqual([{ type: 'missed_negation', papers: 1, check: '圈出题干里的否定词' }]);

    await intake('future', 'copied_symbol');
    await write(Array.from({ length: 99 }, (_, i): FactWrite => ({ kind: 'create', id: id(`intake-filler-${i}`),
      factType: intakeFactType, purpose: ['teaching'], data: {},
    })), 15);
    expect((await papers.intakeReview(current)).execution_fingerprint.counts).toEqual([]);
  }, { postgres: false }));
