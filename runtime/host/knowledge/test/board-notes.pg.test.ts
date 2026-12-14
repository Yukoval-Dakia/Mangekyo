import { createRequire } from 'node:module';
import { expect } from 'vitest';
import { acknowledgeStartedWork, relayPending, type WorkRef } from '../../../../kernel/src/work/index.ts';
import { commandId, factId, readCommandProposals } from '@mangekyo/kernel/host-api';
import { readCapturedPaperEvidence } from '@mangekyo/module-activity/views/captured-paper-grade';
import { createKnowledgeEdgeCommand } from '@mangekyo/module-content/views/knowledge-edge';
import { openWorkspaceTools } from '../../companion/workspace-agent.ts';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { startMockServer, startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { mutateFactAccess, seedStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { intakeIdFor, stableId, studioHost, teachingRead } from '../../core/identity.ts';
import { openIntake } from '../../core/intake.ts';
import { openVisionIntakeWork, visionIntakeRoute } from '../../core/intake-vision.ts';
import { openRelationReview } from '../organizer.ts';
import { boardNotes, readBoardLinks } from '../board-notes.ts';

studioPgTest('MAN-109 · 板书只提议一次，采纳与撤回只改变边，撤权使反链与裁图同时失效', async db => {
  const config = openStudioTestConfig('board-notes-', {}, { intake: true });
  const [capture, content] = await loadStudioTestModules('capture', 'content');
  const intake = openIntake(db, capture, content);
  const host = studioHost(db);
  const relationReview = openRelationReview(db, content);
  const concept = factId(stableId('board-concept'));
  const page = factId(stableId('board-chapter'));
  const original = { title: '等差数列', blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '我的推导' } }] };
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    const purposes = ['storage', 'teaching'];
    await seedStudioFact(tx, tick, page, 'content.textbookPage', original, purposes, { sticky: true });
    await seedStudioFact(tx, tick, concept, 'content.asset', { ...original, kind: 'concept', aliases: ['算术数列'] }, purposes);
  }));
  const sharp: (bytes: Buffer) => { png(): { toBuffer(): Promise<Buffer> } } = createRequire(
    new URL('../../../../executors/document-extraction/package.json', import.meta.url))('sharp');
  const bytes = await sharp(Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"><rect width="300" height="200" fill="white"/>' +
    '<path d="M20 30H230V50H20ZM20 70H245V90H20Z"/></svg>',
  )).png().toBuffer();
  const anchor = { summary: '等差数列的通项公式', emphasis: '红笔', bbox: [100, 200, 500, 800] };
  let calls = 0;
  const model = await startMockServer((_req, res) => {
    calls++;
    const data = { artifactKind: 'board_or_notes', chapterTitle: original.title, questions: [{ stem: '误切' }], spatialAnchors: [anchor] };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ model: 'vision-strong', choices: [{ message: { content: JSON.stringify(data) } }] }));
  });
  const server = await startStudioHttp(db, { intake, relationReview });
  const api = studioJsonApi<Awaited<ReturnType<typeof boardNotes>>>(server.origin);
  const list = async (id: string) => (await api('GET', '/api/board-notes/' + id)).body;
  const upload = async (requestId: string, purposePreset = 'learning') => {
    const result = await intake.capture({
      bytes, filename: 'class.png', requestId: 'board-notes-' + requestId, purposePreset, deletionWatermark: '0',
    });
    if (!('id' in result)) throw new Error('原件未保留');
    return result;
  };
  const scan = async (key: string, local = false) => {
    const { id } = await upload(key);
    let work: WorkRef | undefined;
    await relayPending(db, async (_, intent) => {
      work = await acknowledgeStartedWork(db, intent, visionIntakeRoute) ?? undefined;
    }, visionIntakeRoute);
    if (!work) throw new Error('缺少视觉识别作业');
    const worker = openVisionIntakeWork(db, intake, {
      resolveVisionConfig: () => local ? null : { baseUrl: model.origin, model: 'vision-strong' },
      fallbackExtractLocal: async () => ({
        status: 'ok', method: 'vision', text: '★ 算术数列', error: null, warnings: [], pages: 1, truncated: false, characterCount: 6,
      }),
    });
    await worker.execute(work);
    await worker.execute(work, true);
    expect(await intake.metadata(id)).toMatchObject({
      questionCards: [], extraction: { artifactKind: 'board_or_notes' },
      captureReceipt: { fragmentKind: 'board_or_notes', suggestedActions: [{ kind: 'companion_decompose' }] },
    });
    const grades = await host.snapshot(tx => readCapturedPaperEvidence(teachingRead(tx), intakeIdFor(factId(id))));
    expect(grades.evidence).toEqual([]);
    expect(grades.process).toBeUndefined();
    expect((await intake.questionCards(id)).questionCards).toEqual([]);
    return id;
  };
  const proposal = (id: string, action: string) => api('POST', '/api/proposals/' + id + '/' + action, {});
  const evidence = () => host.snapshot(tx => readBoardLinks(tx, page, () => true));
  try {
    const saved = await upload('saved', 'save_only');
    expect(await list(saved.id)).toEqual([]);
    expect(await host.snapshot(tx => readCommandProposals(tx, createKnowledgeEdgeCommand, {}))).toEqual([]);
    const first = await scan('first');
    expect(calls).toBe(1);
    const pending = await list(page);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ materialId: first, anchors: [anchor] });
    expect(await evidence()).toEqual([]);
    expect(await proposal(pending[0]!.proposalId, 'accept')).toMatchObject({ status: 200, body: { status: 'saved' } });
    const [linked] = await list(first);
    expect(linked?.edgeId).toBeTruthy();
    expect(await list(page)).toEqual([linked]);
    expect(await list(concept)).toEqual([linked]);
    expect(await evidence()).toHaveLength(1);
    const tools = openWorkspaceTools({
      db, turn: stableId('board-companion'), prior: [], maySend: () => true, track() {}, authorize: async () => {},
    });
    const images: string[] = [];
    const open = (step: number) => tools.execute('open_learning', { refs: concept }, step, image => images.push(image.data));
    expect(JSON.parse(await open(1))).toMatchObject({
      ok: true, items: [{ board: {
        anchorId: 'board-1-0', sourceRef: { fact: { id: first }, textFact: { id: intakeIdFor(factId(first)) } },
      } }],
    });
    expect(images).toHaveLength(1);
    const crop = (id: string) => fetch(server.origin + '/api/papers/blind-drop/' + id + '/diagram/board-1-0');
    const result = await crop(first);
    expect(result.status).toBe(200);
    expect(Buffer.from(await result.arrayBuffer()).toString('base64')).toEqual(images[0]);
    expect((await crop(saved.id)).status).toBe(404);
    expect(await api('POST', '/api/workspace/relations/' + linked!.edgeId + '/undo', {
      undo_token: linked!.undoToken,
    })).toMatchObject({ status: 200 });
    expect(await list(page)).toEqual([]);
    const second = await scan('second');
    await proposal((await list(page))[0]!.proposalId, 'accept');
    expect(await evidence()).toHaveLength(1);
    await mutateFactAccess(db, second, { purpose: ['storage'], bumpEpoch: true });
    expect(await list(page)).toEqual([]);
    expect(await evidence()).toEqual([]);
    expect((await crop(second)).status).toBe(404);
    expect(await open(2)).not.toContain('board-1-0');
    expect(images).toHaveLength(1);
    const third = await scan('third');
    const stale = (await list(page))[0]!;
    await mutateFactAccess(db, third, { retract: true });
    expect((await proposal(stale.proposalId, 'accept')).body).toMatchObject({ status: 'expired' });
    expect(await list(page)).toEqual([]);
    const priorCalls = calls;
    await scan('ignored', true);
    expect(calls).toBe(priorCalls);
    const ignored = (await list(page))[0]!;
    expect(ignored.anchors).toMatchObject([{ bbox: [0, 0, 1000, 1000], summary: '★ 算术数列' }]);
    expect((await proposal(ignored.proposalId, 'reject')).body).toMatchObject({ status: 'rejected' });
    expect(await list(page)).toEqual([]);
    expect(await host.snapshot(tx => teachingRead(tx).fact(page, { mode: 'following' }))).toMatchObject({
      ref: { rev: 1 }, value: original,
    });
    const kept = await scan('kept');
    const keptPending = (await list(page))[0]!;
    expect((await proposal(keptPending.proposalId, 'accept')).body).toMatchObject({ status: 'saved' });
    const handler = host.commandHandler([content], createStudioCommandHooks());
    for (let i = 0; i < 55; i++) {
      const dummyId = stableId('board-overflow-proposal', String(i));
      const dummyFrom = { id: concept, rev: 1, accessEpoch: '0' };
      const target = { id: page, rev: 1, accessEpoch: '0' };
      await handler.propose({
        ...host.scope, id: commandId(dummyId), actor: 'companion', purpose: 'teaching',
        type: createKnowledgeEdgeCommand,
        input: {
          id: stableId('board-edge', dummyId), purpose: 'teaching',
          edge: {
            scope: '课堂板书原图', kind: 'maps_to_chapter', sourceUses: [dummyFrom, target],
            from: { kind: 'source', sourceUse: dummyFrom }, to: { kind: 'chapter', sourceUse: target },
          },
        },
      });
      await proposal(dummyId, 'reject');
    }
    expect(await list(page)).toMatchObject([{ materialId: kept, edgeId: expect.any(String) }]);
    expect(await evidence()).toHaveLength(1);
  } finally {
    await server.close();
    await model.close();
    config.close();
  }
}, { timeout: 30_000 });
