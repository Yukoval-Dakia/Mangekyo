import { expect, vi } from 'vitest';
import { factId, isFactUnavailable, listEffectRows, listWorkRows } from '@mangekyo/kernel/host-api';
import { readConceptAttemptEvidence } from '@mangekyo/module-activity/views/concept-evidence';
import { arithmeticPracticePaperId, practiceCustodyId } from '@mangekyo/module-activity/views/sealed-practice';
import { closedPosttest } from '@mangekyo/module-activity/views/retention-posttest';
import { openRetention } from '../../research/retention.ts';
import { runSandbox } from '@mangekyo/teaching/agent-tools';
import { learningPythonReadLabel } from '@mangekyo/teaching/question-read-receipts';
import { studioLearner } from '../../core/identity.ts';
import { loadAuthorizedRecordFlowSnapshot } from '../../core/record-flow.ts';
import { collectCalibration } from '../../companion/metacognitive-evidence.ts';
import { openWorkspaceAccess } from '../../companion/workspace-access.ts';
import { openLearningTestTools } from '../../companion/test/companion-test-helpers.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import {
  displayPaperItems, expectNoLeaks, lockedWrite, mutateFactAccess, seedStudioBatch, seedStudioFact, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { readMasterySnapshot } from '../../knowledge/graph-mastery-read.ts';
import {
  companionHolder, conceptId, fixture, id, linkedQuestion, paperId, linkSource, saveSource, scopedPython,
  seedPaperAttempt, sourcedQuestion,
} from './workbook-evidence.ts';

const purpose = 'teaching';
type Exercise = Awaited<ReturnType<typeof fixture>>;

async function combination(base: Exercise) {
  const other = id('second');
  await base.createConcept('second', other, '第二概念');
  const { item, source } = await sourcedQuestion(base, 'new', '解 2x+1=5');
  await linkSource(base.send, source, 'new-a');
  await linkSource(base.send, source, 'new-b', other);
  return { ...item, conceptIds: [conceptId, other] };
}

const calibration = (base: Exercise, focusId: string, submittedAtMs = Date.parse(base.now)) =>
  base.host.snapshot(tx => collectCalibration(tx, { focusId, guard: { localHour: 12 }, submittedAtMs }));

for (const swap of [false, true]) {
  studioPgTest(`MAN-557/584 同刻不同提交与同卷换号共用前史 (swap=${swap})`, async db => {
    const base = await fixture(db);
    const a = await linkedQuestion(base);
    const b = await combination(base);
    const [x, y] = swap ? [b, a] : [a, b];
    const { paper } = await seedPaperAttempt(base, {
      paperKey: 'both', attemptKey: swap ? 's2' : 's1', questions: [x, { ...y, id: 'q2' }], display: ['q1', 'q2'],
      answer: swap ? { q1: '2', q2: '1' } : { q1: '1', q2: '2' }, grant: true,
    });
    const same = await seedPaperAttempt(base, {
      paperKey: 'same', attemptKey: swap ? 's1' : 's2', questions: [a], display: ['q1'], grant: true,
    });
    const tools = openLearningTestTools(db, id('paired'), { saveBelief: async () => '', onDelivered() {} });
    const query = { method: 'evidence_slice' as const, args: { paper_ids: [paper, same.paper] } };
    const result = await tools.preparePython([query], 1);
    if (!result.ok) throw new Error(JSON.stringify(result));
    const item = { item_novelty: 'isomorphic', help_level: 'independent' };
    // 后提交的同源重做已有判分反馈，即使作答时间相同也不能推断独立。
    expect(result.values[0]).toMatchObject({
      omissions: [{ ref: { id: same.attempt }, item_id: 'q1', reason: 'unwitnessed-independence' }],
      events: [item, item],
    });
    const state = await calibration(base, conceptId);
    expect(state?.recentIndependentSuccess).not.toBe(true);
    expect(state?.independentTransferSolved).not.toBe(true);
  });
}

