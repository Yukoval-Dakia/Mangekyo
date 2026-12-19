import { expect } from 'vitest';
import { queryRetrievalIndexText } from '@mangekyo/kernel';
import { commandId, emitTodo, eraseOriginal, listLiveFactRows, readTodo, type Tick } from '@mangekyo/kernel/host-api';
import { recallStudy } from '@mangekyo/executor-memory-engine/facade';
import {
  ownWordsClaim, ownWordsClaimType, saveOwnWordsTakeawayInput,
} from '@mangekyo/module-activity/views/takeaway-values';
import { structuredClaim } from '@mangekyo/module-companion/views/claim';
import { researchPurpose } from '@mangekyo/module-companion/views/research';
import { extractedUnderstanding } from '@mangekyo/module-companion/views/understanding';
import { openTakeaway } from '../../classroom-workbook/takeaway.ts';
import { conceptId, fixture, id, linkedQuestion, paperId } from '../../classroom-workbook/test/workbook-evidence.ts';
import {
  mutateFactAccess, seedStudioFact, seedStudioRevisions, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { studioHost, studioLearner } from '../../core/identity.ts';
import { recallCandidates, teachingFocus, teachingRecipient } from '../../knowledge/context-focus.ts';
import { readCurrentLearningObject } from '../../knowledge/current-learning-object.ts';
import { retrieveStudioContext } from '../../knowledge/studio-retrieval.ts';
import { openUnderstandingActivity } from '../../knowledge/understanding-read.ts';
import { extractionGovernance } from '../extraction-governance.ts';
import { discoverUnderstandingTodos, openUnderstandingExtraction } from '../research-understanding.ts';

const inspect = (host: ReturnType<typeof studioHost>, key: string) => host.snapshot(async tx => {
  const source = await openUnderstandingActivity(tx, id(key));
  const rules = await extractionGovernance(tx, source!);
  return rules.fragments.map(f => [f.anchor, rules.allows('先举例', true, f.anchor)]);
});

studioPgTest('MAN-674 无关修改放行，按作用域隔离偏好、声明和暂缓，发布前复核撤权', async db => {
  const host = studioHost(db);
  const [companion, learner] = await loadStudioTestModules('companion', 'learner');
  const { send } = studioTestCommands(db, [companion, learner], 'govern', 'storage');
  const allowed = ['free', 'scoped', 'early', 'claimNote', 'assertionNote', 'latePreference'].map(id);
  const notes = [...allowed, ...['managed', 'held', 'revoked'].map(id)];
  await send('learner.declarePreference', 'early', {
    id: id('existing'), data: { text: '先讲定义', scope: { context: id('early') } },
  });
  const markdown = '我每次都先列方程再代入数值';
  const materials = new Map([[id('claimNote'), id('book')], [id('assertionNote'), id('sheet')]]);
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    const seed = seedStudioFact.bind(null, tx, tick);
    for (const material of materials.values()) {
      await seed(material, 'activity.textMaterial', { title: '材料', text: '例题' }, ['storage']);
    }
    const book = { id: id('book'), rev: 1, accessEpoch: '0' };
    await seed(id('priorClaim'), 'companion.claim', structuredClaim({
      origin: 'learner', action: 'remember', authority: 'directive', category: 'preference', sticky: true,
      scope: { kind: 'object', object: book.id, basis: [book] },
      text: '先讲定义', valid_until: null, evidence_refs: [], supersedes: null,
    }), ['storage']);
    const sheet = { id: id('sheet'), rev: 1, accessEpoch: '0' };
    await seed(id('priorAssertion'), 'companion.memoryAssertion', extractedUnderstanding({
      version: 2, kind: 'preference', text: '先画图', ttl: null, sticky: false, undo_token: id('undo'),
      scope: { kind: 'object', object: sheet.id },
      evidence_refs: [{ ...sheet, anchor: 'text', excerpt: '例题', direction: 'support' }],
    }), ['storage'], { author: 'companion' });
  }));
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    for (const note of notes) {
      const material = materials.get(note);
      const source = material ? { id: material, title: '材料' } : null;
      await seedStudioFact(tx, tick, note, 'activity.organizerNote', { title: '代数', markdown, source },
        ['storage', researchPurpose, 'teaching']);
    }
  }));
  const jobs = await host.lockedTx(async tx => {
    const specs = await discoverUnderstandingTodos(tx, '0' as Tick, 1, Date.now());
    return tx.withLearnerWrite(async tick => {
      const tasks = [];
      for (const spec of specs) tasks.push((await emitTodo(tx, tick, spec, Date.now(), async () => true))!);
      return tasks;
    });
  });
  expect(jobs).toHaveLength(notes.length);
  const pref = { id: id('pref'), data: { text: '分步解释', scope: { context: id('scoped') } } };
  await send('learner.declarePreference', 'initial', pref);
  await send('learner.revisePreference', 'edit', { ...pref, expectedRev: 1, data: { ...pref.data, text: '先画图' } });
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    for (const [category, object] of [['claim', id('managed')], ['preference', id('latePreference')]] as const) {
      await seedStudioFact(tx, tick, id(category), 'companion.claim', structuredClaim({
        origin: 'learner', action: 'remember', authority: 'directive', category, sticky: true,
        scope: { kind: 'object', object, basis: [{ id: object, rev: 1, accessEpoch: '0' }] },
        text: '保留本人写法', valid_until: null, evidence_refs: [], supersedes: null,
      }), ['storage']);
    }
    await seedStudioFact(tx, tick, id('hold'), 'companion.memoryHold', { target: id('held'), held: true }, ['storage']);
  }));
  const sampled: string[] = [];
  const execute = openUnderstandingExtraction(db, companion, {
    route: 'local', cost: 0,
    async sample({ input }) {
      const { source: { ref } } = JSON.parse(input);
      sampled.push(ref.id);
      if (ref.id === id('revoked')) await mutateFactAccess(db, ref.id, { purpose: ['storage'], bumpEpoch: true });
      const entries = ['preference', 'observation'].map(kind => ({
        kind, text: kind === 'preference' ? '习惯先写方程' : '反复使用代入法', ttl: null, target: null,
        retention: kind === 'preference' ? kind : 'recurring_pattern', scope: { kind: 'object', object: ref.id },
        evidence_refs: [{ ...ref, anchor: 'markdown', excerpt: markdown, direction: 'support' }],
      }));
      return JSON.stringify({ entries });
    },
  })!;
  for (const job of jobs) {
    await execute({ learner: studioLearner, workId: job.id, generation: '1' }, job.id, async () => true);
    const success = allowed.includes(job.spec.sourceFactRev.id);
    expect((await host.snapshot(tx => readTodo(tx, job.id)))?.state).toBe(success ? 'completed' : 'cancelled');
  }
  expect(sampled.sort()).toEqual([...allowed, id('revoked')].sort());
  const rows = await host.snapshot(tx => listLiveFactRows(tx, { types: ['companion.memoryAssertion'] }));
  const facts = rows.map(r => r.data as { scope: { object: string }; kind: string });
  const kinds = (key: string) => facts.filter(f => f.scope.object === id(key)).map(f => f.kind).sort();
  expect(kinds('free')).toEqual(['observation', 'preference']);
  expect(kinds('scoped')).toEqual(['observation']);
  expect(kinds('early')).toEqual(['observation']);
  expect(kinds('claimNote')).toEqual(['observation']);
  expect(kinds('assertionNote')).toEqual(['observation']);
  expect(kinds('latePreference')).toEqual(['observation']);
  expect(facts).toHaveLength(8);
});

