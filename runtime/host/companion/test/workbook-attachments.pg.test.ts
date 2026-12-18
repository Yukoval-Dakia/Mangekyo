import { aroundAll, describe, expect, it } from 'vitest';
import { commandId, parseManifest, readLearnerClock, revalidateManifest } from '@mangekyo/kernel/host-api';
import { acknowledgeStartedWork, finishWork, readWork, relayPending, type WorkRef } from '../../../../kernel/src/work/index.ts';
import { factId, type Revision } from '../../../../kernel/src/declarations/ids.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import type { WorkbookAttachmentEvidence } from '@mangekyo/module-activity/views/workbook-attachments';
import { workbookTextEvaluator } from '@mangekyo/module-activity/views/workbook-assessment-values';
import { workbookDraft } from '@mangekyo/module-activity/views/workbook-values';
import { mutateFactAccess, seedStudioFact } from './fixtures/studio-pg.ts';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { companionProfile, readCompanionInventory } from '../../knowledge/companion-inventory.ts';
import { misconceptionWitnesses, readMisconceptions } from '../../knowledge/misconceptions.ts';
import type { WorkspaceAssessmentBasis } from '../../knowledge/workspace-read.ts';
import { workspaceInput } from '@mangekyo/module-activity/views/workspace-entry-values';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { openIntake } from '../../core/intake.ts';
import { openResearch } from '../../research/research.ts';
import { saveLearnerSettings } from '../../core/settings.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { openWorkbookAssessment, prepareWorkbookRelease, workbookAssessmentSlot } from '../../classroom-workbook/workbook-assessment.ts';
import { loadStudioTestModules } from './modules.ts';
import { startMockServer, startStudioHttp, studioJsonApi, uploadForm } from './fixtures/studio-http.ts';
import { openStudioTestConfig } from './fixtures/studio-config.ts';

const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0]);
const webpBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x45, 0x50, 0x50, 0x56, 0x50, 0x38, 0x20]);