studioPgTest('MAN-584 新题版的新组合完整独立答对才确认迁移，撤权后不得沿用', async db => {
  const base = await fixture(db);
  const prior = await seedPaperAttempt(base, {
    paperKey: 'old', attemptKey: 'before', questions: [await linkedQuestion(base)], display: ['q1'],
    submittedAt: new Date(Date.parse(base.now) - 60_000).toISOString(), grant: true,
  });
  const question = await combination(base);
  const { attempt } = await seedPaperAttempt(base, {
    paperKey: 'new-paper', attemptKey: 'after', display: ['q1'], answer: '2', grant: true, questions: [question],
  });
  const inspect = () => calibration(base, attempt);
  const result = await inspect();
  expect(result).toMatchObject({ recentIndependentSuccess: true, independentTransferSolved: true });
  expect(result?.basis.map(w => w.fact.ref.id)).toEqual(expect.arrayContaining([
    attempt, prior.attempt, prior.paper, question.sourceQuestionRef.id, id('new-a'), id('new-b'), id('second'),
  ]));
  await mutateFactAccess(db, prior.attempt, { purpose: ['storage'], bumpEpoch: true });
  expect((await inspect())?.independentTransferSolved).not.toBe(true);
});

studioPgTest('MAN-631 校准复核新旧概念的上游授权并保留实际读取模式', async db => {
  const base = await fixture(db);
  const { host, send, question, createConcept } = base;
  const modern = id('modern');
  const legacy = id('legacy');
  await createConcept('modern', modern, '方程变形', conceptId);
  await send('activity.saveWorkspaceEntry', 'legacy', {
    id: legacy, entry: { kind: 'concept', title: '旧知识点', body: '代数', tags: [], links: [] },
    basis: [{ id: conceptId, rev: 1, epoch: '0' }],
  }, purpose);
  const { attempt } = await seedPaperAttempt(base, {
    paperKey: 'legacy-paper', attemptKey: 'answer', questions: [{ ...question, conceptIds: [legacy] }],
    display: [question.id], grant: true,
  });
  const inspect = (deny = false) => host.snapshot(async tx => {
    const modes = [];
    for (const focusId of [modern, attempt]) {
      const result = await collectCalibration(tx, {
        focusId, guard: { localHour: 12 }, maySend: fact => !deny || fact.ref.id !== conceptId,
      });
      modes.push(result?.basis.filter(w => w.fact.ref.id === conceptId).map(w => w.mode));
    }
    return modes;
  });
  const allowed = [['pinned'], ['following']], blocked = [undefined, undefined];
  expect([await inspect(), await inspect(true)]).toEqual([allowed, blocked]);
  const hold = await companionHolder(db);
  for (const held of [true, false]) {
    await hold('hold-' + held, conceptId, held);
    expect(await inspect()).toEqual(held ? blocked : allowed);
  }
  await mutateFactAccess(db, conceptId, { purpose: ['storage'], bumpEpoch: true });
  expect(await inspect()).toEqual(blocked);
});

studioPgTest('MAN-631 仅有受助作答时，校准保留确定概念的题目边及其依据', async db => {
  const context = await fixture(db);
  const { host, send, workbook, savePaper, submit, now } = context;
  const { conceptIds: _, ...question } = await linkedQuestion(context);
  await linkSource(send, await saveSource(send, '另一题', 'other'), 'unused');
  const paper = id('linked'), focusId = id('helped'), issuance = { id: paper, rev: 1 };
  await savePaper('linked', paper, [question]);
  await displayPaperItems(workbook, paper, 1, [question.id]);
  await send('activity.recordHelpExposure', 'hint', {
    id: id('hint'), data: {
      kind: 'displayed', mount: { activityId: paper, issuance, item: { itemId: question.id } },
      alsoAppliesTo: [], content: issuance, step: { kind: 'hint_l1', order: 1 },
    },
  });
  // 普通提示默认仅存储。为教学读取同时授权当前记录和固定的首版回执。
  await mutateFactAccess(db, id('hint'), { purpose: ['storage', purpose] });
  await db.tx({ learner: studioLearner }, tx => tx.query(
    'UPDATE fact_revs SET purpose=$3 WHERE learner_id=$1 AND fact_id=$2 AND rev=1',
    [studioLearner, id('hint'), ['storage', purpose]],
  ));
  await submit('helped', paper);
  await workbook.setTeaching(paper, focusId, { paperRev: 1, attemptRev: 1, enabled: true });
  const graph = await host.snapshot(tx => readMasterySnapshot(tx, purpose, async () => {}, now));
  expect(graph.attempts).toMatchObject([{ conceptId, exposure: 'exposed' }]);
  const result = await host.snapshot(tx => collectCalibration(tx, { focusId, guard: { localHour: 12 } }));
  expect(result?.targetConceptState).toBe('untested');
  const basis = result?.basis.map(({ fact, mode }) => [fact.ref.id, mode]);
  expect(basis).toEqual(expect.arrayContaining([
    [id('target'), 'following'], [conceptId, 'pinned'], [conceptId, 'following'], [id('note'), 'pinned'],
  ]));
  expect(result?.basis.map(w => w.fact.ref.id)).not.toContain(id('unused'));
});