studioPgTest('MAN-674 页面偏好按材料学科隔离，缺失或暂缓的材料阻断抽取', async db => {
  const host = studioHost(db);
  const [learner] = await loadStudioTestModules('learner');
  const { send } = studioTestCommands(db, [learner], 'subjects', 'storage');
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    for (const subject of ['物理', '数学', '', '失效']) {
      const source = { id: id('source' + subject), title: '教材' };
      if (subject !== '失效') {
        await seedStudioFact(tx, tick, source.id, 'activity.textMaterial', { subject, text: '定义' }, ['storage']);
      }
      await seedStudioFact(tx, tick, id('note' + subject), 'activity.organizerNote',
        { source, title: '笔记', markdown: '先画图' }, ['storage', researchPurpose]);
    }
  }));
  await send('learner.declarePreference', 'subject', {
    id: id('subject'), data: { text: '先讲定义', scope: { activity: 'page', subject: '物理' } },
  });
  expect(await inspect(host, 'note物理')).toEqual([['markdown', false]]);
  expect(await inspect(host, 'note数学')).toEqual([['markdown', true]]);
  expect(await inspect(host, 'note')).toEqual([['markdown', false]]);
  expect(await inspect(host, 'note失效')).toEqual([]);
  await send('learner.declarePreference', 'unknown', {
    id: id('unknown'), data: { text: '分步说明', scope: { activity: 'custom', context: id('source数学') } },
  });
  expect(await inspect(host, 'note数学')).toEqual([['markdown', false]]);
  await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, id('held'),
    'companion.memoryHold', { target: id('source数学'), held: true }, ['storage'])));
  expect(await inspect(host, 'note数学')).toEqual([]);
});

