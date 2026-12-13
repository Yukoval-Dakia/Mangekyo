import { expect, it, vi } from 'vitest';
import {
  factId, learnerId, type CommandHooks, type Db, type FactSnapshot, type LoadedModule, type ReadContext,
} from '@mangekyo/kernel/host-api';
import {
  defaultPaperRunId, PaperExtractionError, paperIssuance, paperIssuanceType, paperRunType, projectNewPaper,
} from '@mangekyo/module-capture/views/paper';
import { openCapturePapers } from '../capture-papers.ts';

const learner = learnerId('A'.repeat(26));
const workbook = factId('B'.repeat(26));
const runId = factId('C'.repeat(26));
const prior = factId('D'.repeat(26));
const later = factId('E'.repeat(26));
const facts = new Map<string, FactSnapshot>();
const fact = vi.fn(async (id: string) => facts.get(id)!);
const listLiveFactRows = vi.fn(async (): Promise<Array<{ type: string; data: unknown }>> => []);
const read = { fact, slot: vi.fn(), range: vi.fn() };
const runCommand = vi.fn(async () => ({ state: 'done' }));
vi.mock('@mangekyo/kernel/host-api', async original => ({
  ...await original<typeof import('@mangekyo/kernel/host-api')>(),
  listFactIds: async () => [later, runId, prior],
  listLiveFactRows: () => listLiveFactRows(),
  createCommandReadContext: () => read,
  assertUnburned: async () => {},
}));
vi.mock('../../core/index.ts', async original => ({
  ...await original<typeof import('../../core/index.ts')>(),
  storageRead: () => read,
  readPaperReturnAssignment: async () => ({ rows: [] }),
  studioHost: () => ({
    lockedCommand: (_modules: unknown, _hooks: unknown, run: (tx: unknown) => unknown) => run({ learner }),
    runCommand,
  }),
}));
vi.mock('../classroom.ts', () => ({ openClassrooms: () => ({}) }));
vi.mock('../../knowledge/posttest-reads.ts', () => ({ retentionPurpose: 'teaching', selectedWorkbookRead: () => read }));
vi.mock('../shared.ts', () => ({
  openFact: (_: unknown, id: string) => fact(id),
  externalScope: () => ({ read: (fn: (tx: unknown) => unknown) => fn({ learner }), check: vi.fn() }),
}));

async function reviewFixture() {
  facts.clear();
  runCommand.mockClear();
  listLiveFactRows.mockReset();
  listLiveFactRows.mockResolvedValue([]);
  const save = (id: string, type: string, value: unknown, purpose = ['storage', 'teaching']) =>
    facts.set(id, { ref: { learner, id, rev: 1 }, accessEpoch: '0', type, value, purpose } as unknown as FactSnapshot);
  save(workbook, 'activity.workbookPaper', { title: '卷', questions: [{ id: 'q1', prompt: '1+2' }] });
  const issue = paperIssuance({ source: { id: workbook, rev: 1 }, epoch: '0', layout: { lines: 40, columns: 40, pdf: 'anchored-pdf-v1' } });
  const { issuanceId, pageLayoutManifest } = await projectNewPaper(read as unknown as ReadContext, issue);
  save(issuanceId, paperIssuanceType, { ...issue, edition: 'anchored-print-content-v1', pdfSnapshot: pageLayoutManifest });
  const [x, y] = pageLayoutManifest!.pages[0]!.slots[0]!.bbox;
  const sourceId = factId('F'.repeat(26));
  for (const [run, id, hash] of [[runId, sourceId, 'a'.repeat(64)], [prior, factId('G'.repeat(26)), 'b'.repeat(64)]] as const) {
    save(run, paperRunType, { issuanceId, pages: [{ number: 1, original: 0, source: { id, rev: 1 }, hash }] });
    save(id, 'capture.source', {
      kind: 'paper-return', retentionPolicy: 'retained', occurredAt: null, recordedAt: null,
      originals: [{ blobRef: id, mediaType: 'image/png', name: '卷.png', size: 5, sha256: hash }],
      unit: { kind: 'capture', title: '回收', blocks: [] },
      paperReturn: { issuanceId, page: 1, original: 0 },
      paperProcess: [{ page: 1, sha256: hash, width: 800, height: 1000, state: 'ready', questions: [] }],
      pdfReturn: { warped: false, strokeTrace: { version: 1, pages: [{
        page: 1, intervals: [{ kind: 'pause', start: 100, end: 3600 }], strokes: [{ ink: 'black', points: [{ x, y, t: 100 }] }],
      }] } },
    });
  }
  const papers = openCapturePapers({} as Db, {} as LoadedModule, {} as LoadedModule, {} as CommandHooks);
  fact.mockClear();
  return { papers, issuanceId, sourceId, save };
}

