import { expect } from 'vitest';
import {
  derivationId, factId, parseManifest, storeSettledValue,
  type Db, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { ownWordsClaim, ownWordsClaimType } from '@mangekyo/module-activity/views/takeaway-values';
import { gradeWorkbook, workbookPaper } from '@mangekyo/module-activity/views/workbook-values';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
import { textbookDogEarActivity } from '@mangekyo/module-learner/views/understanding';
import { learningToolsMethod, slotType, stableId, studioLearner as learner } from '../../core/identity.ts';
import { readCurrentLearningObject } from '../../knowledge/current-learning-object.ts';
import { recallLearnerMemory } from '../../knowledge/learner-context.ts';
import { readLearningSdk } from '../learning-sdk.ts';
import { openLearningTools } from '../learning-tools.ts';
import { openWorkspaceTools } from '../workspace-agent.ts';
import {
  mutateFactAccess, seedStudioBatch, seedStudioFact, seedStudioRevisions, studioPgTest,
} from './fixtures/studio-pg.ts';

const maySend = () => true;
const authorize = async () => {};

function openTools(db: Db, turn: string, extra?: Partial<Parameters<typeof openLearningTools>[0]>) {
  const workspace = openWorkspaceTools({ db, turn, prior: [], authorize, track() {}, maySend });
  return openLearningTools({
    db, turn, workspace, manageBeliefs: false, maySend, authorize, authorizeRemote: async () => true,
    track() {}, trackRetention() {}, readContext: async () => undefined, ...extra,
  });
}

async function execTool(
  tools: ReturnType<typeof openLearningTools>,
  name: Parameters<ReturnType<typeof openLearningTools>['execute']>[0],
  args: Record<string, unknown>,
  step: number,
) {
  const res = await tools.execute(name, args, {
    step, handles: {}, receiveImage: () => {}, priorRead: Promise.resolve(),
  });
  return res as { ok: boolean; data?: Record<string, unknown>; code?: string; field?: string };
}

studioPgTest('MAN-633 B1 workspace-search breaks 256 cap and fails closed on adversarial cursors', async db => {
  const turn = stableId('b1-ws-turn');
  const ids = Array.from({ length: 265 }, (_, i) => stableId('b1-ws-item', String(i)));
  const privateId = stableId('b1-ws-private');
  await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioBatch(tx, tick, 'content.asset', ids.map((id, i) => ({
      id,
      data: {
        kind: 'concept', title: `概念条目-${String(i).padStart(3, '0')}`, tags: ['b1'],
        blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: `波次检索样例 ${i}` } }],
      },
    })), ['teaching']);
    await seedStudioFact(tx, tick, privateId, 'content.asset', {
      kind: 'concept', title: '未授权概念', tags: ['b1'],
      blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '波次检索样例 绝密' } }],
    }, ['storage']);
  }));

  const tools = openTools(db, turn);
  const seen = new Set<string>();
  let cursor: string | undefined;
  let firstCursor: string | undefined;
  let pages = 0;
  for (let step = 1; step <= 20; step += 1) {
    const res = await execTool(tools, 'search_learning', {
      kind: 'concept', tags: ['b1'], pageSize: 20, ...(cursor ? { cursor } : {}),
    }, step);
    expect(res.ok).toBe(true);
    const data = res.data as {
      results: { id: string }[]; truncated: boolean; incomplete: boolean; nextCursor?: string;
    };
    for (const hit of data.results) {
      expect(seen.has(hit.id)).toBe(false);
      seen.add(hit.id);
    }
    pages += 1;
    if (!firstCursor && data.nextCursor) firstCursor = data.nextCursor;
    expect(data.truncated).toBe(Boolean(data.nextCursor));
    expect(data.incomplete).toBe(data.truncated);
    if (!data.nextCursor) break;
    cursor = data.nextCursor;
  }
  expect(pages).toBeGreaterThanOrEqual(14);
  expect(seen.size).toBe(265);
  expect(seen.has(privateId)).toBe(false);
  expect(firstCursor).toBeTruthy();

  // Over-limit pageSize rejected.
  const badSize = await execTool(tools, 'search_learning', { kind: 'concept', pageSize: 21 }, 30);
  expect(badSize).toMatchObject({ ok: false, code: 'invalid_args' });

  // Query tamper & cross-entry replay rejected fail-closed.
  const tamperedQuery = await execTool(tools, 'search_learning', {
    kind: 'concept', tags: ['other'], pageSize: 20, cursor: firstCursor,
  }, 31);
  expect(tamperedQuery).toMatchObject({ ok: false, code: 'basis_stale' });

  const crossEntry = await execTool(tools, 'search_learning', { subject: '全部', cursor: firstCursor }, 32);
  expect(crossEntry).toMatchObject({ ok: false, code: 'basis_stale' });

  // Unsigned legacy cursor rejected fail-closed when signed cursorCodec is active (S5).
  const forgedLegacy = await execTool(tools, 'search_learning', {
    kind: 'concept', tags: ['b1'], pageSize: 20, cursor: `${'0'.repeat(24)}:${'a'.repeat(24)}`,
  }, 33);
  expect(forgedLegacy).toMatchObject({ ok: false, code: 'invalid_args' });

  // Revocation invalidates existing cursor immediately.
  await mutateFactAccess(db, ids[0]!, { purpose: ['storage'], bumpEpoch: true });
  const afterRevoke = await execTool(tools, 'search_learning', {
    kind: 'concept', tags: ['b1'], pageSize: 20, cursor: firstCursor,
  }, 34);
  expect(afterRevoke).toMatchObject({ ok: false, code: 'basis_stale' });

  // Fresh cursor invalidated by real memoryHold schema ({ target, held: true }) & held item becomes invisible (C1).
  const p1 = await execTool(tools, 'search_learning', { kind: 'concept', tags: ['b1'], pageSize: 20 }, 35);
  const c2 = (p1.data as { nextCursor: string }).nextCursor;
  await db.tx({ learner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, stableId('b1-hold'), memoryHoldType, { target: ids[1]!, held: true }, ['storage']),
  ));
  const afterHold = await execTool(tools, 'search_learning', {
    kind: 'concept', tags: ['b1'], pageSize: 20, cursor: c2,
  }, 36);
  expect(afterHold).toMatchObject({ ok: false, code: 'basis_stale' });
  const heldSearch = await execTool(tools, 'search_learning', { kind: 'concept', query: '概念条目-001' }, 37);
  expect((heldSearch.data as { results: { id: string }[] }).results.map(r => r.id)).not.toContain(ids[1]);
  const heldOpen = await execTool(tools, 'open_learning', { refs: ids[1]! }, 38);
  expect(heldOpen.ok).toBe(false);

  const p2 = await execTool(tools, 'search_learning', { kind: 'concept', tags: ['b1'], pageSize: 20 }, 39);
  const c3 = (p2.data as { nextCursor: string }).nextCursor;
  await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
    await tx.insert('erasure_requests', {
      learner_id: learner, request_id: stableId('b1-erase-req'), root_id: ids[2]!,
      expected_rev: 1, generation: tick, object_removed: true,
    });
    await tx.insert('tombstones', { learner_id: learner, id: ids[2]!, kind: 'fact', generation: tick });
  }));
  const afterErase = await execTool(tools, 'search_learning', {
    kind: 'concept', tags: ['b1'], pageSize: 20, cursor: c3,
  }, 40);
  expect(afterErase).toMatchObject({ ok: false, code: 'basis_stale' });
});