studioPgTest('MAN-674 交入校正与作品交互依赖的材料、回合和挂载均可阻断抽取', async db => {
  const host = studioHost(db);
  const turnId = id('turn'), mountId = id('mount'), materialId = id('original');
  const allow = ['storage', researchPurpose];
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    const seed = seedStudioFact.bind(null, tx, tick);
    await seed(materialId, 'activity.textMaterial', { title: '材料', text: '原文' }, allow);
    await seed(id('doc'), 'activity.intakeDocument', {
      materialId, title: '材料',
      original: { name: 'a.pdf', size: 2, sha256: 'a'.repeat(64), mediaType: 'application/pdf' },
      extraction: { status: 'corrected', method: 'learner', text: '更正', pages: 1, error: null,
        truncated: false, warnings: [], characterCount: 2 },
    }, allow);
    await seed(turnId, 'activity.studyTurn', {
      sessionId: turnId, caseId: 'companion', parentId: null, answer: '提问', model: 'm', baseUrl: 'http://localhost',
    });
    await seed(mountId, 'content.mountedArtifact', { turnId });
    await seed(id('action'), 'activity.artifactAction', {
      turnId, mountId, sessionId: turnId, requestId: 'request', stateRev: 1, action: { intent: '测试' },
    }, allow);
  }));
  for (const [target, key] of [[materialId, 'doc'], [turnId, 'action'], [mountId, 'action']] as const) {
    expect(await inspect(host, key)).toHaveLength(1);
    const hold = id('hold' + target);
    await host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, hold, 'companion.memoryHold', { target, held: true }, ['storage'])));
    expect(await inspect(host, key)).toEqual([]);
    await mutateFactAccess(db, hold, { retract: true });
  }
});

studioPgTest('MAN-674 教材追问重验页版、授权代次和上游材料', async db => {
  const host = studioHost(db);
  const material = { id: id('upstream'), type: 'activity.textMaterial', rev: 1, epoch: '0' };
  const page = {
    title: '代数', basis: [material],
    blocks: [{ id: 'b', parentId: null, body: { kind: 'text', text: '移项变号' } }],
  };
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, material.id, material.type,
      { title: '材料', text: '例题' }, ['storage', 'teaching']);
    await seedStudioRevisions(tx, tick, id('page'), 'content.textbookPage', [page, { ...page, title: '新版' }],
      ['storage', 'teaching']);
    for (const [key, rev, accessEpoch] of [['older', 1, '0'], ['stale', 2, '1'], ['current', 2, '0']] as const) {
      const sessionId = id(key);
      await seedStudioFact(tx, tick, sessionId, 'activity.studyTurn', {
        sessionId, caseId: 'companion', parentId: null, answer: '为什么变号？',
        model: 'm', baseUrl: 'http://localhost', allowBackgroundUnderstanding: true,
        textbookAsk: {
          pageId: id('page'), rev, accessEpoch, blockId: 'b', kind: 'text_ask', purpose: 'learning',
          occurredAt: new Date().toISOString(),
        },
      }, ['storage', 'teaching', researchPurpose]);
    }
  }));
  expect(await inspect(host, 'older')).toEqual([]);
  expect(await inspect(host, 'stale')).toEqual([]);
  expect(await inspect(host, 'current')).toEqual([['message', true]]);
  await mutateFactAccess(db, material.id, { purpose: ['storage'] });
  expect(await inspect(host, 'current')).toEqual([]);
  await mutateFactAccess(db, material.id, { purpose: ['teaching'] });
  expect(await inspect(host, 'current')).toEqual([['message', true]]);
  await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, id('hold'),
    'companion.memoryHold', { target: material.id, held: true }, ['storage'])));
  expect(await inspect(host, 'current')).toEqual([]);
  await mutateFactAccess(db, id('hold'), { retract: true });
  expect(await inspect(host, 'current')).toEqual([['message', true]]);
  await mutateFactAccess(db, material.id, { retract: true });
  expect(await inspect(host, 'current')).toEqual([]);
});

