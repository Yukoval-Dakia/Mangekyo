import { fixture } from '../../classroom-workbook/test/workbook-evidence.ts';
import { expect } from 'vitest';
import {
  derivationId, factId, parseManifest, storeSettledValue, type Db, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { ownWordsClaim, ownWordsClaimType } from '@mangekyo/module-activity/views/takeaway-values';
import { gradeWorkbook, workbookPaper } from '@mangekyo/module-activity/views/workbook-values';
import { textbookDogEarActivity } from '@mangekyo/module-learner/views/understanding';
import { learningToolsMethod, slotType, stableId, studioLearner as learner } from '../../core/identity.ts';
import { readCurrentLearningObject } from '../../knowledge/current-learning-object.ts';
import { recallLearnerMemory } from '../../knowledge/learner-context.ts';
import { readLearningSdk } from '../learning-sdk.ts';
import {
  authorizeAll as authorize, execLearningTool as execTool, maySendAll as maySend,
  openLearningTestTools as openTools,
} from './companion-test-helpers.ts';
import {
  displayPaperItems, expectNoLeaks, holdSeed, lockedWrite, mapIds, mutateFactAccess, seedFactRows,
  seedStudioBatch, seedStudioFact,
  seedStudioFacts, seedStudioRevisions, studioPgTest,
} from './fixtures/studio-pg.ts';

const textBlk = (id: string, text: string) => [{ id, parentId: null, body: { kind: 'text', text } }];
const conceptBlock = (title: string, text = title, extra: Record<string, unknown> = {}) =>
  ({ kind: 'concept', title, blocks: textBlk('b1', text), ...extra });
const studyTurnBase = { parentId: null, caseId: 'companion', model: 'm', baseUrl: 'http://127.0.0.1:9/v1' };
const roomTurn = (sessionId: string, answer = '开课') =>
  ({ ...studyTurnBase, sessionId, answer, classroom: { mode: 'start', evidence: [] } });
type ReadCtx = NonNullable<NonNullable<Parameters<typeof openTools>[2]>['readContext']>;
const mkReadContext = (
  db: Db, turn: string, prefix: string, preference: Record<string, string>, maxBytes: number, sessionId?: string,
): ReadCtx => async (
  intent, step, expand, query, _methodRef, section, cursor,
) => {
  const packet = await recallLearnerMemory({
    db, owner: { kind: 'session', id: turn, step: `${prefix}-${step}` },
    scope: { preference, links: [] }, intent, maxBytes,
    ...(expand ? { expand } : {}), ...(query ? { query } : {}), ...(section ? { section } : {}),
    ...(cursor ? { cursor } : {}), toolRead: true, ...(sessionId ? { sessionId, ownTurn: turn } : {}),
    maySend, authorize,
  });
  if (!packet) return undefined;
  return 'cursorError' in packet && packet.cursorError ? { cursorError: packet.cursorError } : packet.bundle;
};

type SearchHit = { id: string };
type SearchPage = {
  results: SearchHit[]; edges?: SearchHit[]; truncated: boolean; incomplete: boolean; nextCursor?: string;
};

async function searchPages(tools: ReturnType<typeof openTools>, args: Record<string, unknown>, limit: number) {
  const pages: SearchPage[] = [];
  let cursor: string | undefined;
  for (let step = 1; step <= limit; step++) {
    const res = await execTool(tools, 'search_learning', { ...args, ...(cursor && { cursor }) }, step);
    expect(res.ok).toBe(true);
    const page = res.data as SearchPage;
    pages.push(page);
    expect(page.incomplete).toBe(page.truncated);
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  return pages;
}

function uniqueIds(rows: SearchHit[]) {
  const ids = new Set(rows.map(row => row.id));
  expect(ids.size).toBe(rows.length);
  return ids;
}

studioPgTest('MAN-633 B1 workspace-search breaks 256 cap and fails closed on adversarial cursors', async db => {
  const ids = Array.from({ length: 265 }, (_, i) => stableId('b1-ws-item', String(i)));
  const privateId = stableId('b1-ws-private');
  await lockedWrite(db, async (tx, tick) => {
    await seedStudioBatch(tx, tick, 'content.asset', ids.map((id, i) => ({
      id, data: conceptBlock(`概念条目-${String(i).padStart(3, '0')}`, `波次检索样例 ${i}`, { tags: ['b1'] }),
    })), ['teaching']);
    await seedStudioFact(tx, tick, privateId, 'content.asset',
      conceptBlock('未授权概念', '波次检索样例 绝密', { tags: ['b1'] }), ['storage']);
  });

  const tools = openTools(db, stableId('b1-ws-turn'));
  const search = (args: Record<string, unknown>, step: number) => execTool(tools, 'search_learning', args, step);
  const b1Args = (cursor?: string) => ({ kind: 'concept', tags: ['b1'], pageSize: 20, ...(cursor ? { cursor } : {}) });
  const pages = await searchPages(tools, b1Args(), 20);
  const firstCursor = pages[0]!.nextCursor;
  const seen = uniqueIds(pages.flatMap(page => page.results));
  for (const page of pages) expect(page.truncated).toBe(Boolean(page.nextCursor));
  expect([pages.length >= 14, seen.size, seen.has(privateId), Boolean(firstCursor)]).toEqual([true, 265, false, true]);

  for (const [step, args, code] of [
    [30, { kind: 'concept', pageSize: 21 }, 'invalid_args'],
    [31, { kind: 'concept', tags: ['other'], pageSize: 20, cursor: firstCursor }, 'basis_stale'],
    [32, { subject: '全部', cursor: firstCursor }, 'basis_stale'],
    [33, b1Args(`${'0'.repeat(24)}:${'a'.repeat(24)}`), 'invalid_args'],
  ] as const) expect(await search({ ...args }, step)).toMatchObject({ ok: false, code });

  await mutateFactAccess(db, ids[0]!, { purpose: ['storage'], bumpEpoch: true });
  expect(await search(b1Args(firstCursor), 34)).toMatchObject({ ok: false, code: 'basis_stale' });

  const c2 = ((await search(b1Args(), 35)).data as { nextCursor: string }).nextCursor;
  await seedStudioFacts(db, [holdSeed(stableId('b1-hold'), ids[1]!)]);
  const heldSearch = await search({ kind: 'concept', query: '概念条目-001' }, 37);
  expect([
    await search(b1Args(c2), 36),
    (heldSearch.data as { results: { id: string }[] }).results.map(r => r.id).includes(ids[1]!),
    (await execTool(tools, 'open_learning', { refs: ids[1]! }, 38)).ok,
  ]).toMatchObject([{ ok: false, code: 'basis_stale' }, false, false]);

  const c3 = ((await search(b1Args(), 39)).data as { nextCursor: string }).nextCursor;
  await lockedWrite(db, async (tx, tick) => {
    await tx.insert('erasure_requests', {
      learner_id: learner, request_id: stableId('b1-erase-req'), root_id: ids[2]!,
      expected_rev: 1, generation: tick, object_removed: true,
    });
    await tx.insert('tombstones', { learner_id: learner, id: ids[2]!, kind: 'fact', generation: tick });
  });
  expect(await search(b1Args(c3), 40)).toMatchObject({ ok: false, code: 'basis_stale' });
});

studioPgTest('MAN-633 B1 knowledge-traversal & SDK kg_prereqs paginate past 64 edges to #65+', async db => {
  const rootId = stableId('b1-kg-root');
  const privTarget = stableId('b1-kg-priv');
  const targetIds = Array.from({ length: 68 }, (_, i) => stableId('b1-kg-target', String(i)));
  const edgeIds = targetIds.map((_, i) => stableId('b1-kg-edge', String(i)));
  const mkEdge = (toId: string) => {
    const fromUse = { id: rootId, rev: 1, accessEpoch: '0' };
    const toUse = { id: toId, rev: 1, accessEpoch: '0' };
    return {
      kind: 'prereq_of', scope: '顺序先修',
      from: { kind: 'concept', sourceUse: fromUse }, to: { kind: 'concept', sourceUse: toUse },
      sourceUses: [fromUse, toUse],
    };
  };
  await lockedWrite(db, async (tx, tick) => {
    await seedStudioBatch(tx, tick, 'content.asset', [
      { id: rootId, data: conceptBlock('主干概念') },
      ...targetIds.map((id, i) => ({ id, data: conceptBlock(`后继概念-${i}`) })),
    ], ['teaching']);
    await seedStudioBatch(tx, tick, 'content.knowledgeEdge',
      edgeIds.map((id, i) => ({ id, data: mkEdge(targetIds[i]!) })), ['teaching']);
    await seedFactRows(tx, tick, [
      [privTarget, 'content.asset', conceptBlock('私有概念'), ['storage']],
      [stableId('b1-kg-priv-edge'), 'content.knowledgeEdge', mkEdge(privTarget), ['storage']],
    ]);
  });

  const tools = openTools(db, stableId('b1-kg-turn'));
  const pages = await searchPages(tools, { conceptId: rootId, hops: 1, direction: 'outbound' }, 12);
  const firstCursor = pages[0]!.nextCursor;
  const seenEdges = uniqueIds(pages.flatMap(page => page.edges!));
  const seenNodes = uniqueIds(pages.flatMap(page => page.results));
  expect([
    seenEdges.size, seenNodes.has(privTarget), seenEdges.has(stableId('b1-kg-priv-edge')),
    await execTool(
      tools, 'search_learning', { conceptId: rootId, hops: 1, direction: 'inbound', cursor: firstCursor }, 20,
    ),
  ]).toMatchObject([68, false, false, { ok: false, code: 'basis_stale' }]);

  const sdkSeen = new Set<string>();
  await db.snapshot({ learner }, async tx => {
    const access = {
      maySend, track() {}, trackRetention() {}, known: () => true, turn: stableId('b1-sdk-kg'), trackNegative() {},
    };
    const prereqs = (cursor?: string) => readLearningSdk(tx, {
      method: 'kg_prereqs', args: { kc_id: rootId, depth: 1, ...(cursor && { cursor }) },
    }, access, new Date().toISOString(), '10' as Tick);
    let sdkCursor: string | undefined;
    for (let i = 0; i < 12; i += 1) {
      const res = await prereqs(sdkCursor);
      expect('value' in res).toBe(true);
      if (!('value' in res)) break;
      const val = res.value as { successors: SearchHit[]; nextCursor?: string };
      for (const item of val.successors) sdkSeen.add(item.id);
      if (!val.nextCursor) break;
      sdkCursor = val.nextCursor;
    }
    await expect(prereqs(firstCursor)).resolves.toMatchObject({ ok: false, code: 'basis_stale' });
  });
  expect(sdkSeen.size).toBe(68);
});

studioPgTest('MAN-633 B1 companion-inventory breaks 32/45d cap and rejects heuristic discipline', async db => {
  const matIds = Array.from({ length: 35 }, (_, i) => stableId('b1-inv-mat', String(i)));
  const [untaggedId, privMatId, oldPaperId, oldAttemptId, privOldAttemptId] = mapIds([
    'untagged', 'priv', 'old-paper', 'old-attempt', 'priv-old-attempt',
  ], k => stableId(`b1-inv-${k}`));
  const oldDate = new Date(Date.now() - 60 * 86_400_000).toISOString();
  const oldPaper = workbookPaper({
    title: '期中压轴旧卷', materialId: factId(matIds[0]!), savedAt: oldDate,
    questions: [{ id: 'q1', prompt: '求导', kind: 'exact', answers: ['2x'] }],
  });
  const oldAttemptData = {
    paperId: oldPaperId, paper: oldPaper, requestId: 'old-req-01', paperRev: 1, submittedAt: oldDate,
    gradingVersion: 'workbook-v2', ...gradeWorkbook(oldPaper, { q1: 'x' }),
  };
  await lockedWrite(db, async (tx, tick) => {
    await seedStudioBatch(tx, tick, 'activity.textMaterial', [
      ...matIds.map((id, i) => ({ id, data: { title: `数学资料-${i}`, text: `微积分内容 ${i}`, discipline: '数学' } })),
      { id: untaggedId, data: { title: '物理力学大纲', text: '未填可核学科字段的讲义' } },
    ], ['teaching']);
    await seedFactRows(tx, tick, [
      [privMatId, 'activity.textMaterial', { title: '私密数学原件', text: '禁止可见', discipline: '数学' }, ['storage']],
      [oldPaperId, 'activity.workbookPaper', oldPaper, ['teaching']],
    ]);
  });
  await lockedWrite(db, async (tx, tick) => {
    await tx.insert('commands', {
      learner_id: learner, id: oldAttemptId, type: 'activity.submitWorkbookAttempt',
      input: JSON.stringify({ input: { data: { submittedAt: oldDate } } }), state: 'done', tick,
    });
    await seedFactRows(tx, tick, [
      [oldAttemptId, 'activity.workbookAttempt', oldAttemptData, ['teaching']],
      [privOldAttemptId, 'activity.workbookAttempt', { ...oldAttemptData, requestId: 'priv-old' }, ['storage']],
    ]);
  });

  type InvPage = SearchPage & { hasOlderWindow?: boolean; window: { kind: string } };
  const tools = openTools(db, stableId('b1-inv-turn'));
  const inv = (args: Record<string, unknown>, step: number) => execTool(tools, 'search_learning', args, step);
  const d1 = (await inv({ subject: '数学' }, 1)).data as InvPage;
  const d2 = (await inv({ subject: '数学', cursor: d1.nextCursor }, 2)).data as InvPage;
  const d3 = (await inv({ subject: '数学', cursor: d2.nextCursor }, 3)).data as InvPage;
  const allIds = [...d1.results, ...d2.results, ...d3.results].map(r => r.id);
  expect([
    [d1.results.length, d1.truncated, d1.window.kind, Boolean(d1.nextCursor)],
    [d2.results.length, d2.hasOlderWindow, d2.truncated, Boolean(d2.nextCursor)],
    [d3.window.kind, d3.truncated, d3.incomplete, d3.results.map(r => r.id)],
    [new Set(allIds).size, allIds.includes(privMatId), allIds.includes(privOldAttemptId)],
    ((await inv({ subject: '物理' }, 4)).data as { results: unknown[] }).results.length,
    ((await inv({ subject: '未分类' }, 5)).data as { results: { id: string }[] }).results.map(r => r.id),
    await inv({ subject: '全部', cursor: d1.nextCursor }, 6),
  ]).toMatchObject([
    [32, true, 'recent', true], [3, true, true, true], ['older', false, false, [oldAttemptId]],
    [36, false, false], 0, expect.arrayContaining([untaggedId]), { ok: false, code: 'basis_stale' },
  ]);
});

studioPgTest('MAN-633 B1 long-paper trajectory, submission catalog & cross-version discussion history', async db => {
  const conceptIds = Array.from({ length: 5 }, (_, i) => stableId('b1-tr-concept', String(i)));
  const pageId = stableId('b1-disc-page');
  const savedAt = '2026-10-01T08:00:00.000Z';
  const questions = Array.from({ length: 26 }, (_, i) => ({
    id: `q${i + 1}`, prompt: `第${i + 1}题：计算 ${i + 1} + 1`, kind: 'exact' as const,
    answers: [String(i + 2)], rubric: `私密评分细则-${i + 1}`, conceptIds: [factId(conceptIds[i % 5]!)],
  }));
  await seedStudioFacts(db, conceptIds.map((id, i) => [id, 'content.asset', conceptBlock(`概念-${i}`, `定义${i}`)]));
  const { savePaper, workbook, send } = await fixture(db);
  const paperId = factId(stableId('b1-tr-paper')), attemptId = factId(stableId('b1-tr-attempt'));
  await savePaper('long-paper', paperId, questions, { title: '综合长卷', savedAt });
  await displayPaperItems(workbook, paperId, 1, questions.map(q => q.id));
  const answers = Object.fromEntries(questions.map(q => [q.id, '0']));
  await send('activity.submitWorkbookAttempt', 'long-submit', {
    id: attemptId, data: { paperId, paperRev: 1, requestId: attemptId, submittedAt: savedAt, answers },
  });
  await workbook.setTeaching(paperId, attemptId, { paperRev: 1, attemptRev: 1, enabled: true });
  await lockedWrite(db, async (tx, tick) => {
    await seedStudioRevisions(tx, tick, pageId, 'content.textbookPage', [
      { title: '函数笔记', blocks: textBlk('p1', '旧版定义') },
      { title: '函数笔记', blocks: textBlk('p1', '新版定义') },
    ], ['teaching']);
  });

  const [objV1, objV2] = await db.snapshot({ learner }, async tx => [
    await readCurrentLearningObject(tx, { kind: 'page', id: factId(pageId), rev: 1 }, maySend),
    await readCurrentLearningObject(tx, { kind: 'page', id: factId(pageId), rev: 2 }, maySend),
  ]);
  expect(objV1 && objV2).toBeTruthy();

  const priorTurns = Array.from({ length: 8 }, (_, i) => stableId('b1-prior-turn', String(i)));
  const [turnOnlyId, privTurnId, curTurnId] = mapIds(['b1-turn-only', 'b1-priv-turn', 'b1-cur-turn'], k => stableId(k));
  for (let i = 0; i < priorTurns.length; i += 1) {
    const tid = priorTurns[i]!;
    const rev = i < 4 ? 1 : 2;
    const oldObj = i < 4 ? objV1! : objV2!;
    await lockedWrite(db, async (tx, tick) => {
      await seedStudioFact(tx, tick, tid, 'activity.studyTurn', {
        ...studyTurnBase, sessionId: stableId('b1-prior-sess', String(i)), allowBackgroundUnderstanding: true,
        answer: `历史讨论第${i}轮关于函数定义`, submittedAtMs: 1_760_000_000_000 + i * 1000,
        currentObject: { kind: 'page', id: pageId, rev, basisDigest: oldObj.basisDigest },
      }, ['teaching']);
      await storeSettledValue(tx, tick, {
        slotType, key: tid, id: derivationId(stableId('b1-fb', String(i))), deriver: learningToolsMethod, scope: {},
        value: { action: 'companion_reply', message: `回复 ${i}` }, kind: 'publish', previous: null,
        manifest: parseManifest({
          version: 1, learner, purpose: 'teaching', gatherTick: tick,
          inputs: [{ kind: 'fact', id: tid, rev: 1, accessEpoch: '0', mode: 'following' }],
        }),
      }, { async onSlotChanged() {} });
    });
  }
  const curObj2 = { kind: 'page', id: pageId, rev: 2, basisDigest: objV2!.basisDigest };
  await seedStudioFacts(db, [
    [turnOnlyId, 'activity.studyTurn', {
      ...studyTurnBase, sessionId: turnOnlyId, turnOnly: true, answer: '仅此回合密文', currentObject: curObj2,
    }, ['teaching']],
    [privTurnId, 'activity.studyTurn', {
      ...studyTurnBase, sessionId: stableId('b1-priv-sess'), allowBackgroundUnderstanding: true,
      answer: '仅存储未授权讨论', currentObject: curObj2,
    }, ['storage']],
    [curTurnId, 'activity.studyTurn', {
      ...studyTurnBase, sessionId: stableId('b1-cur-sess'), allowBackgroundUnderstanding: true,
      answer: '当前追问', currentObject: curObj2,
    }, ['teaching']],
  ]);

  const tools = openTools(db, curTurnId, {
    readContext: mkReadContext(db, curTurnId, 'ctx', { context: pageId }, 8192, stableId('b1-cur-sess')),
  });
  type Sample = { part: { sample: string }; itemId: string; historicalRevision: boolean; paperRev: number };
  type Page = { truncated: boolean; nextCursor?: string };
  type Catalog = Page & { catalog: { items: Sample[] }[] };
  type Original = Page & { samples: { number: number }[] };
  const page = async <T extends Page>(lens: string, step: number, cursor?: string) => {
    const input = { refs: attemptId, lens, part: 'catalog', ...(cursor && { cursor }) };
    const result = await execTool(tools, 'open_learning', input, step);
    expect(result.ok, lens).toBe(true);
    const item = (result.data as { items: T[] }).items[0]!;
    expectNoLeaks(item, ['私密评分细则']);
    expect(item.truncated).toBe(!cursor);
    if (!cursor) expect(item.nextCursor).toBeTruthy();
    return item;
  };
  const first = await page<Catalog>('trajectory', 1);
  const rest = await page<Catalog>('trajectory', 2, first.nextCursor);
  const samples = [...first.catalog, ...rest.catalog].flatMap(group => group.items);
  expect(new Set(samples.map(row => row.part.sample)).size).toBe(questions.length);
  expect(samples.map(row => row.itemId).sort()).toEqual(questions.map(q => q.id).sort());
  for (const row of samples) expect(row).toMatchObject({ historicalRevision: true, paperRev: 1 });

  const directory = await page<Original>('raw', 3);
  const last = await page<Original>('raw', 4, directory.nextCursor);
  expect(directory.samples).toHaveLength(24);
  expect(last.samples.map(row => row.number)).toEqual([25, 26]);
  const raw = await execTool(tools, 'open_learning', {
    refs: attemptId, lens: 'raw', part: { number: 25, field: 'answer' },
  }, 12);
  expect(raw).toMatchObject({ ok: true, data: { items: [{
    number: 25, scope: 'submission_only', answerRole: 'learner_submission', answer: '0',
    referenceAnswer: 'unavailable', assessment: 'unavailable',
  }] } });
  expectNoLeaks(raw, ['私密评分细则', questions[24]!.prompt]);

  type DiscRow = {
    id: string; objectRev: number; currentObjectRev: number; historicalVersion: boolean; versionNote?: string;
  };
  type DiscBundle = {
    data: { chronicle?: DiscRow[]; inventory?: unknown[] };
    truncated?: boolean;
    nextCursor?: string;
  };
  const disc = (step: number, extra: Record<string, unknown> = {}) =>
    execTool(tools, 'read_context', { intent: 'history', ...extra }, step);
  const historyPages = async (step: number, section: Record<string, unknown> = {}) => {
    const first = (await disc(step, section)).data as DiscBundle;
    expect(first.nextCursor).toBeTruthy();
    const second = (await disc(step + 1, { ...section, cursor: first.nextCursor })).data as DiscBundle;
    const rows = [...(first.data.chronicle ?? []), ...(second.data.chronicle ?? [])];
    return { first, second, rows };
  };
  const discussion = { section: 'discussion' };
  const { first: b1, second: b2, rows: allDisc } = await historyPages(5, discussion);
  const hist = allDisc.filter(d => d.objectRev === 1);
  const { second: h2 } = await historyPages(7);
  expect([
    b1.data.chronicle?.length, b1.truncated, Boolean(b1.nextCursor), b2.data.chronicle?.length, b2.truncated,
    new Set(allDisc.map(d => d.id)).size, allDisc.some(d => d.id === turnOnlyId || d.id === privTurnId),
    hist.length, hist.every(d => d.historicalVersion && d.currentObjectRev === 2 && Boolean(d.versionNote)),
    h2.data.inventory, h2.data.chronicle?.length, h2.data.chronicle?.every(row => row.objectRev !== undefined),
  ]).toEqual([6, true, true, 2, false, 8, false, 4, true, undefined, 2, true]);

  await seedStudioFacts(db, [holdSeed(stableId('b1-disc-hold'), priorTurns[0]!)]);
  expect(await disc(9, { ...discussion, cursor: b1.nextCursor })).toMatchObject({ ok: false, code: 'basis_stale' });
  const visibleIds = (await historyPages(10, discussion)).rows.map(d => d.id);
  expect([visibleIds.length, visibleIds.includes(priorTurns[0]!)]).toEqual([7, false]);
});

studioPgTest('MAN-633 B1 full domain coverage & zero cross-surface unauthorized leak', async db => {
  const now = '2026-10-10T10:00:00.000Z';
  const [
    conceptId, pageId, paperId, attemptId, pendAttemptId, corrId, rebId, privRebId, selfEvalId, privSelfEvalId,
    dogEarId, privDogEarId, takeawayId, privTakeawayId, enc1Id, enc2Id, curiosityEncId, arcId, dirId, bgDirId,
    roomTurnId, roomId, propTargetId, privPropTargetId,
  ] = mapIds([
    'concept', 'page', 'paper', 'attempt', 'pend-attempt', 'corr', 'reb', 'priv-reb', 'self-eval', 'priv-self-eval',
    'dog-ear', 'priv-dog-ear', 'takeaway', 'priv-takeaway', 'enc-1', 'enc-2', 'cur-enc', 'arc', 'dir', 'bg-dir',
    'room-turn', 'room', 'prop-target', 'priv-prop-target',
  ], k => stableId(`b1-dom-${k}`));
  const paper = workbookPaper({
    title: '二次函数练习', savedAt: now,
    questions: [{ id: 'q1', prompt: '求顶点坐标', kind: 'exact', answers: ['(1,0)'], conceptIds: [factId(conceptId)] }],
  });
  const mkAttempt = (requestId: string) => ({
    paperId, paper, requestId, paperRev: 1, submittedAt: now,
    gradingVersion: 'workbook-v2', ...gradeWorkbook(paper, { q1: '(0,0)' }),
  });
  const mkEnc = (createdAt: string, key = 'vertex') => ({
    key, lang: 'en', day: '2026-10-10', createdAt,
    signal: { outcome: 'incorrect', hintUsed: false, latencyMs: 1200, taskMode: 'recall', sourceOrigin: 'personal' },
  });
  const baseBinding = {
    paperId: factId(paperId), attempt: { id: factId(attemptId), rev: 1 as Revision },
    itemId: 'q1', requestId: 'takeaway-req-1', savedAt: now,
  };
  const cWitness = { id: factId(conceptId), rev: 1, accessEpoch: '0' as Tick };
  const evaluation = (verdict: string, note: string) => ({
    paperId, attemptId, itemId: 'q1', verdict, note,
    attemptRef: { id: attemptId, rev: 1, accessEpoch: '0' }, recordedAt: now,
  });
  const dogEar = (text: string) => ({
    text, scope: { activity: textbookDogEarActivity, context: pageId, subject: 'blk-1' },
  });

  await seedStudioFacts(db, [
    [conceptId, 'content.asset', conceptBlock('二次函数顶点', '配方法'), ['teaching']],
    [pageId, 'content.textbookPage', { title: '二次函数讲义', blocks: textBlk('blk-1', '顶点公式') }, ['teaching']],
    [paperId, 'activity.workbookPaper', paper, ['teaching']],
  ]);
  await lockedWrite(db, async (tx, tick) => {
    await tx.insert('commands', [attemptId, pendAttemptId].map(cid => ({
      learner_id: learner, id: cid, type: 'activity.submitWorkbookAttempt',
      input: JSON.stringify({ input: { data: { submittedAt: now } } }), state: 'done', tick,
    })));
    await seedFactRows(tx, tick, [
      [attemptId, 'activity.workbookAttempt', mkAttempt('attempt-req-1'), ['teaching']],
      [pendAttemptId, 'activity.workbookAttempt', mkAttempt('attempt-req-2'), ['teaching']],
    ]);
  });
  await lockedWrite(db, async (tx, tick) => {
    const okPropCmd = stableId('b1-prop-ok');
    const privPropCmd = stableId('b1-prop-priv');
    await seedFactRows(tx, tick, [
      [corrId, 'activity.workbookCorrection', {
        paperId, attempt: { id: attemptId, rev: 1 }, itemId: 'q1',
        correctedAnswer: '(1,0)', note: '补上负号', accessEpoch: '0', correctedAt: now, verdict: 'correct',
      }, ['teaching']],
      [rebId, 'learner.cognitiveRebuttal',
        { kind: 'feel_solid_verify', conceptId, declaredAt: now, note: '配方法已熟练掌握' }, ['teaching']],
      [privRebId, 'learner.cognitiveRebuttal',
        { kind: 'execution_slip', conceptId, declaredAt: now, note: '未授权反驳密文' }, ['storage']],
      [selfEvalId, 'learner.workbookSelfEvaluation', evaluation('partial', '公式记得但符号错'), ['teaching']],
      [privSelfEvalId, 'learner.workbookSelfEvaluation', evaluation('need_help', '私密自评密文'), ['storage']],
      [dogEarId, 'learner.preference', dogEar('顶点式配方法要重点看'), ['teaching']],
      [privDogEarId, 'learner.preference', dogEar('未授权折角密文'), ['storage']],
      [enc1Id, 'learner.vocabEncounter', mkEnc('2026-10-10T09:00:00.000Z'), ['teaching']],
      [enc2Id, 'learner.vocabEncounter', mkEnc('2026-10-10T09:05:00.000Z'), ['teaching']],
      [curiosityEncId, 'learner.vocabEncounter', {
        ...mkEnc('2026-10-10T09:06:00.000Z', 'curiosity_secret'), curiosityWilderness: true,
      }, ['teaching', 'curiosity']],
      [arcId, 'plan.campaignArc', {
        manualOverride: 'sprint', weeklyAvailableHours: 8, weeksRemaining: 3,
        exams: [{ ref: 'midterm', date: '2026-10-30', title: '期中考试', major: true }],
      }, ['teaching']],
      [dirId, 'companion.standingDirective',
        { text: '遇到符号错先提醒画数轴', status: 'active', match: { kind: 'any_delta' }, fireCount: 1 }, ['teaching']],
      [bgDirId, 'companion.standingDirective', {
        text: '仅后台研究嘱托密文', status: 'active', match: { kind: 'any_delta' }, fireCount: 0,
      }, ['storage', 'background-research']],
      [roomTurnId, 'activity.studyTurn', roomTurn(roomTurnId, '开始配方法课堂'), ['teaching']],
      [roomId, 'activity.classroom', {
        version: 2, topic: '二次函数课堂', minutes: 15, sessionId: roomTurnId, status: 'finished',
        finishedAt: now, lastTurnId: roomTurnId, plans: [],
        steps: [{ id: 's1', title: '例题', status: 'presented', turnId: roomTurnId }],
        handout: {
          version: 2, rev: 2, title: '二次函数讲义v2',
          blocks: [
            { id: 'h1', kind: 'explanation', title: '已讲例题', status: 'presented', markdown: '展示给学生的例题' },
            { id: 'h2', kind: 'explanation', title: '未展示预告', status: 'unpresented', markdown: '严禁剧透的未展示讲义' },
          ],
        },
      }, ['teaching']],
      [propTargetId, 'content.textbookPage', { title: '公开提案目标页', blocks: textBlk('b1', '公开内容') }, ['teaching']],
      [privPropTargetId, 'content.textbookPage', { title: '私密提案目标页', blocks: textBlk('b1', '私密内容') }, ['storage']],
      [takeawayId, ownWordsClaimType,
        ownWordsClaim({ ...baseBinding, text: '配方先提系数再补半平方' }, cWitness, '0' as Tick), ['teaching']],
      [privTakeawayId, ownWordsClaimType, ownWordsClaim(
        { ...baseBinding, requestId: 'takeaway-req-2', text: '未授权口诀密文' }, cWitness, '0' as Tick,
      ), ['storage']],
    ]);
    const propPairs = [[okPropCmd, propTargetId], [privPropCmd, privPropTargetId]] as const;
    await tx.insert('commands', propPairs.map(([cid, tid]) => ({
      learner_id: learner, id: cid, type: 'content.saveTextbookPage',
      input: JSON.stringify({ purpose: 'teaching', id: tid }), state: 'proposed', tick,
    })));
    await tx.insert('proposals', propPairs.map(([cid, tid]) => ({
      learner_id: learner, command_id: cid, input: JSON.stringify({ id: tid }), state: 'pending', created_tick: tick,
    })));
  });

  const turn = stableId('b1-dom-turn');
  const tools = openTools(db, turn, { readContext: mkReadContext(db, turn, 'dom', {}, 12_288) });

  const roomOpen = await execTool(tools, 'open_learning', { refs: roomId, part: 'block:h1' }, 2);
  expect([
    ((await execTool(tools, 'search_learning', { kind: 'classroom' }, 1)).data as { results: { id: string }[] })
      .results.map(r => r.id).includes(roomId),
    roomOpen.ok, JSON.stringify(roomOpen.data).includes('展示给学生的例题'),
    JSON.stringify(roomOpen.data).includes('严禁剧透'),
    (await execTool(tools, 'open_learning', { refs: roomId, part: 'block:h2' }, 3)).ok,
  ]).toEqual([true, true, true, false, false]);

  for (const [step, kind, expectedId, forbidden] of [
    [4, 'correction', corrId, ''], [5, 'rebuttal', rebId, privRebId],
    [6, 'self_evaluation', selfEvalId, privSelfEvalId], [7, 'dog_ear', dogEarId, privDogEarId],
    [8, 'takeaway', takeawayId, privTakeawayId], [9, 'memorize', enc1Id, curiosityEncId],
    [10, 'posture', arcId, ''], [11, 'directive', dirId, bgDirId],
  ] as const) {
    const res = await execTool(tools, 'search_learning', { kind }, step);
    const ids = (res.data as { results: { id: string }[] }).results.map(r => r.id);
    expect([
      res.ok, ids.includes(expectedId), forbidden ? ids.includes(forbidden) : false,
    ]).toEqual([true, true, false]);
  }

  for (const [step, intent, section, present, absent] of [
    [12, 'planning', 'posture', [arcId, pendAttemptId, 'memorize_summary'], ['curiosity_secret']],
    [13, 'planning', 'directives', [dirId], ['仅后台研究嘱托密文']],
    [14, 'execution', 'progress', [propTargetId], [privPropTargetId]],
    [15, 'history', 'reflections', [rebId, selfEvalId, dogEarId, takeawayId],
      ['未授权反驳密文', '私密自评密文', '未授权折角密文', '未授权口诀密文']],
  ] as const) {
    const out = JSON.stringify((await execTool(tools, 'read_context', { intent, section }, step)).data);
    for (const s of present) expect(out).toContain(s);
    expectNoLeaks(out, absent);
  }

  await seedStudioFacts(db, [[stableId('b1-dom-cur-corr'), 'activity.workbookCorrection', {
    paperId, attempt: { id: pendAttemptId, rev: 1 }, itemId: 'q1', correctedAnswer: '(1,0)',
    note: '好奇心隔离订正', accessEpoch: '0', correctedAt: now, verdict: 'correct', curiosityWilderness: true,
  }, ['teaching', 'curiosity']]]);
  expect(JSON.stringify((await execTool(tools, 'read_context', { intent: 'planning', section: 'posture' }, 17)).data))
    .toContain(pendAttemptId);

  const nestedPropCmd = stableId('b1-prop-nested-priv');
  const nestedPrivPaper = stableId('b1-prop-nested-paper');
  await lockedWrite(db, async (tx, tick) => {
    await seedStudioFact(tx, tick, nestedPrivPaper, 'activity.workbookPaper', paper, ['storage']);
    await tx.insert('commands', [{
      learner_id: learner, id: nestedPropCmd, type: 'content.saveTextbookPage',
      input: JSON.stringify({ purpose: 'teaching', id: propTargetId, nested: { paperId: nestedPrivPaper } }),
      state: 'proposed', tick,
    }]);
    await tx.insert('proposals', [{
      learner_id: learner, command_id: nestedPropCmd,
      input: JSON.stringify({ id: propTargetId, nested: { paperId: nestedPrivPaper } }),
      state: 'pending', created_tick: tick,
    }]);
  });
  expectNoLeaks((await execTool(tools, 'read_context', { intent: 'execution', section: 'progress' }, 18)).data, [
    nestedPropCmd,
  ]);

  const [planInputId, planRoomTurn, planRoomId, refQId, refSubId, refRoomTurn, refRoomId, subRoomTurn, subRoomId] =
    mapIds([
      'plan-input', 'plan-turn', 'plan-room', 'bank-q', 'sub', 'ref-turn', 'ref-room', 'sub-turn', 'sub-room',
    ], k => stableId(`b1-s2-${k}`));
  const planDerivId = derivationId(stableId('b1-s2-plan-deriv'));
  type HandoutRef = { questionRef: object } | { submissionRef: object };
  const questionRoom = (turnId: string, topic: string, reference: HandoutRef) => ({
    version: 2, topic, minutes: 15, sessionId: turnId, status: 'active', lastTurnId: turnId, plans: [],
    steps: [{ id: 'q1', title: '例题', status: 'presented', turnId }],
    handout: {
      version: 2, rev: 1, blocks: [{
        id: 'q1', kind: 'question', title: '例题', status: 'submissionRef' in reference ? 'answered' : 'presented',
        ...reference, snapshot: { prompt: '1+1=?', kind: 'short-answer' },
      }],
    },
  });
  await lockedWrite(db, async (tx, tick) => {
    await seedFactRows(tx, tick, [
      [planInputId, 'content.asset', conceptBlock('受限输入概念', '输入'), ['teaching']],
      [planRoomTurn, 'activity.studyTurn', roomTurn(planRoomTurn), ['teaching']],
      [planRoomId, 'activity.classroom', {
        version: 2, topic: '带计划输入课堂', minutes: 15, sessionId: planRoomTurn, status: 'active',
        lastTurnId: planRoomTurn, plans: [{ turnId: planRoomTurn, derivationId: planDerivId }],
        steps: [{ id: 's1', title: '步骤一', status: 'presented', turnId: planRoomTurn }],
      }, ['teaching']],
      [refQId, 'content.asset', { kind: 'question', title: '题库原题', blocks: textBlk('b1', '1+1=?') }, ['teaching']],
      [refRoomTurn, 'activity.studyTurn', roomTurn(refRoomTurn), ['teaching']],
      [refRoomId, 'activity.classroom', questionRoom(refRoomTurn, '带题库引用课堂', {
        questionRef: { id: refQId, rev: 1, source: 'iqdb' },
      }), ['teaching']],
      [subRoomTurn, 'activity.studyTurn', roomTurn(subRoomTurn), ['teaching']],
      [refSubId, 'activity.interactiveCheck', {
        checkId: refSubId, sessionId: subRoomTurn, turnId: subRoomTurn, conceptIds: [],
        intent: 'micro_check', promptSummary: '检查', response: { skipped: false }, outcome: 'correct', occurredAt: now,
      }, ['storage', 'teaching']],
      [subRoomId, 'activity.classroom', questionRoom(subRoomTurn, '带作答引用课堂', {
        submissionRef: { id: refSubId, rev: 1 },
      }), ['teaching']],
    ]);
    await storeSettledValue(tx, tick, {
      kind: 'publish', previous: null, id: planDerivId, slotType, key: planRoomTurn,
      deriver: 'activity/evidence-tutor', scope: { turn: planRoomTurn }, value: { classroomPlan: ['步骤一'] },
      manifest: parseManifest({
        version: 1, learner, purpose: 'teaching', gatherTick: tick,
        inputs: [{ kind: 'fact', id: planInputId, rev: 1, accessEpoch: '0' as Tick, mode: 'pinned' }],
      }),
    }, { async onSlotChanged() {} });
  });
  const checkRooms = async (step: number, accessible: boolean) => {
    for (const [i, refs] of [planRoomId, refRoomId, subRoomId].entries()) {
      expect((await execTool(tools, 'open_learning', { refs }, step + i)).ok).toBe(accessible);
    }
  };
  await checkRooms(19, true);
  await seedStudioFacts(db, [
    holdSeed(stableId('b1-s2-hold-input'), planInputId), holdSeed(stableId('b1-s2-hold-sub'), refSubId),
  ]);
  await mutateFactAccess(db, refQId, { purpose: ['storage'], bumpEpoch: true });
  await checkRooms(22, false);

  await seedStudioFacts(db, [[
    stableId('care-pause', learner), 'companion.carePause', { active: true, reason: '休息中', pausedAt: now }, ['storage'],
  ]]);
  expectNoLeaks((await execTool(tools, 'read_context', { intent: 'execution', section: 'progress' }, 25)).data, [
    propTargetId,
  ]);
});
