import { expect } from 'vitest';
import { factId, isFactUnavailable, listEffectRows, listWorkRows } from '@mangekyo/kernel/host-api';
import { readConceptAttemptEvidence } from '@mangekyo/module-activity/views/concept-evidence';
import { arithmeticPracticePaperId, practiceCustodyId } from '@mangekyo/module-activity/views/sealed-practice';
import { closedPosttest } from '@mangekyo/module-activity/views/retention-posttest';
import { openRetention } from '../../research/retention.ts';
import { runSandbox } from '@mangekyo/teaching/agent-tools';
import { learningPythonReadLabel } from '@mangekyo/teaching/question-read-receipts';
import { studioLearner } from '../../core/identity.ts';
import { loadAuthorizedRecordFlowSnapshot } from '../../core/record-flow.ts';
import { openLearningTools } from '../../companion/learning-tools.ts';
import { openWorkspaceTools } from '../../companion/workspace-agent.ts';
import { collectCalibration } from '../../companion/metacognitive-evidence.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import {
  displayPaperItems, mutateFactAccess, seedStudioFact, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { readMasterySnapshot } from '../../knowledge/graph-mastery-read.ts';
import {
  conceptId, fixture, id, linkedQuestion, paperId, linkSource, saveSource, scopedPython,
} from './workbook-evidence.ts';

const purpose = 'teaching';

studioPgTest('MAN-631 校准复核新旧概念的上游授权并保留实际读取模式', async db => {
  const { host, send, workbook, question, savePaper, submit, createConcept } = await fixture(db);
  const modern = id('modern'), legacy = id('legacy'), paper = id('legacy-paper'), attempt = id('answer');
  await createConcept('modern', modern, '方程变形', conceptId);
  await send('activity.saveWorkspaceEntry', 'legacy', {
    id: legacy, entry: { kind: 'concept', title: '旧知识点', body: '代数', tags: [], links: [] },
    basis: [{ id: conceptId, rev: 1, epoch: '0' }],
  }, purpose);
  await savePaper('legacy-paper', paper, [{ ...question, conceptIds: [legacy] }]);
  await displayPaperItems(workbook, paper, 1, [question.id]);
  await submit('answer', paper);
  await workbook.setTeaching(paper, attempt, { paperRev: 1, attemptRev: 1, enabled: true });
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
  expect(await inspect()).toEqual(allowed);
  expect(await inspect(true)).toEqual(blocked);
  const commands = studioTestCommands(db, await loadStudioTestModules('companion'), 'holds', 'storage');
  for (const held of [true, false]) {
    await commands.send('companion.setMemoryHold', 'hold-' + held, { target: conceptId, held });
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
      while (count < total) {
        const key = String(count++).padStart(12, '0');
        const other = factId('00000000000000' + key);
        if (count <= 257) await seedStudioFact(tx, tick, other, 'activity.workbookPaper', unrelated);
        const requestId = id('other-' + key);
        await seedStudioFact(tx, tick, requestId, original.type, {
          ...original.value as object, requestId, paper: unrelated,
          paperId: count <= 257 ? other : factId('00000000000000000000000001'),
        });
      }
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
  const { send, savePaper, submit, host, now, workbook } = context;
  const question = await linkedQuestion(context);
  await linkSource(send, { id: id('source'), rev: 1, accessEpoch: '0' }, 'second-edge');
  const paper = id('linked');
  await savePaper('linked', paper, [question]);
  await displayPaperItems(workbook, paper, 1, ['q1']);
  await submit('test', paper);
  await workbook.setTeaching(paper, id('test'), { paperRev: 1, attemptRev: 1, enabled: true });
  // The first page contains structurally matching but recipient-denied submissions and papers.
  const denied = new Set<string>();
  const original = await host.snapshot(tx => host.read(tx, purpose).fact(id('test'), { mode: 'following' }));
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    for (let i = 0; i < 256; i++) {
      const prefix = String(i).padStart(25, '0');
      const p = factId(prefix + '0'), a = factId(prefix + '1');
      denied.add(p);
      denied.add(a);
      await seedStudioFact(tx, tick, p, 'activity.workbookPaper', { ...context.paper, questions: [question] });
      await seedStudioFact(tx, tick, a, original.type, { ...original.value as object, paperId: p, requestId: a });
    }
  }));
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