studioPgTest('MAN-674 对话选中页命中笔记偏好，只授权教学的学科不能排除冲突', async db => {
  const host = studioHost(db);
  const [activity, learner] = await loadStudioTestModules('activity', 'learner');
  const { send } = studioTestCommands(db, [activity, learner], 'selected', 'storage');
  await send('learner.declarePreference', 'pref', {
    id: id('pref'), data: { text: '先画图', scope: { activity: 'notes', subject: '物理' } },
  });
  for (const key of ['local', 'teaching']) {
    const selected = { kind: 'page' as const, id: id(key + 'Note'), rev: 1 };
    await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, selected.id,
      'activity.organizerNote', { title: '笔记', markdown: '移项', source: null, subject: '数学' },
      key === 'local' ? ['storage', 'teaching'] : ['teaching'])));
    const current = await host.snapshot(tx => readCurrentLearningObject(tx, selected, () => true));
    await send('activity.submitTurn', key, { id: id(key), data: {
      sessionId: id(key), caseId: 'companion', parentId: null, answer: '解释一下',
      model: 'm', baseUrl: 'http://localhost', allowBackgroundUnderstanding: true,
      currentObject: { ...selected, basisDigest: current!.basisDigest },
    } });
  }
  expect(await inspect(host, 'local')).toEqual([['message', true]]);
  expect(await inspect(host, 'teaching')).toEqual([['message', false]]);
});

studioPgTest('MAN-674 共享材料被暂缓时只排除引用它的题位', async db => {
  const { host, question, savePaper, submit, send } = await fixture(db);
  const source = { id: id('shared'), type: 'activity.textMaterial', rev: 1, epoch: '0' };
  const sharedMaterials = [{ source, pieces: [{ text: '例题' }] }];
  await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, source.id, source.type,
    { title: '材料', text: '例题' }, ['storage', 'teaching'])));
  const paperId = id('sharedPaper');
  await savePaper('shared', paperId, [{ ...question, sharedMaterials }, { ...question, id: 'q2' }]);
  await submit('answer', paperId, { q1: '1', q2: '2' });
  await send('activity.setWorkbookResearchUse', 'use', {
    paperId, attemptId: id('answer'), revision: 1, allowed: true,
  });
  expect(await inspect(host, 'answer')).toEqual([['q1', true], ['q2', true]]);
  await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, id('held'),
    'companion.memoryHold', { target: source.id, held: true }, ['storage'])));
  expect(await inspect(host, 'answer')).toEqual([['q2', true]]);
});

studioPgTest('MAN-674 当前题位的直绑概念和题库考查边均受暂缓约束', async db => {
  const base = await fixture(db);
  const { activity, host, question, workbook, savePaper, submit } = base;
  const [companion] = await loadStudioTestModules('companion');
  const { send } = studioTestCommands(db, [activity, companion], 'turn', 'storage');
  const paper = id('linked');
  const attempt = id('answer');
  const bank = { ...await linkedQuestion(base), id: 'q2', conceptIds: [] };
  await savePaper('linked', paper, [question, bank, { ...question, id: 'q3', conceptIds: [] }]);
  await submit('answer', paper, { q1: '1', q2: '1', q3: '1' });
  await workbook.setTeaching(paper, attempt, { paperRev: 1, attemptRev: 1, enabled: true });
  for (const itemId of ['q1', 'q2', 'q3']) {
    const selected = { kind: 'attempt' as const, id: attempt, rev: 2, itemId };
    const current = await host.snapshot(tx => readCurrentLearningObject(tx, selected, () => true));
    await send('activity.submitTurn', itemId, { id: id(itemId), data: {
      sessionId: id(itemId), caseId: 'companion', parentId: null, answer: '为什么要移项？',
      currentObject: { ...selected, basisDigest: current!.basisDigest }, allowBackgroundUnderstanding: true,
      model: 'm', baseUrl: 'http://localhost',
    } });
    expect(await inspect(host, itemId)).toEqual([['message', true]]);
  }
  await send('companion.setMemoryHold', 'hold', { target: conceptId, held: true });
  expect(await inspect(host, 'q1')).toEqual([]);
  expect(await inspect(host, 'q2')).toEqual([]);
  expect(await inspect(host, 'q3')).toEqual([['message', true]]);
});