it.each([['missing-pin', 422], ['missing-reader', 409]] as const)('纸卷抽取失败 %s 保留状态码和原文', async (reason, status) => {
  const { papers, issuanceId } = await reviewFixture();
  fact.mockRejectedValueOnce(new PaperExtractionError(reason, '抽取依据无效'));
  await expect(papers.pdfBasis(issuanceId)).rejects.toMatchObject({ status, message: '抽取依据无效' });
});

it('纸卷回收命令后仅复核一次作答，拒绝无对应页面的回执', async () => {
  const { papers, issuanceId, sourceId, save } = await reviewFixture();
  const id = await defaultPaperRunId(issuanceId);
  const input = { issuanceId, page: 1, original: 0, source: { id: sourceId, rev: 1 } };
  save(id, paperRunType, facts.get(runId)!.value);
  await expect(papers.collect(input)).resolves.toEqual({ issuanceId, runId: id, rev: 1, page: 1, independence: 'unknown' });
  expect(runCommand).toHaveBeenCalledWith(undefined, expect.objectContaining({ type: 'capture.collectPaper', input, purpose: 'storage' }));
  expect(fact.mock.calls.filter(([key]) => key === id)).toHaveLength(1);
  save(id, paperRunType, { issuanceId, pages: [] });
  await expect(papers.collect(input)).rejects.toMatchObject({ status: 409 });
});

it('counts current and older PDF hotspots, retains overlays, and drops revoked page evidence', async () => {
  const { papers, issuanceId, sourceId, save } = await reviewFixture();
  const basis = await papers.pdfBasis(issuanceId);
  expect(basis.printed.questionAnchors).toEqual([{ itemId: 'q1', number: 1, pages: [1] }]);
  expect(fact.mock.calls).toEqual([[issuanceId, { mode: 'following' }], [workbook, { mode: 'pinned', rev: 1 }]]);
  fact.mockClear();
  const result = await papers.review({ runId, issuanceId });
  expect(result.pages[0]).toMatchObject({
    assessment: { competence_evidence: [], processSignals: ['hesitation_hotspot'] }, feedback: expect.stringContaining('较长停顿'),
    strokeHotspots: [{ durationMs: 3500 }], slots: [{ cleanRef: `/api/papers/return-pdf/${sourceId}?slot=0&layer=clean` }],
    passes: [{ kind: 'black', sha256: 'a'.repeat(64) }],
  });
  expect(result.execution_fingerprint.processSignals).toMatchObject([{ signal: 'hesitation_hotspot', papers: 2 }]);
  const opened = fact.mock.calls.map(([id]) => id);
  expect(opened).not.toContain(later);
  expect(opened.filter(id => id === issuanceId)).toHaveLength(2);
  save(sourceId, 'capture.source', facts.get(sourceId)!.value, ['storage']);
  const revoked = await papers.review({ runId, issuanceId });
  expect(revoked.pages).toEqual([]);
  expect(revoked.execution_fingerprint.processSignals).toMatchObject([{ signal: 'hesitation_hotspot', papers: 1 }]);
  const old = facts.get(workbook)!;
  facts.set(workbook, { ...old, accessEpoch: '1' as FactSnapshot['accessEpoch'] });
  await expect(papers.pdfBasis(issuanceId)).rejects.toMatchObject({ status: 409 });
});

it('falls back to upcoming plan.rule exam date for pre-exam checks', async () => {
  const { papers, issuanceId, sourceId, save } = await reviewFixture();
  for (const id of [sourceId, factId('G'.repeat(26))]) {
    const val = facts.get(id)!.value as { paperProcess: Array<Record<string, unknown>> };
    const sha256 = String(val.paperProcess[0]!.sha256);
    save(id, 'capture.source', {
      ...val,
      paperProcess: [{ ...val.paperProcess[0]!, questions: [{
        index: 1, number: '1', audits: [], steps: [{
          text: '1+2=-3', ink: 'student', trace: 'clear',
          changesConclusion: true, downstreamResolves: false, execution_slip_type: 'missed_negation',
          evidenceCropRef: { page: 1, bbox: [10, 10, 80, 40], sha256 },
        }],
      }] }],
    });
  }
  const withoutGoal = await papers.review({ runId, issuanceId });
  expect(withoutGoal.execution_fingerprint.preExamChecks).toEqual([]);
  const soon = new Date(Date.now() + 24 * 3600_000).toISOString();
  listLiveFactRows.mockResolvedValueOnce([{ type: 'plan.rule', data: { kind: 'exam', date: soon } }]);
  const withGoal = await papers.review({ runId, issuanceId });
  expect(withGoal.execution_fingerprint.preExamChecks).toMatchObject([{ type: 'missed_negation', papers: 2 }]);
});