studioPgTest('MAN-633 B1 knowledge-traversal & SDK kg_prereqs paginate past 64 edges to #65+', async db => {
  const rootId = stableId('b1-kg-root');
  const targetIds = Array.from({ length: 68 }, (_, i) => stableId('b1-kg-target', String(i)));
  const privTarget = stableId('b1-kg-priv');
  const edgeIds = targetIds.map((_, i) => stableId('b1-kg-edge', String(i)));
  const privEdge = stableId('b1-kg-priv-edge');
  const mkConcept = (title: string) => ({
    kind: 'concept', title, blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: title } }],
  });
  const mkEdge = (toId: string) => {
    const fromUse = { id: rootId, rev: 1, accessEpoch: '0' };
    const toUse = { id: toId, rev: 1, accessEpoch: '0' };
    return {
      kind: 'prereq_of',
      scope: '顺序先修',
      from: { kind: 'concept', sourceUse: fromUse },
      to: { kind: 'concept', sourceUse: toUse },
      sourceUses: [fromUse, toUse],
    };
  };
  await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioBatch(tx, tick, 'content.asset', [
      { id: rootId, data: mkConcept('主干概念') },
      ...targetIds.map((id, i) => ({ id, data: mkConcept(`后继概念-${i}`) })),
    ], ['teaching']);
    await seedStudioFact(tx, tick, privTarget, 'content.asset', mkConcept('私有概念'), ['storage']);
    await seedStudioBatch(tx, tick, 'content.knowledgeEdge',
      edgeIds.map((id, i) => ({ id, data: mkEdge(targetIds[i]!) })), ['teaching']);
    await seedStudioFact(tx, tick, privEdge, 'content.knowledgeEdge', mkEdge(privTarget), ['storage']);
  }));

  const tools = openTools(db, stableId('b1-kg-turn'));
  const seenEdges = new Set<string>();
  const seenNodes = new Set<string>();
  let cursor: string | undefined;
  let firstCursor: string | undefined;
  for (let step = 1; step <= 12; step += 1) {
    const res = await execTool(tools, 'search_learning', {
      conceptId: rootId, hops: 1, direction: 'outbound', ...(cursor ? { cursor } : {}),
    }, step);
    expect(res.ok).toBe(true);
    const data = res.data as {
      results: { id: string }[]; edges: { id: string }[]; truncated: boolean; incomplete: boolean; nextCursor?: string;
    };
    for (const e of data.edges) {
      expect(seenEdges.has(e.id)).toBe(false);
      seenEdges.add(e.id);
    }
    for (const n of data.results) {
      expect(seenNodes.has(n.id)).toBe(false);
      seenNodes.add(n.id);
    }
    if (!firstCursor && data.nextCursor) firstCursor = data.nextCursor;
    expect(data.incomplete).toBe(data.truncated);
    if (!data.nextCursor) break;
    cursor = data.nextCursor;
  }
  expect(seenEdges.size).toBe(68);
  expect(seenNodes.has(privTarget)).toBe(false);
  expect(seenEdges.has(privEdge)).toBe(false);
  expect(firstCursor).toBeTruthy();

  // Filter tamper fails closed.
  const badDir = await execTool(tools, 'search_learning', {
    conceptId: rootId, hops: 1, direction: 'inbound', cursor: firstCursor,
  }, 20);
  expect(badDir).toMatchObject({ ok: false, code: 'basis_stale' });

  // SDK kg_prereqs also continues past 64 edges.
  const sdkSeen = new Set<string>();
  await db.snapshot({ learner }, async tx => {
    let sdkCursor: string | undefined;
    const access = {
      maySend, track() {}, trackRetention() {}, known: () => true, turn: stableId('b1-sdk-kg'), trackNegative() {},
    };
    for (let i = 0; i < 12; i += 1) {
      const res = await readLearningSdk(tx, {
        method: 'kg_prereqs', args: { kc_id: rootId, depth: 1, ...(sdkCursor ? { cursor: sdkCursor } : {}) },
      }, access, new Date().toISOString(), '10' as Tick);
      expect('value' in res).toBe(true);
      if (!('value' in res)) break;
      const val = res.value as { successors: { id: string }[]; nextCursor?: string; truncated?: boolean };
      for (const item of val.successors) sdkSeen.add(item.id);
      if (!val.nextCursor) break;
      sdkCursor = val.nextCursor;
    }
    const forged = await readLearningSdk(tx, {
      method: 'kg_prereqs', args: { kc_id: rootId, depth: 1, cursor: firstCursor! },
    }, access, new Date().toISOString(), '10' as Tick);
    expect(forged).toMatchObject({ ok: false, code: 'basis_stale' });
  });
  expect(sdkSeen.size).toBe(68);
});