studioPgTest('MAN-616 工作区无槽概念按本人的独立作答复用图谱投影', async db => {
  const base = await fixture(db);
  const [capture] = await loadStudioTestModules('capture');
  await using python = scopedPython();
  const access = openWorkspaceAccess(db, base.activity, base.content, capture, base.plan, undefined, python);
  expect((await access.flow(conceptId)).mastery.independentCount ?? 0).toBe(0);
  const first = await base.firstAnswer('2');
  await seedPaperAttempt(base, {
    paperKey: 'second-paper', attemptKey: 'second', questions: [await linkedQuestion(base)],
    display: ['q1'], answer: '1',
  });
  expect((await access.flow(conceptId)).mastery).toMatchObject({
    beliefState: 'observed', independentCount: 2, evidenceCount: 2, retrievability: expect.any(Number),
  });
  await (await companionHolder(db))('pause', first, true);
  expect((await access.flow(conceptId)).mastery.independentCount ?? 0).toBeLessThan(2);
});

studioPgTest('MAN-631 无关提交跨过窗口，Agent、记录流与图谱仍以同一原卷独立作答为证', async db => {
  const { host, workbook, firstAnswer, now, paper, question } = await fixture(db);
  const focusId = await firstAnswer();
  await workbook.setTeaching(paperId, focusId, { paperRev: 1, attemptRev: 1, enabled: true });
  const unrelated = { ...paper, questions: [{ ...question, conceptIds: [] }] };
  const original = await host.snapshot(tx => host.read(tx, purpose).fact(focusId, { mode: 'following' }));
  const time = Date.parse(now);
  const inspect = () => host.snapshot(async tx => {
    const guard = { localHour: 12 };
    const agent = await collectCalibration(tx, { guard, focusId, submittedAtMs: time });
    const graph = await readMasterySnapshot(tx, purpose, async () => {}, now);
    const { snap } = await loadAuthorizedRecordFlowSnapshot(tx, {
      purpose, workbookEvidence: 'mastery', learningAsOfMs: time,
    });
    return {
      outcome: agent?.recentOutcome, sources: agent?.basis.map(w => w.fact.ref.id),
      graph: graph.attempts.map(row => [row.submission.id, row.outcome]),
      papers: [...graph.paperCandidates.keys()], flow: snap.masteryByConcept?.get(conceptId),
      basis: snap.masteryBasisByConcept?.get(conceptId),
    };
  });
  const target = await inspect();
  expect(target).toMatchObject({
    outcome: 'incorrect', sources: expect.arrayContaining([focusId, paperId]),
    graph: [[focusId, 'incorrect']], papers: [paperId], flow: { independentCount: 1, level: 'fragile' },
    basis: expect.arrayContaining([focusId]),
  });
  let count = 1;
  for (const total of [255, 256, 257, 640]) {
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      const papers = [], attempts = [];
      while (count < total) {
        const key = String(count++).padStart(12, '0');
        const other = factId('00000000000000' + key);
        if (count <= 257) papers.push({ id: other, data: unrelated });
        const requestId = id('other-' + key);
        attempts.push({ id: requestId, data: {
          ...original.value as object, requestId, paper: unrelated,
          paperId: count <= 257 ? other : factId('00000000000000000000000001'),
        } });
      }
      if (papers.length) await seedStudioBatch(tx, tick, 'activity.workbookPaper', papers, [purpose]);
      await seedStudioBatch(tx, tick, original.type, attempts, [purpose]);
    }));
    expect(await inspect()).toEqual(target);
  }
  await host.snapshot(async tx => {
    const evidence = await readConceptAttemptEvidence(tx, host.read(tx, purpose), [], isFactUnavailable, {
      purpose, limit: 256,
    });
    expect(evidence.windowTruncated).toBe(true);
  });
  await mutateFactAccess(db, paperId, { purpose: ['storage'], bumpEpoch: true });
  expect(await inspect()).toMatchObject({ outcome: undefined, graph: [], papers: [] });
});

