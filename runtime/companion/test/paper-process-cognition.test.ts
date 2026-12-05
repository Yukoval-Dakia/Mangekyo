import { expect, it } from 'vitest';
import { createPythonDeriverHost } from '../../../executors/python-deriver/host.ts';
import { createAuthorizedFactReader, derivationId, factId, readLearnerClock } from '../../../kernel/src/host-api.ts';
import { factWriter } from '../../../kernel/test/fact-writer.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { closedPosttest, issuePosttestCommand } from '../../../modules/activity/retention-posttest.ts';
import { saveWorkbookPaperCommand, submitWorkbookAttemptCommand, workbookGradingVersion } from '../../../modules/activity/workbook-values.ts';
import { correctIntakeCommand } from '../../../modules/capture/intake-values.ts';
import { paperReturnCaptureInput } from '../../../modules/capture/paper.ts';
import type { PaperProcessPage, PaperProcessStep } from '../../../modules/capture/paper-process.ts';
import { parseStructuredPaperOcr, structuredPaperToDrafts } from '../../../modules/capture/vision-paper-ocr.ts';
import { createStudioCommandHooks } from '../../host-core/command-hooks.ts';
import { createHostCoreHttp } from '../../host-core/http.ts';
import { stableId, studioLearner } from '../../host-core/identity.ts';
import { intakeWriteTargets } from '../../host-core/intake.ts';
import { intakeIdFor } from '../../host-core/intake-lifecycle.ts';
import { openCapturePapers } from '../../classroom-workbook/capture-papers.ts';
import { paperProcessReviewRoutePack } from '../../classroom-workbook/paper-process-review.ts';
import { posttestAttemptFor, posttestIdFor } from '../../research/retention-posttest.ts';
import { studioWorkbookEvidence } from '../../research/retention-workbook.ts';
import { readLearningSdk } from '../learning-sdk.ts';
import { closeServer, freePort, jsonBody, listenLoopback } from './fixtures/studio-http.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';