studioPgTest('MAN-633 B1 companion-inventory breaks 32/45d cap and rejects heuristic discipline', async db => {
  const matIds = Array.from({ length: 35 }, (_, i) => stableId('b1-inv-mat', String(i)));
  const untaggedId = stableId('b1-inv-untagged');
  const privMatId = stableId('b1-inv-priv');
  const oldPaperId = stableId('b1-inv-old-paper');
  const oldAttemptId = stableId('b1-inv-old-attempt');
  const privOldAttemptId = stableId('b1-inv-priv-old-attempt');
  const oldDate = new Date(Date.now() - 60 * 86_400_000).toISOString();
  const oldPaper = workbookPaper({
    title: '期中压轴旧卷', materialId: factId(matIds[0]!), savedAt: oldDate,
    questions: [{ id: 'q1', prompt: '求导', kind: 'exact', answers: ['2x'] }],
  });
  const oldAttemptData = {
    paperId: oldPaperId, paper: oldPaper, requestId: 'old-req-01', paperRev: 1, submittedAt: oldDate,
    gradingVersion: 'workbook-v2', ...gradeWorkbook(oldPaper, { q1: 'x' }),
  };
  await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioBatch(tx, tick, 'activity.textMaterial', [
      ...matIds.map((id, i) => ({ id, data: { title: `数学资料-${i}`, text: `微积分内容 ${i}`, discipline: '数学' } })),
      { id: untaggedId, data: { title: '物理力学大纲', text: '未填可核学科字段的讲义' } },
    ], ['teaching']);
    await seedStudioFact(tx, tick, privMatId, 'activity.textMaterial', {
      title: '私密数学原件', text: '禁止可见', discipline: '数学',
    }, ['storage']);
    await seedStudioFact(tx, tick, oldPaperId, 'activity.workbookPaper', oldPaper, ['teaching']);
  }));
  await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
    await tx.insert('commands', {
      learner_id: learner, id: oldAttemptId, type: 'activity.submitWorkbookAttempt',
      input: JSON.stringify({ input: { data: { submittedAt: oldDate } } }), state: 'done', tick,
    });
    await seedStudioFact(tx, tick, oldAttemptId, 'activity.workbookAttempt', oldAttemptData, ['teaching']);
    await seedStudioFact(tx, tick, privOldAttemptId, 'activity.workbookAttempt', {
      ...oldAttemptData, requestId: 'priv-old',
    }, ['storage']);
  }));

  const tools = openTools(db, stableId('b1-inv-turn'));
  const p1 = await execTool(tools, 'search_learning', { subject: '数学' }, 1);
  expect(p1.ok).toBe(true);
  const d1 = p1.data as {
    results: { id: string; kind: string }[]; truncated: boolean; incomplete: boolean; nextCursor?: string;
    window: { kind: string };
  };
  expect(d1.results).toHaveLength(32);
  expect(d1.truncated).toBe(true);
  expect(d1.window.kind).toBe('recent');
  expect(d1.nextCursor).toBeTruthy();

  const p2 = await execTool(tools, 'search_learning', { subject: '数学', cursor: d1.nextCursor }, 2);
  const d2 = p2.data as {
    results: { id: string; kind: string }[]; truncated: boolean; hasOlderWindow: boolean; nextCursor?: string;
    window: { kind: string };
  };
  expect(d2.results).toHaveLength(3);
  expect(d2.hasOlderWindow).toBe(true);
  expect(d2.truncated).toBe(true);
  expect(d2.nextCursor).toBeTruthy();

  const p3 = await execTool(tools, 'search_learning', { subject: '数学', cursor: d2.nextCursor }, 3);
  const d3 = p3.data as {
    results: { id: string; kind: string }[]; truncated: boolean; incomplete: boolean; window: { kind: string };
  };
  expect(d3.window.kind).toBe('older');
  expect(d3.truncated).toBe(false);
  expect(d3.incomplete).toBe(false);
  expect(d3.results.map(r => r.id)).toEqual([oldAttemptId]);

  const allIds = [...d1.results, ...d2.results, ...d3.results].map(r => r.id);
  expect(new Set(allIds).size).toBe(36);
  expect(allIds).not.toContain(privMatId);
  expect(allIds).not.toContain(privOldAttemptId);

  // ADR-0048: zero heuristic discipline guessing from title.
  const phys = await execTool(tools, 'search_learning', { subject: '物理' }, 4);
  expect((phys.data as { results: unknown[] }).results).toHaveLength(0);
  const uncat = await execTool(tools, 'search_learning', { subject: '未分类' }, 5);
  expect((uncat.data as { results: { id: string }[] }).results.map(r => r.id)).toContain(untaggedId);

  // Subject tamper with page 1 cursor fails closed.
  const tamper = await execTool(tools, 'search_learning', { subject: '全部', cursor: d1.nextCursor }, 6);
  expect(tamper).toMatchObject({ ok: false, code: 'basis_stale' });
});