studioPgTest('MAN-674 物理擦除偏好后阻断旧来源，擦除后的新来源可抽取', async db => {
  const host = studioHost(db);
  const [learner] = await loadStudioTestModules('learner');
  const { send } = studioTestCommands(db, [learner], 'erasure', 'storage');
  const add = (key: string) => host.lockedTx(tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, id(key), 'activity.organizerNote',
      { title: '笔记', markdown: '假设', source: null }, ['storage', researchPurpose])));
  await add('before');
  const root = id('preference');
  await send('learner.declarePreference', 'pref', { id: root, data: { text: '先讲定义' } });
  expect(await inspect(host, 'before')).toEqual([['markdown', false]]);
  await eraseOriginal(db, host.scope, {
    actor: 'learner', confirmed: true, requestId: commandId(id('erase')), root, expectedRev: 1,
  }, async () => ({ ids: [root], commandTypes: ['learner.declarePreference'], hasObject: false }), async () => {});
  expect(await inspect(host, 'before')).toEqual([]);
  await add('after');
  expect(await inspect(host, 'after')).toEqual([['markdown', true]]);
});

studioPgTest('MAN-674 无概念的自留口诀撤回后，同卷重做仅排除原题位', async db => {
  const { activity, host, question, savePaper, submit, send } = await fixture(db);
  const paper = id('repeat');
  const q = { ...question, conceptIds: [] };
  await savePaper('repeat', paper, [q, { ...q, id: 'q2' }, { ...q, id: 'q3' }]);
  await submit('original', paper, { q1: '1', q2: '1', q3: '1' });
  const takeaway = openTakeaway(db, activity);
  const saved = await takeaway.mutate(paper, id('original'), 'save', {
    requestId: id('memo'), itemId: 'q1', attemptRev: 1, text: '移项变号',
  });
  await takeaway.mutate(paper, undefined, 'undo', saved);
  const legacy = saveOwnWordsTakeawayInput({ id: id('legacy'), binding: {
    paperId: paper, attempt: { id: id('original'), rev: 1 }, itemId: 'q3', requestId: id('old'), text: '先去括号',
  } });
  await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, legacy.id, ownWordsClaimType,
    ownWordsClaim(legacy.binding, undefined, '0' as Tick), ['storage'])));
  await submit('retry', paper, { q1: '2', q2: '2', q3: '2' });
  await send('activity.setWorkbookResearchUse', 'use', {
    paperId: paper, attemptId: id('retry'), revision: 1, allowed: true,
  });
  expect(await inspect(host, 'retry')).toEqual([['q2', true], ['q3', true]]);
  await mutateFactAccess(db, legacy.id, { retract: true });
  expect(await inspect(host, 'retry')).toEqual([['q2', true]]);
});