it('links the issued-paper review to the same authorized event in real cognition@6.1', { timeout: 30_000 }, ({ onTestFinished }) =>
  withLearnerDatabase(studioLearner, async db => {
    const [activity, capture, content] = await loadStudioTestModules('activity', 'capture', 'content');
    const { send } = studioTestCommands(db, [activity, capture, content], 'man13-evidence', 'teaching', { crossModuleWrites: intakeWriteTargets });
    const id = (name: string) => factId(stableId('man13-evidence', name));
    const prompt = '计算 2 + 3';
    const asOf = '2026-12-01T12:03:00.000Z';
    const startedAt = '2026-12-01T12:00:00.000Z';
    const through = '2026-12-01T12:02:00.000Z';
    const question = id('question'), concept = id('concept'), paper = id('sealed');
    const forecast = derivationId(id('forecast'));
    const issue = posttestIdFor(forecast), submission = posttestAttemptFor(issue);
    const use = (ref: string) => ({ id: ref, rev: 1, accessEpoch: '0' });
    await send('activity.saveWorkspaceEntry', 'question', { id: question, basis: [], entry: {
      kind: 'question', title: '求和题', body: prompt, answer: '5', tags: [], links: [],
    } });
    await send('content.createKnowledgeEntity', 'concept', { id: concept, purpose: 'teaching',
      entity: { kind: 'concept', canonicalName: '整数加法', aliases: [], merged_into: null },
      resolution: { decision: 'no-match', reason: '测试概念', candidates: [], sourceUses: [use(question)] },
    });
    await send('content.createKnowledgeEdge', 'edge', { id: id('edge'), purpose: 'teaching', edge: {
      kind: 'targets_concept', scope: 'addition', from: { kind: 'question', sourceUse: use(question) },
      to: { kind: 'concept', sourceUse: use(concept) }, sourceUses: [use(question), use(concept)],
    } });
    const materialId = id('photo'), sha256 = 'b'.repeat(64);
    const clean: PaperProcessStep = {
      ink: 'student', trace: 'clear', text: '5', changesConclusion: false, downstreamResolves: true,
      evidenceCropRef: { page: 1, sha256, bbox: [10, 10, 20, 20] },
    };
    const nonCompetence = [{ ...clean, ink: 'red' }, { ...clean, trace: 'altered' },
      { ...clean, execution_slip_type: 'copied_symbol' }] satisfies PaperProcessStep[];
    const page: PaperProcessPage = { page: 1, sha256, width: 100, height: 100, state: 'ready',
      items: [1, 2, 3, 4].map(index => ({ index, number: String(index), bbox: [0, 0, 40, 40], result: index > 2 ? 'blank' : 'incorrect' })),
      questions: [{ index: 1, number: '1', steps: [clean], audits: [] },
        { index: 2, number: '2', steps: nonCompetence, audits: [] }],
    };
    const drafts = structuredPaperToDrafts(parseStructuredPaperOcr({ questions: [{
      number: '1', questionType: 'calculation', stem: prompt, studentAnswer: { status: 'unclear' },
    }] }));
    const draft = drafts.questions[0];
    if (!draft) throw new Error('Missing OCR draft for manual correction.');
    await send('activity.captureIntake', 'photo', { materialId, intakeId: intakeIdFor(materialId), title: '回收纸卷',
      purposePreset: 'learning', requestedExtraction: 'vision_llm',
      original: { name: 'paper.png', mediaType: 'image/png', size: 16, sha256 },
      extraction: { status: 'ok', method: 'vision_llm', text: prompt, error: null, warnings: [], pages: 1,
        truncated: false, characterCount: prompt.length, paperProcess: [page], drafts },
    }, 'storage');
    const capturePaper = openCapturePapers(db, capture, activity, createStudioCommandHooks());
    const review = await capturePaper.intakeReview(materialId);
    expect(review.pages[0]?.assessment).toMatchObject({ independence: 'unknown', competence_evidence: [],
      steps: [1, 2, 2, 2].map(question => ({ question, ekfWeight: 0 })),
    });
    const readSlice = (denied?: string) => db.snapshot({ learner: studioLearner }, async tx =>
      readLearningSdk(tx, { method: 'evidence_slice', args: {} }, {
        maySend: fact => fact.ref.id !== denied, known: value => value === denied,
        turn: id('turn'), track() {}, trackRetention() {}, trackNegative() {},
      }, asOf, await readLearnerClock(tx)));
    const empty = await readSlice();
    expect(empty).toMatchObject({ value: { events: [] } });
    await send(correctIntakeCommand, 'edit', { materialId, intakeId: intakeIdFor(materialId),
      expectedRev: review.revision, draftId: draft.draftId, text: '5' }, 'storage');
    const corrected = await capturePaper.intakeReview(materialId);
    const timed = await capturePaper.recordIntakeReview(materialId, {
      revision: corrected.revision, review: { realExam: true, choices: {}, tailReason: 'no_time' },
    });
    expect(timed.postmortem).toMatchObject({ tailItems: [3, 4], tailReason: 'no_time' });
    expect(await readSlice()).toMatchObject({ value: { events: [] } });

    await send(saveWorkbookPaperCommand, 'save', { id: paper, condition: closedPosttest, data: {
      title: '无帮助的冻结题', materialId: null, savedAt: startedAt,
      questions: [{ id: 'q1', kind: 'numeric', prompt, answer: 5, tolerance: 0, unit: null, explanation: null,
        sourceQuestionRef: { id: question, rev: 1 } }],
    } });
    const issuePosttest = (key: string, released: typeof issue, forecastId: typeof forecast) => send(issuePosttestCommand, key, { id: released, data: {
      condition: closedPosttest, gradingVersion: workbookGradingVersion,
      forecastId, forecastKey: id(`${key}-forecast-key`), effectiveTick: '0',
      paper: { id: paper, rev: 1 }, paperEpoch: '0', itemId: 'q1', startedAt, through,
    } });
    await issuePosttest('issue', issue, forecast);
    const printAndCollect = async (key: string, released: typeof issue) => {
      const { issuanceId } = await capturePaper.issue({ source: { id: released, rev: 1 }, epoch: '0',
        layout: { lines: 60, columns: 80 } });
      const source = id(key);
      const assignment = { issuanceId, page: 1, original: 0 };
      const process: PaperProcessPage = { ...page, items: page.items?.slice(0, 1) ?? [], questions: [
        { index: 1, number: '1', audits: [], steps: [clean, ...nonCompetence, {
          ...clean, trace: 'ambiguous', alternatives: ['5', '6'], changesConclusion: true, downstreamResolves: false,
        }] },
      ] };
      await send('capture.ingest', key, paperReturnCaptureInput(source, assignment,
        { name: 'paper.png', mediaType: 'image/png', size: 16, sha256 }, '纸卷原件', startedAt, 'teaching', process), 'storage');
      await capturePaper.collect({ ...assignment, source: { id: source, rev: 1 } });
      return issuanceId;
    };
    const printed = await printAndCollect('issued-photo', issue);
    const port = await freePort();
    const server = createHostCoreHttp({ port, routePacks: [paperProcessReviewRoutePack(capturePaper)] });
    await listenLoopback(server, port);
    onTestFinished(() => closeServer(server));
    const reviewUrl = (issuanceId: string) => `http://127.0.0.1:${port}/api/capture/papers/${issuanceId}/process`;
    const issuedReview = async (issuanceId: string, init?: RequestInit): Promise<Awaited<ReturnType<typeof capturePaper.review>>> => {
      const response = await fetch(reviewUrl(issuanceId), init);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      return JSON.parse(await response.text());
    };
    const before = await issuedReview(printed);
    const [beforePage] = before.pages;
    const choice = beforePage?.assessment.clarification[0];
    expect(beforePage?.assessment.competence_evidence).toEqual([]);
    if (!choice) throw new Error('Missing handwriting choice.');
    const selfReported = await issuedReview(printed, { method: 'POST', ...jsonBody({
      revision: before.revision, review: { realExam: false, choices: { [choice.id]: 'first' } },
    }) });
    expect(selfReported.pages[0]?.assessment.competence_evidence).toEqual([]);
    const submit = (at: string, key: string) => send(submitWorkbookAttemptCommand, key, {
      id: submission, condition: closedPosttest, data: { paperId: issue, requestId: `man13-submission-${key}`, submittedAt: at, answers: { q1: '5' } },
    });
    await expect(submit(asOf, 'late')).rejects.toThrow('交卷已超出后测窗口');
    expect(await readSlice()).toMatchObject({ value: { events: [] } });
    await submit('2026-12-01T12:01:00.000Z', 'on-time');

    const linked = (await issuedReview(printed)).pages[0]?.assessment;
    const evidence = await db.snapshot({ learner: studioLearner }, async tx => {
      const maySend = (fact: { ref: { learner: string } }) => fact.ref.learner === studioLearner;
      const read = createAuthorizedFactReader(tx, 'teaching', maySend);
      const reader = studioWorkbookEvidence('teaching', maySend);
      const opened = await reader.openRetentionTarget(tx, read, paper, 'q1');
      return reader.readWorkbookEvidence(tx, read, opened, submission);
    });
    expect(evidence.observation).toMatchObject({ helpLevel: 'independent', exposure: { kind: 'independent' }, result: 'correct' });
    const observed = await readSlice();
    const ref = `${submission}#q1`;
    expect(linked).toMatchObject({ independence: 'unknown', competence_evidence: [{
      itemId: 'q1', question: 1, eventRef: ref, methodVersion: 'cognition@6.1', submission: { id: submission, rev: 1 },
    }], steps: Array.from({ length: 5 }, () => ({ ekfWeight: 0 })) });
    const saved = await issuedReview(printed, { method: 'POST', ...jsonBody({
      revision: selfReported.revision, review: { realExam: false, choices: { [choice.id]: 'second' } },
    }) });
    expect(saved.pages[0]?.assessment.competence_evidence).toEqual(linked?.competence_evidence);
    expect(observed).toMatchObject({ value: { events: [{
      ref, fact_ref: { id: submission, rev: 1 }, concept_ids: [concept], help_level: 'independent', outcome: 'correct',
    }] } });
    expect(await readSlice(submission)).toMatchObject({ code: 'access_revoked' });
    expect(await readSlice(question)).toMatchObject({ code: 'not_found' });
    if (!('value' in empty) || !('value' in observed)) throw new Error('Expected authorized evidence slices.');

    const python = createPythonDeriverHost();
    try {
      const derive = (slice: unknown) => python.derive('learner/cognition@6.1', slice, { priorBundle: 'builtin' });
      expect(await derive(empty.value)).toMatchObject({ kind: 'ok', outcome: { kind: 'value', value: { state_vector: [] } } });
      expect(await derive(observed.value)).toMatchObject({ kind: 'ok', outcome: { kind: 'value', value: {
        method_version: 'cognition@6.1',
        state_vector: [{ concept_id: concept, state: 'known', evidence_refs: [{ ref, rev: 1 }] }],
      } } });
      const anotherForecast = derivationId(id('another-forecast'));
      const anotherIssue = posttestIdFor(anotherForecast);
      await issuePosttest('another-issue', anotherIssue, anotherForecast);
      const otherPrint = await printAndCollect('another-photo', anotherIssue);
      expect((await issuedReview(otherPrint)).pages[0]?.assessment.competence_evidence).toEqual([]);
      await factWriter(db, { learner: studioLearner, purpose: 'storage' })([{
        kind: 'set_purpose', id: submission, expectedRev: evidence.observation.submission.rev, purpose: ['storage'],
      }], 16);
      expect((await issuedReview(printed)).pages[0]?.assessment.competence_evidence).toEqual([]);
      expect(await readSlice()).toMatchObject({ value: { events: [] } });
    } finally {
      await python.close();
    }
  }, { postgres: Boolean(testDatabaseUrl) }));