studioPgTest('MAN-633 B1 long-paper trajectory, submission catalog & cross-version discussion history', async db => {
  const conceptIds = Array.from({ length: 5 }, (_, i) => stableId('b1-tr-concept', String(i)));
  const paperId = stableId('b1-tr-paper');
  const attemptId = stableId('b1-tr-attempt');
  const savedAt = '2026-10-01T08:00:00.000Z';
  const questions = Array.from({ length: 26 }, (_, i) => ({
    id: `q${i + 1}`, prompt: `第${i + 1}题：计算 ${i + 1} + 1`, kind: 'exact' as const,
    answers: [String(i + 2)], rubric: `私密评分细则-${i + 1}`, conceptIds: [factId(conceptIds[i % 5]!)],
  }));
  const paperV1 = workbookPaper({ title: '综合长卷', savedAt, questions });
  const paperV2 = workbookPaper({ title: '综合长卷（修订版）', savedAt: '2026-10-02T08:00:00.000Z', questions });
  const answers = Object.fromEntries(questions.map(q => [q.id, '0']));
  const attemptData = {
    paperId, paper: paperV1, requestId: 'long-req', paperRev: 1, submittedAt: savedAt,
    gradingVersion: 'workbook-v2', ...gradeWorkbook(paperV1, answers),
  };

  // Seed textbook page with v1 -> v2 and 8 prior completed discussions + 1 turnOnly + 1 storage-only.
  const pageId = stableId('b1-disc-page');
  const v1Page = { title: '函数笔记', blocks: [{ id: 'p1', parentId: null, body: { kind: 'text', text: '旧版定义' } }] };
  const v2Page = { title: '函数笔记', blocks: [{ id: 'p1', parentId: null, body: { kind: 'text', text: '新版定义' } }] };
  await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioBatch(tx, tick, 'content.asset', conceptIds.map((id, i) => ({
      id,
      data: {
        kind: 'concept', title: `概念-${i}`,
        blocks: [{ id: 'c1', parentId: null, body: { kind: 'text', text: `定义${i}` } }],
      },
    })), ['teaching']);
    await seedStudioRevisions(tx, tick, paperId, 'activity.workbookPaper', [paperV1, paperV2], ['teaching']);
    await seedStudioFact(tx, tick, attemptId, 'activity.workbookAttempt', attemptData, ['teaching']);
    await seedStudioRevisions(tx, tick, pageId, 'content.textbookPage', [v1Page, v2Page], ['teaching']);
  }));

  const [objV1, objV2] = await db.snapshot({ learner }, async tx => [
    await readCurrentLearningObject(tx, { kind: 'page', id: factId(pageId), rev: 1 }, maySend),
    await readCurrentLearningObject(tx, { kind: 'page', id: factId(pageId), rev: 2 }, maySend),
  ]);
  expect(objV1 && objV2).toBeTruthy();

  const priorTurns = Array.from({ length: 8 }, (_, i) => stableId('b1-prior-turn', String(i)));
  const turnOnlyId = stableId('b1-turn-only');
  const privTurnId = stableId('b1-priv-turn');
  const curTurnId = stableId('b1-cur-turn');
  const turnBase = {
    parentId: null, caseId: 'companion', model: 'm', baseUrl: 'http://127.0.0.1:9/v1',
  };
  for (let i = 0; i < priorTurns.length; i += 1) {
    const tid = priorTurns[i]!;
    const oldObj = i < 4 ? objV1! : objV2!;
    const rev = i < 4 ? 1 : 2;
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, tid, 'activity.studyTurn', {
        ...turnBase, sessionId: stableId('b1-prior-sess', String(i)),
        allowBackgroundUnderstanding: true,
        answer: `历史讨论第${i}轮关于函数定义`, submittedAtMs: 1_760_000_000_000 + i * 1000,
        currentObject: { kind: 'page', id: pageId, rev, basisDigest: oldObj.basisDigest },
      }, ['teaching']);
      await storeSettledValue(tx, tick, {
        slotType, key: tid, id: derivationId(stableId('b1-fb', String(i))), deriver: learningToolsMethod, scope: {},
        value: { action: 'companion_reply', message: `回复 ${i}` },
        manifest: parseManifest({
          version: 1, learner, purpose: 'teaching', gatherTick: tick,
          inputs: [{ kind: 'fact', id: tid, rev: 1, accessEpoch: '0', mode: 'following' }],
        }),
        kind: 'publish', previous: null,
      }, { async onSlotChanged() {} });
    }));
  }
  await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, turnOnlyId, 'activity.studyTurn', {
      ...turnBase, sessionId: turnOnlyId, turnOnly: true, answer: '仅此回合密文',
      currentObject: { kind: 'page', id: pageId, rev: 2, basisDigest: objV2!.basisDigest },
    }, ['teaching']);
    await seedStudioFact(tx, tick, privTurnId, 'activity.studyTurn', {
      ...turnBase, sessionId: stableId('b1-priv-sess'), allowBackgroundUnderstanding: true,
      answer: '仅存储未授权讨论',
      currentObject: { kind: 'page', id: pageId, rev: 2, basisDigest: objV2!.basisDigest },
    }, ['storage']);
    await seedStudioFact(tx, tick, curTurnId, 'activity.studyTurn', {
      ...turnBase, sessionId: stableId('b1-cur-sess'), allowBackgroundUnderstanding: true, answer: '当前追问',
      currentObject: { kind: 'page', id: pageId, rev: 2, basisDigest: objV2!.basisDigest },
    }, ['teaching']);
  }));

  // 1) Long paper trajectory (>3 concepts) + historical paper revision label + zero rubric leak.
  const tools = openTools(db, curTurnId, {
    readContext: async (intent, step, expand, query, _methodRef, section, cursor) => {
      const packet = await recallLearnerMemory({
        db, owner: { kind: 'session', id: curTurnId, step: `ctx-${step}` },
        scope: { preference: { context: pageId }, links: [] }, intent, maxBytes: 8192,
        ...(expand ? { expand } : {}), ...(query ? { query } : {}), ...(section ? { section } : {}),
        ...(cursor ? { cursor } : {}), toolRead: true, sessionId: stableId('b1-cur-sess'),
        ownTurn: curTurnId, maySend, authorize,
      });
      if (!packet) return undefined;
      if ('cursorError' in packet && packet.cursorError) return { cursorError: packet.cursorError };
      return packet.bundle;
    },
  });

  const t1 = await execTool(tools, 'open_learning', { refs: attemptId, lens: 'trajectory', part: 'catalog' }, 1);
  expect(t1.ok).toBe(true);
  const item1 = (t1.data as { items: Record<string, unknown>[] }).items[0]!;
  expect(item1.truncated).toBe(true);
  expect(item1.nextCursor).toBeTruthy();
  expect(JSON.stringify(item1)).not.toContain('私密评分细则');

  const t2 = await execTool(tools, 'open_learning', {
    refs: attemptId, lens: 'trajectory', part: 'catalog', cursor: item1.nextCursor,
  }, 2);
  expect(t2.ok).toBe(true);
  const item2 = (t2.data as { items: Record<string, unknown>[] }).items[0]!;
  expect(item2.truncated).toBe(false);
  const allSamples = [
    ...((item1.samples as { sample: string; historicalRevision?: boolean; paperRev?: number }[]) ?? []),
    ...((item2.samples as { sample: string; historicalRevision?: boolean; paperRev?: number }[]) ?? []),
  ];
  expect(new Set(allSamples.map(s => s.sample)).size).toBe(allSamples.length);
  expect(allSamples.every(s => s.historicalRevision === true && s.paperRev === 1)).toBe(true);

  // 2) Submission raw catalog pagination (24 + 2 = 26).
  const raw1 = await execTool(tools, 'open_learning', { refs: attemptId, lens: 'raw', part: 'catalog' }, 3);
  type RawCatItem = { samples: { number: number }[]; truncated: boolean; nextCursor?: string };
  const rItem1 = (raw1.data as { items: RawCatItem[] }).items[0]!;
  expect(rItem1.samples).toHaveLength(24);
  expect(rItem1.truncated).toBe(true);
  const raw2 = await execTool(tools, 'open_learning', {
    refs: attemptId, lens: 'raw', part: 'catalog', cursor: rItem1.nextCursor,
  }, 4);
  const rItem2 = (raw2.data as { items: { samples: { number: number }[]; truncated: boolean }[] }).items[0]!;
  expect(rItem2.samples.map(s => s.number)).toEqual([25, 26]);
  expect(rItem2.truncated).toBe(false);

  // 3) Cross-version discussion history via read_context + cursor + isolation + fail-closed hold.
  const c1 = await execTool(tools, 'read_context', { intent: 'history', section: 'discussion' }, 5);
  expect(c1.ok).toBe(true);
  type DiscRow = {
    id: string; objectRev: number; currentObjectRev: number; historicalVersion: boolean; versionNote?: string;
  };
  const b1 = c1.data as { data: { chronicle?: DiscRow[] }; truncated?: boolean; nextCursor?: string };
  expect(b1.data.chronicle).toHaveLength(6);
  expect(b1.truncated).toBe(true);
  expect(b1.nextCursor).toBeTruthy();

  const c2 = await execTool(tools, 'read_context', {
    intent: 'history', section: 'discussion', cursor: b1.nextCursor,
  }, 6);
  expect(c2.ok).toBe(true);
  const b2 = c2.data as typeof b1;
  expect(b2.data.chronicle).toHaveLength(2);
  expect(b2.truncated).toBe(false);
  const allDisc = [...(b1.data.chronicle ?? []), ...(b2.data.chronicle ?? [])];
  expect(new Set(allDisc.map(d => d.id)).size).toBe(8);
  expect(allDisc.map(d => d.id)).not.toContain(turnOnlyId);
  expect(allDisc.map(d => d.id)).not.toContain(privTurnId);
  const hist = allDisc.filter(d => d.objectRev === 1);
  expect(hist).toHaveLength(4);
  expect(hist.every(
    d => d.historicalVersion === true && d.currentObjectRev === 2 && Boolean(d.versionNote),
  )).toBe(true);

  // C6: read_context({ intent: 'history', cursor }) without section skips inventory & history domains on page 2+.
  const h1 = await execTool(tools, 'read_context', { intent: 'history' }, 7);
  expect(h1.ok).toBe(true);
  const h1Data = h1.data as { nextCursor?: string };
  expect(h1Data.nextCursor).toBeTruthy();
  const h2 = await execTool(tools, 'read_context', { intent: 'history', cursor: h1Data.nextCursor }, 8);
  expect(h2.ok).toBe(true);
  const h2Data = h2.data as { data: { chronicle?: { kind?: string; objectRev?: number }[]; inventory?: unknown[] } };
  expect(h2Data.data.inventory).toBeUndefined();
  expect(h2Data.data.chronicle).toHaveLength(2);
  expect(h2Data.data.chronicle?.every(row => row.objectRev !== undefined)).toBe(true);

  // Real memoryHold schema ({ target, held: true }) invalidates discussion cursor & hides held turn (C1).
  await db.tx({ learner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, stableId('b1-disc-hold'), memoryHoldType, {
      target: priorTurns[0]!, held: true,
    }, ['storage']),
  ));
  const afterHold = await execTool(tools, 'read_context', {
    intent: 'history', section: 'discussion', cursor: b1.nextCursor,
  }, 9);
  expect(afterHold).toMatchObject({ ok: false, code: 'basis_stale' });
  const fresh1 = await execTool(tools, 'read_context', { intent: 'history', section: 'discussion' }, 10);
  const f1 = fresh1.data as typeof b1;
  const fresh2 = f1.nextCursor
    ? await execTool(tools, 'read_context', { intent: 'history', section: 'discussion', cursor: f1.nextCursor }, 11)
    : undefined;
  const f2 = fresh2?.data as typeof b1 | undefined;
  const visibleIds = [...(f1.data.chronicle ?? []), ...(f2?.data.chronicle ?? [])].map(d => d.id);
  expect(visibleIds).toHaveLength(7);
  expect(visibleIds).not.toContain(priorTurns[0]);
});