describe.skipIf(!testDatabaseUrl)('workbook question photo attachments (PG + Studio HTTP)', () => {
  let db: Parameters<typeof openWorkbook>[0], origin: string, config: ReturnType<typeof openStudioTestConfig>;
  let research: ReturnType<typeof openResearch>, assessment: ReturnType<typeof openWorkbookAssessment>;
  let workbook: ReturnType<typeof openWorkbook>, activityModule: Parameters<typeof openWorkbook>[1];
  let api: ReturnType<typeof studioJsonApi<Record<string, unknown>>>;
  let earned = 5;
  const seenResearch: { attachments?: WorkbookAttachmentEvidence[] }[] = [], seenGrading: (readonly WorkbookAttachmentEvidence[] | undefined)[] = [];
  const releaseRef = { id: factId(stableId('workbook-paper', 'paper-attach-001')), rev: 1 as Revision };
  const concept = factId(stableId('photo-concept'));
  const paperDraft = { requestId: 'paper-attach-001', title: '单题拍照综合卷', questions: [
    { kind: 'numeric' as const, prompt: '求 6 × 7', answer: 42, tolerance: 0, conceptIds: [concept] },
    { kind: 'rubric' as const, prompt: '写推导', rubric: '写出关键步', conceptIds: [concept] },
  ] };
  const constraints = { moduleScope: '力学', requiredActor: '小球',
    criterionRef: { steps: { paragraphId: 'p1', charSpan: [1, 3] } }, paragraphs: { p1: '写推导' } };
  const rawRelease = { items: [{ itemId: 'q2', promptRef: releaseRef, slots: [{ slotId: 'main', schemaVersion: '1', fields: [{ path: '', kind: 'attachment' as const }] }], criteria: [{ criterionId: 'steps', inputs: [{ slotId: 'main', path: '' }], evaluator: workbookTextEvaluator, maximum: 5, source: { kind: 'product-rubric' as const, ref: releaseRef, path: '/questions/1/rubric' }, missingEvidence: 'insufficient-evidence' as const, parameters: { routeId: 'vision-route-v1', ...constraints } }] }] };
  const frozenItem = prepareWorkbookRelease(rawRelease, releaseRef.id, workbookDraft(paperDraft)).items[0]!;
  const ref = (tail: string) => ({ id: factId('01ARZ3NDEKTSV4RRFFQ69G5F' + tail), rev: 1 as Revision });
  const sampleRef = ref('20'), submissionRef = ref('21'), witnessRef = ref('22'), receiptRef = ref('23');
  const sampleOutcome = { releaseRef, submissionRef, outcomes: [{ itemId: 'q2', criterionId: 'steps', state: 'scored', earned: 5, evidence: [{ slotId: 'main', path: '' }] }] };

  aroundAll(run => withLearnerDatabase(studioLearner, async database => {
    db = database; config = openStudioTestConfig('mangekyo-wb-attach-', {}, { intake: true });
    const llm = await startMockServer((req, res, raw) => {
      if (req.method !== 'POST') { res.writeHead(200).end(); return; }
      const payload = JSON.parse((JSON.parse(raw) as { messages: { content: string }[] }).messages[1]!.content) as { source?: { attachments?: WorkbookAttachmentEvidence[] } };
      if (payload.source) seenResearch.push(payload.source);
      res.writeHead(200, { 'content-type': 'application/json', 'x-actual-usd-micros': '1000' });
      res.end(JSON.stringify({ model: 'test-vision', choices: [{ message: { content: JSON.stringify({ title: '单题图证复习', steps: ['对照手写过程检查关键一步。'] }) } }] }));
    });
    await saveLearnerSettings(db, { baseUrl: `${llm.origin}/v1`, apiKey: 'test-key', model: 'test-vision', protocol: 'openai' });
    const [activity, capture, content, companion] = await loadStudioTestModules('activity', 'capture', 'content', 'companion');
    activityModule = activity;
    research = openResearch(db, activity, companion);
    assessment = openWorkbookAssessment(db, {
      readVerifiedEvidence: target => target.releaseRef.id === releaseRef.id && target.itemId === 'q2' ? {
        witness: { ref: witnessRef, origin: 'independent-solution', releaseRef, frozenItem, requiredSampleRefs: [sampleRef], requiredCoverage: [{ kind: 'normal', criterionId: 'steps', sampleRef }, { kind: 'partial', criterionId: 'steps', sampleRef, applies: false }, { kind: 'negative', criterionId: 'steps', sampleRef, applies: false }] },
        samples: [{ sample: { sampleRef, expected: sampleOutcome, submission: { releaseRef, submissionRef, answers: [{ itemId: 'q2', slotId: 'main', path: '', schemaVersion: '1', value: { kind: 'attachment', ref: ref('24') } }] } }, run: { state: 'completed', witnessRef, sampleRef, receiptRef, evaluators: [{ criterionId: 'steps', evaluator: workbookTextEvaluator }], actual: sampleOutcome } }],
      } : null,
      resolveAssessmentRoute: async routeId => routeId === 'vision-route-v1' ? { id: routeId, reserve: async () => true, score: async input => {
        expect(input).toMatchObject(constraints);
        seenGrading.push(input.attachments);
        return { state: 'scored', earned, feedback: '手写推导已评。', quote: '关键步骤正确', reportedModel: 'vision-v1' };
      } } : null,
    });
    workbook = openWorkbook(db, activity, { capture, assessment, onResearchFactsChanged: research.workbookChanged });
    const studio = await startStudioHttp(db, { workbook, intake: openIntake(db, capture, content), research });
    origin = studio.origin; api = studioJsonApi<Record<string, unknown>>(origin);
    try { await run(); } finally { await studio.close(); await llm.close(); config.close(); }
  }));

  const upload = async (paperId: string, bytes: Uint8Array, filename: string, mediaType: string, fields: Record<string, string> = {}) => {
    const res = await fetch(`${origin}/api/papers/${paperId}/attachments`, { method: 'POST', body: uploadForm(fields, [{ filename, content: bytes.slice(), mediaType }]) });
    return { status: res.status, json: await res.json() as Record<string, unknown> };
  };
  async function drainWork() {
    for (let round = 0; round < 8; round += 1) {
      const ready: WorkRef[] = [];
      await relayPending(db, async (_, intent) => { const acked = await acknowledgeStartedWork(db, intent); if (acked) ready.push(acked); });
      if (!ready.length) break;
      for (const workRef of ready) {
        const work = await readWork(db, workRef);
        if (work?.slotType === workbookAssessmentSlot) await assessment.execute(workRef);
        else if (work?.slotType === 'companion.researchWake') {
          await finishWork(db, workRef);
          const { rows: [row] } = await db.query<{ ref: string }>(`SELECT r.data->>'coordinatorRef' AS ref FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev) WHERE f.learner_id=$1 AND f.type='companion.researchSettings' AND f.retracted_rev IS NULL`, [studioLearner]);
          if (row?.ref) for (let step = 0; step < 6; step += 1) if ((await research.advance({ coordinatorRef: row.ref }, new AbortController().signal)).status !== 'advanced') break;
        } else await research.execute(workRef);
      }
    }
  }

  it('enforces upload magic, scope once vs inherit, grading/research binding, revocation, erasure, and legacy compatibility', async () => {
    const host = studioHost(db);
    await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, concept, 'content.asset', {
      kind: 'concept', title: concept, blocks: [], basis: [],
    }, ['storage', 'teaching', 'background-research'])));
    const saved = await api('POST', '/api/papers', { ...paperDraft, assessmentRelease: rawRelease });
    expect(saved.status).toBe(201);
    const paperId = saved.body.id as string;
    expect((await upload(paperId, new TextEncoder().encode('%PDF-1.7'), 'fake.png', 'image/png')).status).toBe(415);
    expect((await upload(paperId, pngBytes, 'wrong.jpg', 'image/jpeg')).status).toBe(415);
    expect((await upload(paperId, pngBytes, 'bad.png', 'image/png', { itemId: 'q99' })).status).toBe(400);
    expect((await upload('01ARZ3NDEKTSV4RRFFQ69G5F99', pngBytes, 'miss.png', 'image/png')).status).toBe(404);

    type AttRes = { originalId: string; rev: number; url: string; mimeType: string; scope: string };
    const png = (await upload(paperId, pngBytes, 'q1.png', 'image/png', { itemId: 'q1', requestId: 'req-png-0001' })).json as AttRes;
    expect(png).toMatchObject({ rev: 1, mimeType: 'image/png', scope: 'inherit', url: `/api/materials/${png.originalId}/original` });
    expect((await upload(paperId, pngBytes, 'q1.png', 'image/png', { itemId: 'q1', requestId: 'req-png-0001' })).json).toEqual(png);
    expect((await upload(paperId, jpegBytes, 'q1.jpg', 'image/jpeg', { itemId: 'q1', requestId: 'req-png-0001' })).status).toBe(409);
    const jpeg = (await upload(paperId, jpegBytes, 'q1.jpg', 'image/jpeg', { itemId: 'q1', scope: 'once', requestId: 'req-jpg-0001' })).json as AttRes;
    expect(jpeg).toMatchObject({ rev: 1, mimeType: 'image/jpeg', scope: 'once' });
    const webp = (await upload(paperId, webpBytes, 'q2.webp', 'image/webp', { itemId: 'q2', requestId: 'req-webp-001' })).json as AttRes;
    expect(webp).toMatchObject({ rev: 1, mimeType: 'image/webp', scope: 'inherit' });

    const originalRead = await fetch(origin + png.url);
    expect(originalRead.status).toBe(200);
    expect(originalRead.headers.get('content-type')).toBe('image/png');
    expect(new Uint8Array(await originalRead.arrayBuffer())).toEqual(pngBytes);

    const legacy = await api('POST', `/api/papers/${paperId}/attempts`, { requestId: 'attempt-legacy-1', answers: { q1: '42' } });
    expect(legacy.status).toBe(200);
    expect((legacy.body.attempts as Record<string, unknown>[])[0]).not.toHaveProperty('questionAttachments');
    expect((await api('POST', `/api/papers/${paperId}/attempts`, { requestId: 'attempt-bad-item', answers: { q1: '42' }, questionAttachments: { q2: [{ originalId: png.originalId, rev: 1 }] } })).status).toBe(409);
    // An inherited photo can be readable for teaching; keep its upload revision basis consistent.
    await factWriter(db, { learner: studioLearner, purpose: 'storage' })([{
      kind: 'set_purpose', id: factId(png.originalId), expectedRev: 1 as Revision,
      purpose: ['storage', 'workbook-assessment', 'background-research', 'teaching'],
    }], 1);

    const submitted = await api('POST', `/api/papers/${paperId}/attempts`, {
      requestId: 'attempt-photo-01', answers: { q1: '41', q2: null }, assessmentConsent: 'send-question-answer-rubric',
      questionAttachments: { q1: [{ originalId: png.originalId, rev: 2 }, { originalId: jpeg.originalId, rev: 1 }], q2: [{ originalId: webp.originalId, rev: 1 }] },
    });
    expect(submitted.status).toBe(200);
    const attempt = (submitted.body.attempts as { id: string; requestId: string; questionAttachments?: Record<string, unknown[]> }[]).find(i => i.requestId === 'attempt-photo-01')!;
    expect(attempt.questionAttachments).toEqual({
      q1: [{ originalId: png.originalId, rev: 2, url: png.url, available: true }, { originalId: jpeg.originalId, rev: 1, url: jpeg.url, available: true }],
      q2: [{ originalId: webp.originalId, rev: 1, url: webp.url, available: true }],
    });
    expect((await api('POST', `/api/papers/${paperId}/attempts`, { requestId: 'attempt-reuse-01', answers: { q1: '42' }, questionAttachments: { q1: [{ originalId: jpeg.originalId, rev: 1 }] } })).status).toBe(409);

    await drainWork();
    expect(seenGrading).toEqual([[{ originalId: webp.originalId, rev: 1, url: webp.url, mimeType: 'image/webp' }]]);
    expect((await api('GET', '/api/research/settings')).body).toMatchObject({ enabled: true, revision: 0 });
    await research.reconcile();
    await workbook.setTeaching(paperId, attempt.id, { paperRev: 1, attemptRev: 1, enabled: true });
    const firstPermission = await research.permission(paperId, attempt.id);
    expect(firstPermission).toMatchObject({ teaching: true, allowed: false, revision: 2, paperRev: 2 });
    expect((await api('PUT', `/api/papers/${paperId}/attempts/${attempt.id}/research-permission`, {
      requestId: 'res-perm-001', revision: firstPermission.revision, allowed: true,
    })).status).toBe(200);
    await drainWork();
    const readAttempt = async () => ((await api('GET', `/api/papers/${paperId}`)).body.attempts as { id: string; formalAssessment?: { state: string }; questionAttachments?: Record<string, { originalId: string }[]> }[]).find(i => i.id === attempt.id)!;
    expect((await readAttempt()).formalAssessment).toMatchObject({ state: 'complete', criteria: [
      { itemId: 'q2', materialAnchors: [{ criterionRef: 'steps', paragraphId: 'p1', charSpan: [1, 3], excerpt: '推导' }] },
    ] });
    expect(seenResearch).toHaveLength(1);
    expect(seenResearch[0]?.attachments).toEqual([{ originalId: png.originalId, rev: 2, url: png.url, mimeType: 'image/png' }]);
    const wsId = ((await api('GET', `/api/papers/${paperId}/attempts/${attempt.id}/research`)).body.worksheet as { id: string }).id;
    expect((await api('GET', `/api/papers/${paperId}/attempts/${attempt.id}/research/${wsId}/source`)).body.attachments).toEqual([{ originalId: png.originalId, rev: 2, url: png.url, mimeType: 'image/png' }]);

    const correctPhoto = async (id: string, deletionWatermark = '0') => {
      const permission = await research.permission(paperId, id);
      return api('POST', `/api/papers/${paperId}/attempts/${id}/corrections`, {
        itemId: 'q2', attemptRev: permission.revision, requestId: 'photo-correction', note: '重写推导', deletionWatermark,
      });
    };
    expect(await readAttempt()).toMatchObject({ correctionItemIds: ['q1'] });
    expect((await correctPhoto(attempt.id)).status).toBe(403);
    earned = 3;
    const photo = await api('POST', `/api/papers/${paperId}/attempts`, {
      requestId: 'only-photo-02', answers: {}, assessmentConsent: 'send-question-answer-rubric',
      questionAttachments: { q2: [{ originalId: webp.originalId, rev: 1 }] },
    });
    const only = (photo.body.attempts as { id: string; requestId: string }[]).find(a => a.requestId === 'only-photo-02')!;
    await drainWork();
    expect((await api('GET', `/api/papers/${paperId}`)).body.attempts).toContainEqual(expect.objectContaining({ id: only.id, correctionItemIds: ['q2'] }));
    const run = host.boundHandler([activityModule], createStudioCommandHooks());
    const setOnlyTeaching = async (enabled: boolean) => {
      const permission = await research.permission(paperId, only.id);
      await workbook.setTeaching(paperId, only.id, { paperRev: permission.paperRev!, attemptRev: permission.revision, enabled });
    };
    const setOnlyResearch = async (enabled: boolean) => {
      const permission = await research.permission(paperId, only.id);
      await research.allow(paperId, only.id, {
        requestId: `res-only-${permission.revision}-${String(enabled)}`, revision: permission.revision, allowed: enabled,
      });
    };
    const setPaperResearch = async (enabled: boolean) => {
      const permission = await research.permission(paperId, only.id);
      await run({
        actor: 'learner', purpose: 'storage', type: 'activity.setWorkspaceTeaching',
        id: commandId(stableId('workspace-paper-research', paperId, String(permission.paperRev), String(enabled))),
        input: { id: paperId, expectedRev: permission.paperRev!, enabled, use: 'background-research' },
      });
    };
    await setOnlyTeaching(true);
    await setPaperResearch(true);
    await setOnlyResearch(true);
    const sources = async (purpose: 'teaching' | 'background-research') => {
      const { items } = await host.snapshot(tx => readMisconceptions(tx, () => true, [concept], { purpose }));
      expect(items.flatMap(m => misconceptionWitnesses(m, purpose)).some(f => f.type === 'capture.source')).toBe(false);
      return items.flatMap(m => m.value.sourceRefs.map(r => r.id + r.itemId)).sort();
    };
    const mistakes = async (visible: string[]) => {
      for (const purpose of ['teaching', 'background-research'] as const) expect(await sources(purpose)).toEqual(visible.toSorted());
    };
    const both = [attempt.id + 'q1', only.id + 'q2'];
    await mistakes(both);
    await setOnlyTeaching(false);
    expect(await sources('teaching')).toEqual([attempt.id + 'q1']);
    expect(await sources('background-research')).toEqual(both.toSorted());
    await setOnlyTeaching(true);
    await mistakes(both);
    const inventory = await host.snapshot(tx => readCompanionInventory(tx, () => true, Date.now(), () => {}));
    expect(inventory.items.length).toBeGreaterThan(0);
    const grades: WorkspaceAssessmentBasis[] = [];
    const profile = companionProfile(inventory, undefined, undefined, grade => grades.push(grade));
    expect(grades).toEqual([]);
    expect(profile.basis?.length ?? 0).toBeGreaterThan(0);
    const manifest = await host.snapshot(async tx => {
      const inputs = new Map(
        [...(profile.basis ?? []).map(workspaceInput), ...grades.flatMap(grade => [grade.slot, ...grade.facts])]
          .map(input => [JSON.stringify(input), input]),
      );
      return parseManifest({
        version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: await readLearnerClock(tx), inputs: [...inputs.values()],
      });
    });
    expect(await host.snapshot(tx => revalidateManifest(tx, manifest))).toMatchObject({ kind: 'valid' });
    const hold = factId(stableId('memory-hold', jpeg.originalId));
    await host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, hold, 'companion.memoryHold', { target: jpeg.originalId, held: true }, ['storage'])));
    await mistakes([only.id + 'q2']);
    await mutateFactAccess(db, hold, { retract: true });
    await mistakes(both);
    expect((await correctPhoto(only.id)).status).toBe(200);

    await mutateFactAccess(db, jpeg.originalId, { purpose: [], bumpEpoch: true });
    expect((await fetch(origin + jpeg.url)).status).toBe(404);
    await mistakes([only.id + 'q2']);
    const revoked = await readAttempt();
    expect(revoked.questionAttachments?.q1?.map(i => i.originalId)).toEqual([png.originalId]);
    expect(JSON.stringify(revoked)).not.toContain(jpeg.originalId);

    expect((await api('POST', `/api/materials/${png.originalId}/erasure`, { confirmation: 'permanently-delete-original', expectedRev: 2, requestId: 'erase-png-001' })).body.original).toBe('removed');
    expect((await fetch(origin + png.url)).status).toBe(404);
    expect((await api('GET', `/api/papers/${paperId}/attempts/${attempt.id}/research/${wsId}/source`)).status).toBe(404);
    expect((await api('GET', `/api/papers/${paperId}/attempts/${attempt.id}/research`)).body.worksheet).toBeNull();
    expect((await api('POST', `/api/materials/${webp.originalId}/erasure`, { confirmation: 'permanently-delete-original', expectedRev: 1, requestId: 'erase-webp-001' })).status).toBe(200);
    await mistakes([]);
    const erased = await readAttempt();
    expect(erased.questionAttachments).toBeUndefined();
    expect(erased.formalAssessment?.state).toBe('blocked');
    expect(JSON.stringify(erased)).not.toContain(png.originalId);
    expect(JSON.stringify(erased)).not.toContain(webp.originalId);

    await drainWork();
    expect(seenResearch.slice(1).every(i => !i.attachments?.length)).toBe(true);
    const watermark = (await api('GET', '/api/lifecycle')).body.watermark as string;
    expect((await correctPhoto(only.id, watermark)).status).toBe(403);
    expect((await api('POST', `/api/papers/${paperId}/attempts`, { requestId: 'attempt-erased-1', deletionWatermark: watermark, answers: { q1: '42' }, questionAttachments: { q1: [{ originalId: png.originalId, rev: 1 }] } })).status).toBe(410);
  });
});