studioPgTest('MAN-631 同卷题位直绑及多条目标边只算一次，撤权后不得沿边恢复', async db => {
  const context = await fixture(db);
  const { send, host, now } = context;
  const question = await linkedQuestion(context);
  await linkSource(send, { id: id('source'), rev: 1, accessEpoch: '0' }, 'second-edge');
  const { paper } = await seedPaperAttempt(context, {
    paperKey: 'linked', attemptKey: 'test', questions: [question], display: ['q1'], grant: true,
  });
  const denied = new Set<string>();
  const original = await host.snapshot(tx => host.read(tx, purpose).fact(id('test'), { mode: 'following' }));
  await lockedWrite(db, async (tx, tick) => {
    for (let i = 0; i < 256; i++) {
      const prefix = String(i).padStart(25, '0');
      const p = factId(prefix + '0'), a = factId(prefix + '1');
      denied.add(p);
      denied.add(a);
      await seedStudioFact(tx, tick, p, 'activity.workbookPaper', { ...context.paper, questions: [question] });
      await seedStudioFact(tx, tick, a, original.type, { ...original.value as object, paperId: p, requestId: a });
    }
  });
  const permits = (f: { ref: { id: string } }) => !denied.has(f.ref.id);
  const agent = await host.snapshot(tx => collectCalibration(tx, {
    focusId: id('test'), maySend: permits, guard: { localHour: 12 }, submittedAtMs: Date.parse(now),
  }));
  expect(agent?.recentOutcome).toBe('incorrect');
  const attempts = () => host.snapshot(async tx => {
    const graph = await readMasterySnapshot(tx, purpose, async () => {}, now, purpose, undefined, { permits });
    expect([...graph.paperCandidates.keys()]).toEqual(graph.attempts.length ? [paper] : []);
    return graph.attempts.map(row => row.conceptId);
  });
  expect(await attempts()).toEqual([conceptId]);
  await mutateFactAccess(db, conceptId, { purpose: ['storage'], bumpEpoch: true });
  expect(await attempts()).toEqual([]);
});

function posttests(base: Exercise, retention: ReturnType<typeof openRetention>) {
  const execute = async (slotKey: string) => {
    const rows = await base.host.snapshot(tx => listWorkRows(tx, { slotKey }));
    expect(rows).toHaveLength(1);
    const { id: workId, generation } = rows[0]!;
    await retention.execute({ learner: studioLearner, workId, generation }, false);
  };
  const submit = async (question: Awaited<ReturnType<typeof linkedQuestion>>, answer: string, suffix = '') => {
    const paper = id('sealed' + suffix);
    await base.send('activity.saveWorkbookPaper', 'sealed' + suffix, {
      id: paper, condition: closedPosttest, data: { ...base.paper, questions: [question] },
    });
    const { key } = await retention.freeze(paper, {
      requestId: id('freeze' + suffix), itemId: question.id, priorAttemptIds: [],
      through: new Date(Date.now() + 60_000).toISOString(),
    });
    await execute(key);
    const issue = await retention.startPosttest(key, {});
    return { key, issue, paper, ...await retention.submitPosttest(key, issue.id, { answer }) };
  };
  return { execute, submit };
}

studioPgTest('MAN-585 仅有跨周受控后测，次日校准按两次独立作答裁决', async db => {
  const base = await fixture(db);
  await using python = scopedPython();
  const { submit } = posttests(base, openRetention(db, base.activity, undefined, python));
  const day = 86_400_000, start = Date.now();
  const ids = [];
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    for (const [offset, answer] of [[0, '2'], [7, '1']] as const) {
      vi.setSystemTime(start + offset * day);
      const prompt = offset ? '解 2x+1=5' : base.question.prompt;
      const { source, item } = await sourcedQuestion(base, 'source-' + offset, prompt);
      await linkSource(base.send, source, 'link-' + offset);
      const { attemptId, issue, paper } = await submit(item, answer, '-' + offset);
      ids.push(attemptId, issue.id, paper, source.id);
    }
    vi.setSystemTime(start + 8 * day);
    const inspect = () => calibration(base, conceptId, Date.now());
    const result = await inspect();
    expect(result?.targetConceptState).toBe('fragile');
    expect(result?.basis.map(w => w.fact.ref.id)).toEqual(expect.arrayContaining(ids));
    await mutateFactAccess(db, ids[5]!, { purpose: ['storage'], bumpEpoch: true });
    expect((await inspect())?.targetConceptState).toBeUndefined();
  } finally { vi.useRealTimers(); }
});