studioPgTest('MAN-674 口诀须逐项获准，按概念召回，复验接收方、暂缓及撤权', async db => {
  const { activity, host, workbook, submit } = await fixture(db);
  const [companion] = await loadStudioTestModules('companion');
  const { send } = studioTestCommands(db, [activity, companion], 'claim', 'storage', {
    crossModuleWrites: { 'activity.setWorkspaceTeaching': { set_purpose: ['companion.claim'] } },
  });
  const attempt = id('attempt');
  await submit('attempt');
  await workbook.setTeaching(paperId, attempt, { paperRev: 1, attemptRev: 1, enabled: true });
  const text = '过桥先变号';
  const saved = await openTakeaway(db, activity).mutate(paperId, attempt, 'save', {
    requestId: id('save'), attemptRev: 2, itemId: 'q1', text,
  }) as { id: string };
  const lookup = (anchor = conceptId, denied = '') => host.snapshot(async tx => {
    const result = await retrieveStudioContext(tx, {
      anchors: [anchor], scene: 'companion_turn', query: '', requireRelevance: true,
    }, teachingRecipient(fact => fact.ref.id !== denied), recallStudy);
    const points = recallCandidates(teachingFocus('', [anchor], result.packet), []);
    const keypoint = result.keypoints.find(point => point.factRef?.id === saved.id);
    expect(points.find(point => point.factId === saved.id)?.text).toBe(keypoint?.text);
    return keypoint?.text;
  });
  const grant = (enabled: boolean, expectedRev: number) => send('activity.setWorkspaceTeaching', String(enabled), {
    id: saved.id, expectedRev, enabled,
  });
  const indexed = () => host.snapshot(async tx => {
    const rows = await queryRetrievalIndexText(tx, { mode: 'graph', nodeIds: [conceptId], held: [], now: new Date() });
    return rows.some(row => row.id === saved.id);
  });
  expect(await indexed()).toBe(false);
  expect(await lookup()).toBeUndefined();
  await grant(true, 1);
  expect(await indexed()).toBe(true);
  expect(await lookup()).toBe(text);
  expect(await lookup(attempt)).toBe(text);
  expect(await lookup(id('unrelated'))).toBeUndefined();
  expect(await lookup(conceptId, attempt)).toBeUndefined();
  await send('companion.setMemoryHold', 'hold', { target: attempt, held: true });
  expect(await lookup()).toBeUndefined();
  await send('companion.setMemoryHold', 'release', { target: attempt, held: false });
  expect(await lookup()).toBe(text);
  await grant(false, 2);
  expect(await indexed()).toBe(false);
  expect(await lookup()).toBeUndefined();
});

studioPgTest('MAN-674 同卷不同概念只向抽取器发送未暂缓的题位', async db => {
  const { activity, host, question, savePaper, submit, createConcept } = await fixture(db);
  const [companion, learner] = await loadStudioTestModules('companion', 'learner');
  const { send } = studioTestCommands(db, [activity, companion, learner], 'partial', 'storage');
  const other = id('other');
  const paperId = id('multi');
  const attemptId = id('partial');
  await createConcept('other', other, '加法');
  await savePaper('multi', paperId, [question, { ...question, id: 'q2', prompt: '计算 1+1', conceptIds: [other] }]);
  await submit('partial', paperId, { q1: '1', q2: '2' });
  await send('activity.setWorkbookResearchUse', 'allow', { paperId, attemptId, revision: 1, allowed: true });
  await send('learner.declarePreference', 'math', {
    id: id('math'), data: { text: '先画图', scope: { activity: 'attempt', subject: '数学' } },
  });
  await send('companion.setMemoryHold', 'hold', { target: conceptId, held: true });
  expect(await inspect(host, 'partial')).toEqual([['q2', false]]);
  const task = await host.lockedTx(async tx => {
    const [spec] = await discoverUnderstandingTodos(tx, '0' as Tick, 1, Date.now());
    return tx.withLearnerWrite(tick => emitTodo(tx, tick, spec!, Date.now(), async () => true));
  });
  const execute = openUnderstandingExtraction(db, companion, {
    route: 'local', cost: 0,
    async sample({ input }) {
      const { source: { ref, fragments } } = JSON.parse(input);
      expect(fragments).toMatchObject([{ anchor: 'q2', text: '2' }]);
      return JSON.stringify({ entries: [{
        kind: 'observation', text: '能完成加法', ttl: null, target: null, retention: 'recurring_pattern',
        scope: { kind: 'object', object: ref.id },
        evidence_refs: [{ ...ref, anchor: 'q2', excerpt: '2', direction: 'support' }],
      }] });
    },
  })!;
  await execute({ learner: studioLearner, workId: task!.id, generation: '1' }, task!.id, async () => true);
  expect(await host.snapshot(tx => readTodo(tx, task!.id))).toMatchObject({ state: 'completed' });
});