studioPgTest('MAN-631 受控后测按已发放的冻结来源归属，失去凭据只影响对应概念', async db => {
  const ctx = await fixture(db);
  const { activity, host, send, paper, createConcept, workbook, submit, savePaper } = ctx;
  const question = await linkedQuestion(ctx);
  const sealed = id('sealed');
  await send('activity.saveWorkbookPaper', 'sealed', {
    id: sealed, condition: closedPosttest, data: { ...paper, questions: [question] },
  });
  await using python = scopedPython();
  const retention = openRetention(db, activity, undefined, python);
  const { key } = await retention.freeze(sealed, {
    requestId: id('freeze'), itemId: question.id, priorAttemptIds: [],
    through: new Date(Date.now() + 60_000).toISOString(),
  });
  const [work] = await host.snapshot(tx => listWorkRows(tx, { slotKey: key }));
  await retention.execute({ learner: studioLearner, workId: work!.id, generation: work!.generation }, false);
  const issue = await retention.startPosttest(key, {});
  const { attemptId } = await retention.submitPosttest(key, issue.id, { answer: '2' });
  const other = id('other'), plain = id('plain');
  await createConcept('other', other, '另一概念');
  await savePaper('plain', plain, [{ ...ctx.question, conceptIds: [other] }]);
  await displayPaperItems(workbook, plain, 1, ['q1']);
  await submit('plain-answer', plain);
  await workbook.setTeaching(plain, id('plain-answer'), { paperRev: 1, attemptRev: 1, enabled: true });
  const inspect = () => host.snapshot(tx => readMasterySnapshot(tx, purpose, async () => {}, new Date().toISOString()));
  const before = await inspect();
  expect(before.attempts.map(a => a.submission.id)).toContain(attemptId);
  expect(before.incompleteConceptIds.size).toBe(0);
  await mutateFactAccess(db, issue.id, { purpose: ['storage'], bumpEpoch: true });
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
  const authorize = async () => {}, track = (w: { id: string }) => { seen.add(w.id); };
  let blocked: string | undefined;
  const maySend = (f: { ref: { id: string } }) => f.ref.id !== blocked;
  const workspace = openWorkspaceTools({ db, turn, prior: [], authorize, track, maySend });
  const tools = openLearningTools({
    db, turn, workspace, authorize, track, maySend, manageBeliefs: false, trackRetention: () => {},
    authorizeRemote: async () => true, readContext: async () => undefined,
    saveBelief: async () => '', onDelivered: () => {},
  });
  const query = (kc: string) => ({ method: 'questions' as const, args: { kc_ids: [kc] } });
  const reads = [query(legacy), query(conceptId)];
  const result = await tools.preparePython(reads, 1);
  if (!result.ok) throw new Error(JSON.stringify(result));
  expect(JSON.stringify(result.values)).not.toContain(secret);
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
  const { host, workbook, createConcept, savePaper, submit, question, now } = await fixture(db);
  const peer = id('peer'), paper = id('mixed'), attempt = id('mixed-answer');
  await createConcept('peer', peer, '合并同类项');
  await savePaper('mixed', paper, [
    question, { ...question, id: 'q2', prompt: '解 2x+x=6', conceptIds: [peer] },
  ]);
  await displayPaperItems(workbook, paper, 1, ['q1', 'q2']);
  await submit('mixed-answer', paper, { q1: '1', q2: '2' });
  const snapshot = await host.snapshot(tx => readMasterySnapshot(tx, 'storage', async () => {}, now, purpose, undefined, {
    held: new Set([attempt, conceptId]), suppressedConcepts: new Set([conceptId]),
  }));
  expect(snapshot.attempts.map(row => [row.conceptId, row.outcome])).toEqual([[peer, 'correct']]);
});