studioPgTest('MAN-631 受控后测按已发放的冻结来源归属，失去凭据只影响对应概念', async db => {
  const ctx = await fixture(db);
  const { activity, host, createConcept } = ctx;
  await using python = scopedPython();
  const retention = openRetention(db, activity, undefined, python);
  const { execute, submit } = posttests(ctx, retention);
  const { key, issue, attemptId, reconciliation } = await submit(await linkedQuestion(ctx), '2');
  await execute(reconciliation.key);
  const when = Date.now() + 7 * 86_400_000;
  const schedule = (token: string, offset = 0) => retention.scheduleFollowup(reconciliation.key, {
    requestId: id(token), scheduledAt: new Date(when + offset).toISOString(),
  });
  const [a, b] = await Promise.all([schedule('a'), schedule('b')]);
  expect([a.state, b, await schedule('a')]).toEqual(['pending', a, a]);
  await expect(schedule('b', 1000)).rejects.toMatchObject({ status: 409 });
  expect((await retention.listPosttests(key)).items.map(i => i.state)).toEqual(['submitted', 'preparing']);
  await execute(a.key);
  for (let i = 1; i <= 24; i++) await schedule('later' + i, i * 60_000);
  const { items } = await retention.listPosttests();
  expect([items.length, items[0]]).toMatchObject([24, { forecastKey: a.key, state: 'scheduled' }]);
  const other = id('other');
  await createConcept('other', other, '另一概念');
  await seedPaperAttempt(ctx, {
    paperKey: 'plain', attemptKey: 'plain-answer', questions: [{ ...ctx.question, conceptIds: [other] }],
    display: ['q1'], grant: true,
  });
  const inspect = () => host.snapshot(tx => readMasterySnapshot(tx, purpose, async () => {}, new Date().toISOString()));
  const before = await inspect();
  expect(before.attempts.map(a => a.submission.id)).toContain(attemptId);
  expect(before.incompleteConceptIds.size).toBe(0);
  await mutateFactAccess(db, issue.id, { purpose: ['storage'], bumpEpoch: true });
  expect((await retention.listPosttests()).items.some(i => i.sourceReconciliationKey)).toBe(false);
  const after = await inspect();
  expect(after.incompleteConceptIds).toEqual(new Set([conceptId]));
  expect(after.attempts.map(a => a.conceptId)).toEqual([other]);
  expect(after.mastery.get(other)).toEqual(before.mastery.get(other));
});