studioPgTest('MAN-633 B1 full domain coverage & zero cross-surface unauthorized leak', async db => {
  const now = '2026-10-10T10:00:00.000Z';
  const conceptId = stableId('b1-dom-concept');
  const pageId = stableId('b1-dom-page');
  const paperId = stableId('b1-dom-paper');
  const attemptId = stableId('b1-dom-attempt');
  const pendAttemptId = stableId('b1-dom-pend-attempt');
  const corrId = stableId('b1-dom-corr');
  const rebId = stableId('b1-dom-reb');
  const privRebId = stableId('b1-dom-priv-reb');
  const selfEvalId = stableId('b1-dom-self-eval');
  const privSelfEvalId = stableId('b1-dom-priv-self-eval');
  const dogEarId = stableId('b1-dom-dog-ear');
  const privDogEarId = stableId('b1-dom-priv-dog-ear');
  const takeawayId = stableId('b1-dom-takeaway');
  const privTakeawayId = stableId('b1-dom-priv-takeaway');
  const enc1Id = stableId('b1-dom-enc-1');
  const enc2Id = stableId('b1-dom-enc-2');
  const curiosityEncId = stableId('b1-dom-cur-enc');
  const arcId = stableId('b1-dom-arc');
  const dirId = stableId('b1-dom-dir');
  const bgDirId = stableId('b1-dom-bg-dir');
  const roomTurnId = stableId('b1-dom-room-turn');
  const roomId = stableId('b1-dom-room');
  const propTargetId = stableId('b1-dom-prop-target');
  const privPropTargetId = stableId('b1-dom-priv-prop-target');
  const paper = workbookPaper({
    title: '二次函数练习', savedAt: now,
    questions: [{ id: 'q1', prompt: '求顶点坐标', kind: 'exact', answers: ['(1,0)'], conceptIds: [factId(conceptId)] }],
  });
  const mkAttempt = (requestId: string) => ({
    paperId, paper, requestId, paperRev: 1, submittedAt: now,
    gradingVersion: 'workbook-v2', ...gradeWorkbook(paper, { q1: '(0,0)' }),
  });

  await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, conceptId, 'content.asset', {
      kind: 'concept', title: '二次函数顶点', blocks: [{ id: 'c1', parentId: null, body: { kind: 'text', text: '配方法' } }],
    }, ['teaching']);
    await seedStudioFact(tx, tick, pageId, 'content.textbookPage', {
      title: '二次函数讲义', blocks: [{ id: 'blk-1', parentId: null, body: { kind: 'text', text: '顶点公式' } }],
    }, ['teaching']);
    await seedStudioFact(tx, tick, paperId, 'activity.workbookPaper', paper, ['teaching']);
  }));
  await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
    await tx.insert('commands', [attemptId, pendAttemptId].map(cid => ({
      learner_id: learner, id: cid, type: 'activity.submitWorkbookAttempt',
      input: JSON.stringify({ input: { data: { submittedAt: now } } }), state: 'done', tick,
    })));
    await seedStudioFact(tx, tick, attemptId, 'activity.workbookAttempt', mkAttempt('attempt-req-1'), ['teaching']);
    await seedStudioFact(tx, tick, pendAttemptId, 'activity.workbookAttempt', mkAttempt('attempt-req-2'), ['teaching']);
  }));
  await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, corrId, 'activity.workbookCorrection', {
      paperId, attempt: { id: attemptId, rev: 1 }, itemId: 'q1',
      correctedAnswer: '(1,0)', note: '补上负号', accessEpoch: '0', correctedAt: now, verdict: 'correct',
    }, ['teaching']);
    await seedStudioFact(tx, tick, rebId, 'learner.cognitiveRebuttal', {
      kind: 'feel_solid_verify', conceptId, declaredAt: now, note: '配方法已熟练掌握',
    }, ['teaching']);
    await seedStudioFact(tx, tick, privRebId, 'learner.cognitiveRebuttal', {
      kind: 'execution_slip', conceptId, declaredAt: now, note: '未授权反驳密文',
    }, ['storage']);
    await seedStudioFact(tx, tick, selfEvalId, 'learner.workbookSelfEvaluation', {
      paperId, attemptId, itemId: 'q1', verdict: 'partial', note: '公式记得但符号错',
      attemptRef: { id: attemptId, rev: 1, accessEpoch: '0' }, recordedAt: now,
    }, ['teaching']);
    await seedStudioFact(tx, tick, privSelfEvalId, 'learner.workbookSelfEvaluation', {
      paperId, attemptId, itemId: 'q1', verdict: 'need_help', note: '私密自评密文',
      attemptRef: { id: attemptId, rev: 1, accessEpoch: '0' }, recordedAt: now,
    }, ['storage']);
    await seedStudioFact(tx, tick, dogEarId, 'learner.preference', {
      text: '顶点式配方法要重点看', scope: { activity: textbookDogEarActivity, context: pageId, subject: 'blk-1' },
    }, ['teaching']);
    await seedStudioFact(tx, tick, privDogEarId, 'learner.preference', {
      text: '未授权折角密文', scope: { activity: textbookDogEarActivity, context: pageId, subject: 'blk-1' },
    }, ['storage']);
    const mkEnc = (createdAt: string, key = 'vertex') => ({
      key, lang: 'en', day: '2026-10-10', createdAt,
      signal: { outcome: 'incorrect', hintUsed: false, latencyMs: 1200, taskMode: 'recall', sourceOrigin: 'personal' },
    });
    await seedStudioFact(tx, tick, enc1Id, 'learner.vocabEncounter', mkEnc('2026-10-10T09:00:00.000Z'), ['teaching']);
    await seedStudioFact(tx, tick, enc2Id, 'learner.vocabEncounter', mkEnc('2026-10-10T09:05:00.000Z'), ['teaching']);
    await seedStudioFact(tx, tick, curiosityEncId, 'learner.vocabEncounter', {
      ...mkEnc('2026-10-10T09:06:00.000Z', 'curiosity_secret'), curiosityWilderness: true,
    }, ['teaching', 'curiosity']);
    await seedStudioFact(tx, tick, arcId, 'plan.campaignArc', {
      manualOverride: 'sprint', weeklyAvailableHours: 8, weeksRemaining: 3,
      exams: [{ ref: 'midterm', date: '2026-10-30', title: '期中考试', major: true }],
    }, ['teaching']);
    await seedStudioFact(tx, tick, dirId, 'companion.standingDirective', {
      text: '遇到符号错先提醒画数轴', status: 'active', match: { kind: 'any_delta' }, fireCount: 1,
    }, ['teaching']);
    await seedStudioFact(tx, tick, bgDirId, 'companion.standingDirective', {
      text: '仅后台研究嘱托密文', status: 'active', match: { kind: 'any_delta' }, fireCount: 0,
    }, ['storage', 'background-research']);
    await seedStudioFact(tx, tick, roomTurnId, 'activity.studyTurn', {
      sessionId: roomTurnId, parentId: null, caseId: 'companion', answer: '开始配方法课堂',
      model: 'm', baseUrl: 'http://127.0.0.1:9/v1',
      classroom: { mode: 'start', evidence: [] },
    }, ['teaching']);
    await seedStudioFact(tx, tick, roomId, 'activity.classroom', {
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
    }, ['teaching']);
    await seedStudioFact(tx, tick, propTargetId, 'content.textbookPage', {
      title: '公开提案目标页', blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '公开内容' } }],
    }, ['teaching']);
    await seedStudioFact(tx, tick, privPropTargetId, 'content.textbookPage', {
      title: '私密提案目标页', blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '私密内容' } }],
    }, ['storage']);
    const okPropCmd = stableId('b1-prop-ok');
    const privPropCmd = stableId('b1-prop-priv');
    await tx.insert('commands', [
      {
        learner_id: learner, id: okPropCmd, type: 'content.saveTextbookPage',
        input: JSON.stringify({ purpose: 'teaching', id: propTargetId }), state: 'proposed', tick,
      },
      {
        learner_id: learner, id: privPropCmd, type: 'content.saveTextbookPage',
        input: JSON.stringify({ purpose: 'teaching', id: privPropTargetId }), state: 'proposed', tick,
      },
    ]);
    await tx.insert('proposals', [
      {
        learner_id: learner, command_id: okPropCmd, input: JSON.stringify({ id: propTargetId }),
        state: 'pending', created_tick: tick,
      },
      {
        learner_id: learner, command_id: privPropCmd, input: JSON.stringify({ id: privPropTargetId }),
        state: 'pending', created_tick: tick,
      },
    ]);
  }));
  await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
    const baseBinding = {
      paperId: factId(paperId), attempt: { id: factId(attemptId), rev: 1 as Revision },
      itemId: 'q1', requestId: 'takeaway-req-1', savedAt: now,
    };
    const cWitness = { id: factId(conceptId), rev: 1, accessEpoch: '0' as Tick };
    await seedStudioFact(tx, tick, takeawayId, ownWordsClaimType,
      ownWordsClaim({ ...baseBinding, text: '配方先提系数再补半平方' }, cWitness, '0' as Tick), ['teaching']);
    await seedStudioFact(tx, tick, privTakeawayId, ownWordsClaimType,
      ownWordsClaim({ ...baseBinding, requestId: 'takeaway-req-2', text: '未授权口诀密文' }, cWitness, '0' as Tick),
      ['storage']);
  }));

  const turn = stableId('b1-dom-turn');
  const tools = openTools(db, turn, {
    readContext: async (intent, step, expand, query, _methodRef, section, cursor) => {
      const packet = await recallLearnerMemory({
        db, owner: { kind: 'session', id: turn, step: `dom-${step}` },
        scope: { preference: {}, links: [] }, intent, maxBytes: 12_288,
        ...(expand ? { expand } : {}), ...(query ? { query } : {}), ...(section ? { section } : {}),
        ...(cursor ? { cursor } : {}), toolRead: true, maySend, authorize,
      });
      if (!packet) return undefined;
      if ('cursorError' in packet && packet.cursorError) return { cursorError: packet.cursorError };
      return packet.bundle;
    },
  });

  // Search & open classroom: handout rev visible, unpresented block blocked (anti-spoiler).
  const roomSearch = await execTool(tools, 'search_learning', { kind: 'classroom' }, 1);
  expect((roomSearch.data as { results: { id: string }[] }).results.map(r => r.id)).toContain(roomId);
  const roomOpen = await execTool(tools, 'open_learning', { refs: roomId, part: 'block:h1' }, 2);
  expect(roomOpen.ok).toBe(true);
  expect(JSON.stringify(roomOpen.data)).toContain('展示给学生的例题');
  expect(JSON.stringify(roomOpen.data)).not.toContain('严禁剧透');
  const hiddenBlock = await execTool(tools, 'open_learning', { refs: roomId, part: 'block:h2' }, 3);
  expect(hiddenBlock.ok).toBe(false);

  // Search each newly wired read-only kind & verify zero leak of storage/curiosity/bg-only peers.
  for (const [step, kind, expectedId, forbidden] of [
    [4, 'correction', corrId, ''],
    [5, 'rebuttal', rebId, privRebId],
    [6, 'self_evaluation', selfEvalId, privSelfEvalId],
    [7, 'dog_ear', dogEarId, privDogEarId],
    [8, 'takeaway', takeawayId, privTakeawayId],
    [9, 'memorize', enc1Id, curiosityEncId],
    [10, 'posture', arcId, ''],
    [11, 'directive', dirId, bgDirId],
  ] as const) {
    const res = await execTool(tools, 'search_learning', { kind }, step);
    expect(res.ok).toBe(true);
    const ids = (res.data as { results: { id: string }[] }).results.map(r => r.id);
    expect(ids).toContain(expectedId);
    if (forbidden) expect(ids).not.toContain(forbidden);
  }

  // read_context posture, directives, progress, reflections.
  const posture = await execTool(tools, 'read_context', { intent: 'planning', section: 'posture' }, 12);
  const postureJson = JSON.stringify(posture.data);
  expect(postureJson).toContain(arcId);
  expect(postureJson).toContain(pendAttemptId);
  expect(postureJson).toContain('memorize_summary');
  expect(postureJson).not.toContain('curiosity_secret');

  const dirs = await execTool(tools, 'read_context', { intent: 'planning', section: 'directives' }, 13);
  const dirsJson = JSON.stringify(dirs.data);
  expect(dirsJson).toContain(dirId);
  expect(dirsJson).not.toContain('仅后台研究嘱托密文');

  const prog = await execTool(tools, 'read_context', { intent: 'execution', section: 'progress' }, 14);
  const progJson = JSON.stringify(prog.data);
  expect(progJson).toContain(propTargetId);
  expect(progJson).not.toContain(privPropTargetId);

  const refl = await execTool(tools, 'read_context', { intent: 'history', section: 'reflections' }, 15);
  const reflJson = JSON.stringify(refl.data);
  expect(reflJson).toContain(rebId);
  expect(reflJson).toContain(selfEvalId);
  expect(reflJson).toContain(dogEarId);
  expect(reflJson).toContain(takeawayId);
  expect(reflJson).not.toContain('未授权反驳密文');
  expect(reflJson).not.toContain('私密自评密文');
  expect(reflJson).not.toContain('未授权折角密文');
  expect(reflJson).not.toContain('未授权口诀密文');

  // S4: curiosity-isolated correction must NOT suppress pending_correction on pendAttemptId.
  const curCorrId = stableId('b1-dom-cur-corr');
  await db.tx({ learner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, curCorrId, 'activity.workbookCorrection', {
      paperId, attempt: { id: pendAttemptId, rev: 1 }, itemId: 'q1',
      correctedAnswer: '(1,0)', note: '好奇心隔离订正', accessEpoch: '0',
      correctedAt: now, verdict: 'correct', curiosityWilderness: true,
    }, ['teaching', 'curiosity']),
  ));
  const postureAfterCurCorr = await execTool(tools, 'read_context', { intent: 'planning', section: 'posture' }, 17);
  expect(JSON.stringify(postureAfterCurCorr.data)).toContain(pendAttemptId);

  // S3: pending proposal with visible id + nested held/storage-only paperId is skipped fail-closed.
  const nestedPropCmd = stableId('b1-prop-nested-priv');
  const nestedPrivPaper = stableId('b1-prop-nested-paper');
  await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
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
  }));
  const progNested = await execTool(tools, 'read_context', { intent: 'execution', section: 'progress' }, 18);
  expect(JSON.stringify(progNested.data)).not.toContain(nestedPropCmd);

  // S2: classroom with held manifest input OR revoked/held handout questionRef/submissionRef is refused.
  const planInputId = stableId('b1-s2-plan-input');
  const planRoomTurn = stableId('b1-s2-plan-turn');
  const planRoomId = stableId('b1-s2-plan-room');
  const planDerivId = derivationId(stableId('b1-s2-plan-deriv'));
  const refQId = stableId('b1-s2-bank-q');
  const refSubId = stableId('b1-s2-sub');
  const refRoomTurn = stableId('b1-s2-ref-turn');
  const refRoomId = stableId('b1-s2-ref-room');
  const subRoomTurn = stableId('b1-s2-sub-turn');
  const subRoomId = stableId('b1-s2-sub-room');
  await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, planInputId, 'content.asset', {
      kind: 'concept', title: '受限输入概念',
      blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '输入' } }],
    }, ['teaching']);
    await seedStudioFact(tx, tick, planRoomTurn, 'activity.studyTurn', {
      sessionId: planRoomTurn, parentId: null, caseId: 'companion', answer: '开课',
      model: 'm', baseUrl: 'http://127.0.0.1:9/v1', classroom: { mode: 'start', evidence: [] },
    }, ['teaching']);
    await storeSettledValue(tx, tick, {
      kind: 'publish', previous: null, id: planDerivId, slotType, key: planRoomTurn,
      deriver: 'activity/evidence-tutor', scope: { turn: planRoomTurn }, value: { classroomPlan: ['步骤一'] },
      manifest: parseManifest({
        version: 1, learner, purpose: 'teaching', gatherTick: tick,
        inputs: [{ kind: 'fact', id: planInputId, rev: 1, accessEpoch: '0' as Tick, mode: 'pinned' }],
      }),
    }, { async onSlotChanged() {} });
    await seedStudioFact(tx, tick, planRoomId, 'activity.classroom', {
      version: 2, topic: '带计划输入课堂', minutes: 15, sessionId: planRoomTurn, status: 'active',
      lastTurnId: planRoomTurn, plans: [{ turnId: planRoomTurn, derivationId: planDerivId }],
      steps: [{ id: 's1', title: '步骤一', status: 'presented', turnId: planRoomTurn }],
    }, ['teaching']);
    await seedStudioFact(tx, tick, refQId, 'content.asset', {
      kind: 'question', title: '题库原题',
      blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '1+1=?' } }],
    }, ['teaching']);
    await seedStudioFact(tx, tick, refRoomTurn, 'activity.studyTurn', {
      sessionId: refRoomTurn, parentId: null, caseId: 'companion', answer: '开课',
      model: 'm', baseUrl: 'http://127.0.0.1:9/v1', classroom: { mode: 'start', evidence: [] },
    }, ['teaching']);
    await seedStudioFact(tx, tick, refRoomId, 'activity.classroom', {
      version: 2, topic: '带题库引用课堂', minutes: 15, sessionId: refRoomTurn, status: 'active',
      lastTurnId: refRoomTurn, plans: [],
      steps: [{ id: 'q1', title: '例题', status: 'presented', turnId: refRoomTurn }],
      handout: {
        version: 2, rev: 1, blocks: [{
          id: 'q1', kind: 'question', title: '例题', status: 'presented',
          questionRef: { id: refQId, rev: 1, source: 'iqdb' },
          snapshot: { prompt: '1+1=?', kind: 'short-answer' },
        }],
      },
    }, ['teaching']);
    await seedStudioFact(tx, tick, subRoomTurn, 'activity.studyTurn', {
      sessionId: subRoomTurn, parentId: null, caseId: 'companion', answer: '开课',
      model: 'm', baseUrl: 'http://127.0.0.1:9/v1', classroom: { mode: 'start', evidence: [] },
    }, ['teaching']);
    await seedStudioFact(tx, tick, refSubId, 'activity.interactiveCheck', {
      checkId: refSubId, sessionId: subRoomTurn, turnId: subRoomTurn, conceptIds: [],
      intent: 'micro_check', promptSummary: '检查', response: { skipped: false },
      outcome: 'correct', occurredAt: now,
    }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, subRoomId, 'activity.classroom', {
      version: 2, topic: '带作答引用课堂', minutes: 15, sessionId: subRoomTurn, status: 'active',
      lastTurnId: subRoomTurn, plans: [],
      steps: [{ id: 'q1', title: '例题', status: 'presented', turnId: subRoomTurn }],
      handout: {
        version: 2, rev: 1, blocks: [{
          id: 'q1', kind: 'question', title: '例题', status: 'answered',
          submissionRef: { id: refSubId, rev: 1 },
          snapshot: { prompt: '1+1=?', kind: 'short-answer' },
        }],
      },
    }, ['teaching']);
  }));
  expect((await execTool(tools, 'open_learning', { refs: planRoomId }, 19)).ok).toBe(true);
  expect((await execTool(tools, 'open_learning', { refs: refRoomId }, 20)).ok).toBe(true);
  expect((await execTool(tools, 'open_learning', { refs: subRoomId }, 21)).ok).toBe(true);
  await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, stableId('b1-s2-hold-input'), memoryHoldType, {
      target: planInputId, held: true,
    }, ['storage']);
    await seedStudioFact(tx, tick, stableId('b1-s2-hold-sub'), memoryHoldType, {
      target: refSubId, held: true,
    }, ['storage']);
  }));
  await mutateFactAccess(db, refQId, { purpose: ['storage'], bumpEpoch: true });
  expect((await execTool(tools, 'open_learning', { refs: planRoomId }, 22)).ok).toBe(false);
  expect((await execTool(tools, 'open_learning', { refs: refRoomId }, 23)).ok).toBe(false);
  expect((await execTool(tools, 'open_learning', { refs: subRoomId }, 24)).ok).toBe(false);

  // carePause gates progress region cleanly.
  await db.tx({ learner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, stableId('care-pause', learner), 'companion.carePause', {
      active: true, reason: '休息中', pausedAt: now,
    }, ['storage']),
  ));
  const pausedProg = await execTool(tools, 'read_context', { intent: 'execution', section: 'progress' }, 25);
  expect(JSON.stringify(pausedProg.data)).not.toContain(propTargetId);
});