studioPgTest('MAN-631 Python 同一题面经新旧概念核验并记录依据，未知曝光不冒充未曝光', async db => {
  const { host, send } = await fixture(db);
  const turn = id('python'), legacy = id('legacy');
  const source = { id: id('bank'), rev: 1, accessEpoch: '0' };
  const secret = 'private-grading-basis';
  await send('content.saveQuestion', 'bank', { id: source.id, purpose, asset: {
    kind: 'question', title: '整数加法', promptBlockId: 'p', blocks: [
      { id: 'p', parentId: null, body: { kind: 'text', text: '2 + 3 = ?' } },
      { id: 'solution', parentId: null, body: { kind: 'text', text: secret } },
    ],
  } }, purpose);
  await linkSource(send, source);
  await send('activity.saveWorkspaceEntry', 'legacy', {
    id: legacy, entry: { kind: 'concept', title: '旧知识点', body: '加法', tags: [], links: [] }, basis: [],
  }, purpose);
  const to = { id: legacy, rev: 1, accessEpoch: '0' };
  await send('content.createKnowledgeEdge', 'old-link', { id: id('old-link'), purpose, edge: {
    kind: 'targets_concept', scope: '基础', sourceUses: [source, to],
    from: { kind: 'question', sourceUse: source }, to: { kind: 'concept', sourceUse: to },
  } }, purpose);
  const seen = new Set<string>();
  let blocked: string | undefined;
  const tools = openLearningTestTools(db, turn, {
    track: w => { seen.add(w.id); }, maySend: f => f.ref.id !== blocked, saveBelief: async () => '', onDelivered() {},
  });
  const query = (kc: string) => ({ method: 'questions' as const, args: { kc_ids: [kc] } });
  const reads = [query(legacy), query(conceptId)];
  const result = await tools.preparePython(reads, 1);
  if (!result.ok) throw new Error(JSON.stringify(result));
  expectNoLeaks(result.values, [secret]);
  for (const [i, request] of reads.entries()) {
    expect(result.values[i]).toMatchObject({ coverage: 'unknown', truncated: false, items: [{
      id: source.id, rev: 1, prompt: '2 + 3 = ?', answer_exposed: null, kc_ids: request.args.kc_ids,
    }] });
  }
  for (const key of [source.id, conceptId, legacy, id('target'), id('old-link')]) expect(seen.has(key)).toBe(true);
  if (process.env.MANGEKYO_TEST_PYTHON_SDK) {
    const args = JSON.stringify([legacy, conceptId]);
    const code = 'import mangekyo, json\nprint(json.dumps([mangekyo.questions(kc_ids=[k]) for k in ' + args + ']))';
    const out = await runSandbox(code, {}, reads.map((r, i) => ({ ...r, value: result.values[i] })));
    if (!out.ok) throw new Error(JSON.stringify(out));
    expect(JSON.parse(out.text)).toEqual(result.values);
  }
  const audit = await host.snapshot(tx => listEffectRows(tx, { ownerId: turn, label: learningPythonReadLabel }));
  expect(audit).toMatchObject([{ state: 'done' }]);
  const filtered = { method: 'questions' as const, args: { kc_ids: [conceptId], answer_exposed: false } };
  expect(await tools.preparePython([filtered], 2)).toMatchObject({ ok: true, values: [{ items: [] }] });
  expect(await tools.preparePython([query(source.id)], 3)).toMatchObject({ ok: false });
  const merged = id('merged');
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, merged, 'content.asset', {
      kind: 'concept', title: '并入条目', aliases: [], mergedInto: conceptId, blocks: [],
    });
    const stale = { ...source, accessEpoch: '1' };
    await seedStudioFact(tx, tick, id('stale'), 'content.knowledgeEdge', {
      kind: 'targets_concept', scope: '基础', sourceUses: [stale, to],
      from: { kind: 'question', sourceUse: stale }, to: { kind: 'concept', sourceUse: to },
    });
  }));
  expect(await tools.preparePython([query(merged)], 4)).toMatchObject({ ok: false });
  const empty = { ok: true, values: [{ items: [] }] };
  blocked = source.id;
  expect(await tools.preparePython([query(conceptId)], 5)).toMatchObject(empty);
  blocked = undefined;
  const [companion] = await loadStudioTestModules('companion');
  const commands = studioTestCommands(db, [companion], 'holds', 'storage');
  await commands.send('companion.setMemoryHold', 'hold', { target: conceptId, held: true });
  expect(await tools.preparePython([query(conceptId)], 6)).toMatchObject({ ok: false });
  expect(await tools.preparePython(reads, 1)).toMatchObject({ ok: false, code: 'access_revoked' });
  await commands.send('companion.setMemoryHold', 'restore', { target: conceptId, held: false });
  await mutateFactAccess(db, id('old-link'), { retract: true });
  expect(await tools.preparePython([query(legacy)], 7)).toMatchObject(empty);
  const practice = await arithmeticPracticePaperId(source.id);
  const custody = await practiceCustodyId(practice);
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, custody, 'activity.practiceCustody', {
      question: source, paper: { id: practice, rev: 1 }, kind: 'sealed', savedAt: new Date().toISOString(),
    }, ['storage'])));
  expect(await tools.preparePython([query(conceptId)], 8)).toMatchObject(empty);
  await mutateFactAccess(db, conceptId, { purpose: ['storage'], bumpEpoch: true });
  expect(await tools.preparePython([query(conceptId)], 9)).toMatchObject({ ok: false });
});

studioPgTest('MAN-631 暂缓整卷错题时保留同卷独立答对项', async db => {
  const base = await fixture(db);
  const { host, createConcept, question, now } = base;
  const peer = id('peer');
  await createConcept('peer', peer, '合并同类项');
  const { attempt } = await seedPaperAttempt(base, {
    paperKey: 'mixed', attemptKey: 'mixed-answer', display: ['q1', 'q2'], answer: { q1: '1', q2: '2' },
    questions: [question, { ...question, id: 'q2', prompt: '解 2x+x=6', conceptIds: [peer] }],
  });
  const snapshot = await host.snapshot(tx => readMasterySnapshot(tx, 'storage', async () => {}, now, purpose, undefined, {
    held: new Set([attempt, conceptId]), suppressedConcepts: new Set([conceptId]),
  }));
  expect(snapshot.attempts.map(row => [row.conceptId, row.outcome])).toEqual([[peer, 'correct']]);
});
