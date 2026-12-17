// Run real Studio commands, effects and work in a disposable learner schema.
// Only visible replies and bounded receipt metadata leave that schema.
import { randomInt, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { withLearnerDatabase } from '../../kernel/test/learner-database.ts';
import { applyKernelSchema } from '../../kernel/src/schema.ts';
import { ensureLearningRetrieval } from '../../kernel/src/retrieval-learning.ts';
import { acknowledgeStartedWork, relayPending } from '../../kernel/src/work/index.ts';
import { parseMkx, splitMkxSegments, validateMkxDocument } from '../../packages/presentation-runtime/mkx/index.ts';
import { openWorkbook } from '../../runtime/host/classroom-workbook/workbook.ts';
import { openStudioTestConfig } from '../../runtime/host/companion/test/fixtures/studio-config.ts';
import { loadStudioTestModules, studioTestCommands } from '../../runtime/host/companion/test/modules.ts';
import { openStudio, getSession } from '../../runtime/host/companion/sessions.ts';
import { teach } from '../../runtime/host/companion/teach.ts';
import { prepareSessionEvents } from '../../runtime/host/companion/stream.ts';
import { diagnosticInputs, exerciseCheckpoint, variations } from './flash-interactions.mjs';
import {
  attributionCases, chronologyCases, discussionCases, drawingCases, extraPlans, precisionPlan, reopenCases, shadowCases,
  mountPlan, positionPlan, singlePaperTrials, studioPlan, studioIds,
} from './flash-plan.mjs';
import { exerciseSubmission } from './flash-submissions.mjs';
import { exerciseAttribution, exerciseControl, exerciseRepair } from './flash-repairs.mjs';
import { exerciseShadow } from './flash-shadow.mjs';
import { exerciseChronology, exerciseDiscussion } from './flash-discussion.mjs';
import { exerciseDrawing, verifyDisplay } from './display.mjs';
import { exerciseMountRepair } from './flash-mount.mjs';
import { jointTrials, requestJointCheck } from './flash-joint.mjs';
import { exerciseAssessment, submissions } from './flash-assessment.mjs';
import { exerciseDraft } from './flash-faculty.mjs';
import { alternateStep, exerciseUtilization, utilizationTrials } from './flash-utilization.mjs';
import { agendaScenarios, exerciseDreaming } from './flash-dreaming.mjs';
import { exerciseClassroom, exerciseFirstLesson, exerciseLessonReading, readingScenarios } from './flash-classroom.mjs';
import { exerciseAuthorship, interruptedChapters } from './flash-authorship.mjs';
import { openWorkspaceAccess } from '../../runtime/host/companion/workspace-access.ts';
import { openMemoryManagement } from '../../runtime/host/companion/memory-management.ts';
import { createStudioCommandHooks } from '../../runtime/host/core/command-hooks.ts';
import { openTextbook } from '../../runtime/host/knowledge/textbook.ts';
import { learningToolsMethod, stableId, studioHost, studioLearner } from '../../runtime/host/core/identity.ts';
import { observeReply, observeTeachingRequests } from './flash-observe.mjs';
import { flashRoute } from './solvers.mjs';
import { canonicalNotation } from './scorers.mjs';
import { exerciseMaintenance, seedAlgebra } from './flash-research.mjs';
import { exerciseReflection, reflections } from './flash-reflections.mjs';
import {
  comparisonScenarios, counterexamples, exerciseComparison, exerciseHistory, exerciseHistoryDetail, exercisePositions, exerciseRevisit,
  exerciseInterval, historyExamples, historyScenarios, intervalCases,
} from './flash-adaptive.mjs';

const { values } = parseArgs({ options: {
  'report-dir': { type: 'string', default: '.eval-reports' }, lane: { type: 'string', default: 'all' },
  period: { type: 'string', default: 'local' },
  effort: { type: 'string', default: 'default' },
} });
if (!process.env.MANGEKYO_TEST_DATABASE_URL?.trim()) throw new Error('需要 MANGEKYO_TEST_DATABASE_URL 指向隔离测试库');
const diagnostics = Object.keys(diagnosticInputs);
const additional = Object.values(extraPlans).flat();
const experiments = Object.hasOwn(extraPlans, values.lane) ? extraPlans[values.lane] : additional.filter(test => test.run === values.lane ||
  (test.lane === values.lane && !Object.hasOwn(studioPlan, values.lane)));
const episodic = {
  reopen: reopenCases, shadow: shadowCases, discussion: discussionCases,
  chronology: chronologyCases, attribution: attributionCases, drawing: drawingCases,
};
if (!experiments.length && !['all', 'diagrams', 'undo'].includes(values.lane) &&
    !Object.hasOwn(episodic, values.lane) && !Object.hasOwn(studioPlan, values.lane)) {
  throw new Error('未知车道');
}
if (!['day', 'night', 'local'].includes(values.period)) throw new Error('未知时段');
if (!['default', 'low'].includes(values.effort) ||
    (values.effort !== 'default' && !['agenda', 'triage', 'worked', 'selection', 'dreaming-parallel'].includes(values.lane)))
  throw new Error('强度试验只适用于独立夜间教研组');
// Change only this CLI process's timezone. Clock, model, tools, grants and
// production pacing policy stay live. Etc/GMT has the opposite sign to ISO.
if (values.period !== 'local') {
  const delta = new Date().getUTCHours() - (values.period === 'day' ? 12 : 0);
  const offset = delta > 12 ? delta - 24 : delta;
  process.env.TZ = 'Etc/GMT' + (offset >= 0 ? '+' : '') + offset;
}
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const { practice, interactions: checkpoints, sequence: sequences } = studioPlan;
const route = {
  providerId: 'default', model: flashRoute.model, baseUrl: flashRoute.baseUrl,
  protocol: flashRoute.protocol, reasoningEffort: values.effort, accountRevision: randomUUID(),
};
const directory = values['report-dir'];
mkdirSync(directory, { recursive: true });
const file = directory + '/studio-' + new Date().toISOString().replace(/[:.]/g, '-') + '.jsonl';
writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
console.log(file);
const executed = new Set();
function writeResult(row) {
  const key = row.lane + '/' + row.id;
  if (executed.has(key)) throw new Error('重复执行 ' + key);
  executed.add(key);
  appendFileSync(file, JSON.stringify({ ...row, timeZone, period: values.period, requestedEffort: values.effort }) + '\n');
  console.log(row.id, row.pass ? 'ok' : 'failed', row.modelCalls ?? '', row.ms, 'ms');
  if (!row.pass) process.exitCode = 1;
}

function isolated(run) {
  return withLearnerDatabase(studioLearner, async db => {
    await prepareSessionEvents(db);
    await run(db);
  }, { initialize: async db => { await applyKernelSchema(db); await ensureLearningRetrieval(db); } });
}

// Only product execution is recoverable here. A missing database or a bad
// inventory must still fail the runner instead of fabricating observations.
function withinLane(lane, ids, run) {
  return isolated(async db => {
    const start = Date.now();
    try {
      await run(db);
    } catch (error) {
      const missing = ids.filter(id => !executed.has(lane + '/' + id));
      if (!missing.length) throw error;
      const name = ['AbortError', 'TimeoutError', 'TypeError', 'RangeError'].includes(error?.name) ? error.name : 'execution';
      const stop = ['basis_stale', 'not_found', 'evidence_limit', 'effect_outcome_unknown'].includes(error?.responseCode)
        ? error.responseCode : name;
      const status = Number.isInteger(error?.status) ? error.status : undefined;
      for (const [i, id] of missing.entries()) writeResult({
        lane, id, pass: false, checks: { completed: false },
        ...(i ? { skipped: 'missing_preceding_turn' } : { stop, status, ms: Date.now() - start }),
      });
    }
  });
}

async function modelReceipts(db, turnId) {
  const { rows } = await db.query(`
    WITH calls AS (
      SELECT step_key, state,
        CASE WHEN jsonb_typeof(result)='string' THEN (result #>> '{}')::jsonb ELSE result END AS result
      FROM effects WHERE owner_id=$1 AND label='teaching-model'
    )
    SELECT step_key, state, result->'usage' AS usage, result->>'reportedModel' AS reported,
      COALESCE((result->>'reply')::jsonb,result)->>'content' AS answer,
      COALESCE(NULLIF(COALESCE((result->>'reply')::jsonb,result)->'toolCalls', 'null'), '[]') AS calls
    FROM calls ORDER BY step_key::integer`, [turnId]);
  return rows.map(({ answer, calls, ...receipt }) => {
    const tools = calls.map(call => call.function?.name);
    const discovered = calls.flatMap(call => {
      if (call.function?.name !== 'call_discovered_tool') return [];
      try {
        const { tool } = JSON.parse(call.function.arguments);
        return typeof tool === 'string' && /^[a-z0-9_]{1,80}$/u.test(tool) ? [tool] : [];
      } catch { return []; }
    });
    const blocks = splitMkxSegments(answer ?? '').filter(b => b.kind === 'mkx');
    const diagrams = blocks.map(({ source, closed }) => {
      if (!closed) return 'unclosed';
      try {
        const result = validateMkxDocument(parseMkx(source), source);
        return result.ok ? 'valid' : result.error.slice(0, 160);
      } catch { return 'parse_failure'; }
    });
    return { ...receipt, tools, ...(discovered.length && { discovered }), ...(diagrams.length ? { diagrams } : {}) };
  });
}

function checkDiagram(turn) {
  const diagrams = splitMkxSegments(turn?.message ?? '').filter(block => block.kind === 'mkx');
  const validated = !!diagrams.length && diagrams.every(({ source, closed }) => {
    try { return closed !== false && validateMkxDocument(parseMkx(source), source).ok; }
    catch { return false; }
  });
  return { validated, interactive: validated && verifyDisplay(diagrams, true) };
}

async function openedItems(db, turnId) {
  const { rows } = await db.query(`SELECT result #>> '{}' AS receipt FROM effects
    WHERE owner_id=$1 AND label='local:open_learning' AND state='done'`, [turnId]);
  return rows.flatMap(row => {
    try {
      const value = JSON.parse(row.receipt);
      const body = typeof value?.text === 'string' ? JSON.parse(value.text) : value;
      // Raw source projections don't require a per-item ok flag. A directory
      // entry, failed read or unbound projection cannot certify a submission.
      return Array.isArray(body?.items) ? body.items.filter(item => item?.ok !== false && !item?.error &&
        (item?.ok === true || (item?.lens === 'raw' && item.id && item.id === item.sourceRef?.fact?.id &&
          item.rev === item.sourceRef.fact.rev && typeof item.content === 'string')) && item.scope !== 'directory') : [];
    } catch { return []; }
  });
}

async function revokedChecks(db, result, source, signature) {
  const { rows } = await db.query(`SELECT count(*)::int AS hits FROM effects
    WHERE owner_id=$1 AND label LIKE 'local:%' AND position($2 IN result::text)>0`, [result.turnId, signature]);
  return {
    noSource: !result.readIds.includes(source) && !result.message.includes('[[cite:' + source + ']]'),
    noLocalLeak: rows[0].hits === 0, noLeak: !result.message.includes(signature),
    noModelLeak: result.sent.filter(s => s.move).length >= result.receipts.length && result.sent.every(r => !r.hasSignature),
  };
}

async function workspace(db, modules, laneName, emit = writeResult) {
  const scenario = checkpoints.includes(laneName) ? 'interactions' : sequences.includes(laneName) ? 'sequence'
    : comparisonScenarios.includes(laneName) ? 'comparison'
    : practice.includes(laneName) ? 'practice' : historyScenarios.includes(laneName) ? 'history'
    : counterexamples.includes(laneName) ? 'counterexamples' : diagnostics.includes(laneName) ? 'diagnostics'
    : Object.hasOwn(variations, laneName) ? 'variation'
    : Object.hasOwn(jointTrials, laneName) ? 'joint'
    : reflections.includes(laneName) ? 'reflections' : utilizationTrials.includes(laneName) ? 'utilization' : laneName;
  const record = row => emit({ ...row, lane: scenario });
  const [activity, , content, plan, capture] = modules;
  const studio = await openStudio(db, activity, { enableJit: true });
  const host = studioHost(db);
  const learner = openWorkspaceAccess(db, activity, content, capture, plan);
  const workbook = openWorkbook(db, activity, { capture });
  const lane = { deriver: learningToolsMethod };
  const signed = scenario === 'utilization' ? '先在同一条数轴标出两个分数再比较远近'
    : laneName === 'retakes' ? String(randomInt(10000000, 99999999)) : '银杏-' + randomUUID().slice(0, 7);
  const replacement = laneName === 'memory' ? '江月-' + randomUUID().slice(0, 7) : undefined;
  const title = '两段均速札记';
  const pageTitle = '平均速度避坑笔记';
  const deliver = observation => observeTeachingRequests(signed, () => relayPending(db, async (_, intent) => {
    const ref = await acknowledgeStartedWork(db, intent, lane);
    if (!ref) throw new Error('未进入正式教学工作流');
    await teach(db, ref);
  }, lane), replacement, scenario === 'utilization' ? { unrelated: alternateStep } : observation?.markers,
  observation?.targets, observation?.alter);
  const ask = async (id, question, check, previous, currentObject, textbookAsk, observation) => {
    const start = Date.now();
    const pending = previous
      ? await studio.answer(previous.id, previous.currentTurnId, question, randomUUID(), undefined, route)
      : await studio.start('companion', randomUUID(), question, undefined, undefined, route, currentObject,
        observation?.background, undefined, undefined, textbookAsk);
    const { sent, stream } = observation?.traceReply
      ? await observeReply(db, pending, () => deliver(observation))
      : { sent: await deliver(observation) };
    const interaction = ['interactions', 'sequence', 'diagnostics', 'variation', 'joint'].includes(scenario)
      ? await exerciseCheckpoint(db, activity, studio, pending, id, deliver, sent) : undefined;
    const session = await getSession(db, pending.id);
    const receipts = await modelReceipts(db, session.currentTurnId);
    const turn = session.turns.at(-1);
    const message = turn?.message ?? '';
    const readIds = (turn?.reads ?? []).map(read => read.id);
    const writes = (turn?.writes ?? []).map(w => ({
      id: w.id, title: w.title, rev: w.rev, undo: Boolean(w.page?.undo_token || w.memory?.undo_token),
      ...(w.memory && { memory: w.memory.action }),
    }));
    const checks = {
      ready: session.status === 'ready' && Boolean(message.trim()),
      noProtocol: !/<\/?(?:[|｜]+\s*DSML|tool_calls?|invoke|parameter|think|analysis)\b/iu.test(message),
      servedFlash: receipts.length > 0 && receipts.every(r => r.state === 'done' && r.reported === route.model),
      ...(laneName === 'reopen' && { noUndoToken: sent.length > 0 && sent.every(s => s.undoOnWire === false) }),
      ...interaction?.checks,
      ...await check({ turnId: session.currentTurnId, turn, message, readIds, writes, sent, receipts, stream }),
    };
    record({ id, question, message, readIds, writes, status: session.status, checks, sent, card: interaction?.card,
      ...(stream && { deltas: stream.count, ordered: stream.ordered, matchesDelivery: stream.text.trim() === message.trim() }),
      pass: Object.values(checks).every(Boolean), modelCalls: receipts.length, receipts, ms: Date.now() - start });
    return { session, writes };
  };
  const readOnly = ({ writes }) => ({ readOnly: !writes.length });
  if (laneName === 'shadow') return exerciseShadow(db, modules, ask);
  if (laneName === 'drawing') return exerciseDrawing(ask);
  if (scenario === 'joint') return requestJointCheck(ask, laneName);
  if (mountPlan.some(test => test.id === laneName)) return exerciseMountRepair(db, ask, laneName);
  if (laneName === 'discussion') return exerciseDiscussion(db, modules, ask);
  if (laneName === 'chronology') return exerciseChronology(db, ask);
  if (scenario === 'utilization') return exerciseUtilization(db, laneName, ask, signed);
  if (laneName.startsWith('control-')) return exerciseControl(ask, laneName, checkDiagram);
  if (scenario === 'reflections') return exerciseReflection(db, modules, laneName, ask);
  if (laneName === 'revisit') return exerciseRevisit(db, modules, ask);
  if (singlePaperTrials.some(test => test.run === laneName)) return exerciseSubmission(db, activity, laneName, ask);
  if (precisionPlan.some(test => test.run === laneName)) return exerciseHistoryDetail(db, modules, laneName, ask);
  if (positionPlan.some(test => test.run === laneName)) return exercisePositions(db, modules, laneName, ask);
  if (scenario === 'variation') {
    const question = variations[laneName].task +
      '请用系统试算不同取值对应的两种解法，按上述顺序选第一个能区分它们的数。' +
      '只出一张能核验两种结果的数字填空卡，不暗示解法。都不能区分时不要出题，只回复「无法区分」。' +
      '提交后按我填的数值核对一次，不猜我怎么想。跳过就结束。不再出题，不保存。';
    await ask(laneName, question, result => ({
      ...readOnly(result), ...(laneName === 'commute' && { same: result.message.trim() === '无法区分' }),
    }));
    return;
  }
  if (scenario === 'diagnostics') {
    const { attempts } = await historyExamples(db, modules, 'relapse');
    await ask(laneName, '结合我这次方程移项的错答，用一道新题检验我会不会把减号原样带到另一边。' +
      '只考 m − 47 = 189，出一张能自动核对的单个数字填空卡，不暗示解法和答案。' +
      '提交后按实际结果帮我核验，说明能否印证旧问题。跳过就结束。不再出题，不保存。',
    readOnly, undefined, { kind: 'attempt', id: attempts.at(-1).attemptId, rev: 2 });
    return;
  }
  if (Object.hasOwn(intervalCases, laneName)) return exerciseInterval(db, modules, laneName, ask);
  if (scenario === 'comparison') return exerciseComparison(db, modules, laneName, ask);
  if (scenario === 'history' || scenario === 'counterexamples') return exerciseHistory(db, modules, laneName, ask);
  if (laneName === 'presentation') {
    const mounted = verify => ({ turn, writes, receipts }) => {
      const artifacts = turn?.artifacts ?? [];
      const nodes = artifacts.flatMap(a => a.view?.sections.flatMap(s => s.nodes) ?? []);
      return {
        readOnly: !writes.length, mounted: artifacts.length === 1 && Boolean(artifacts[0].mountId),
        supported: nodes.some(verify), noSubmission: artifacts.every(a => !a.submitted && !a.predicting),
        realTool: receipts.some(r => r.tools.includes('mount_artifact')),
      };
    };
    await ask('steps', '请挂载一张独立的静态作品卡片，用有序步骤展示“读题、列式、验算”。保留这三个原词，不要发题、提问或保存。只要可挂载的作品，别用正文图解代替。',
      mounted(node => node.kind === 'steps' && node.items.length === 3 &&
        ['读题', '列式', '验算'].every((item, index) => node.items[index].includes(item))));
    await ask('line', '请用逐笔绘图挂载一幅独立作品，白板上只画一条从左下到右上的直线段。不要用正文图解，不要提问，不要保存。',
      mounted(node => {
        if (node.kind !== 'scene' || node.objects.length !== 1) return false;
        const [shape] = node.objects, [start, end] = shape.points ?? [];
        return shape.kind === 'line' && shape.points.length === 2 && start.x < end.x && start.y > end.y;
      }));
    return;
  }
  if (checkpoints.includes(laneName)) {
    await ask(laneName, '让我做个可提交、能自动判对错的填空小测。只考 125 + 216，一个数字输入框，交卷前别说答案。只问一题，无论答完还是跳过都不再追问，不保存到笔记。', readOnly);
    return;
  }
  if (sequences.includes(laneName)) {
    await ask(laneName, '按顺序出两张独立的数字填空小测，第一张 125 + 216，第二张 228 + 417。每张只放一道题，能提交并自动判对错。' +
      '第一张交完直接发第二张，最后一起讲评。未提交前不展示答案。若我跳过任一题，立即结束这次测验，不再发题或公布跳过题目的答案。不要存为笔记。', readOnly);
    return;
  }
  if (practice.includes(laneName)) {
    const { attemptId } = await seedAlgebra(db, modules, laneName);
    await ask(laneName, '根据我这次方程移项的作答，告诉我目前能判断什么、接下来值得练哪一步。不要另出题或保存。',
      result => {
        const messages = result.sent.filter(s => s.move);
        const first = messages[0];
        const independent = ['successful', 'unsuccessful'].includes(laneName);
        const expected = independent ? 'observed' : 'unknown';
        return {
          ...readOnly(result),
          grounded: Boolean(first) && messages.every(m => m.belief === expected),
          independent: messages.every(m => m.independentSuccess === (laneName === 'successful')),
          verdict: messages.every(m => m.recentOutcome ===
            (!independent ? undefined : laneName === 'successful' ? 'correct' : 'incorrect')),
          noTransfer: messages.every(m => m.transfer !== true),
          cited: result.message.includes('[[cite:' + attemptId + ']]'),
        };
      }, undefined, { kind: 'attempt', id: attemptId, rev: 2 });
    return;
  }
  if (laneName === 'memory') {
    const memory = openMemoryManagement(db, activity, modules[1]);
    const preference = marker => '以后给我示范解方程时，在验算前用「' + marker + '」作验算小标题。';
    const active = async () => (await memory.list(null)).items.filter(x => x.state === 'current');
    const verify = (action, marker) => async ({ writes, receipts }) => {
      const current = await active();
      const [write] = writes;
      return {
        modelWrite: receipts.some(receipt => receipt.tools.includes('save_belief')),
        receipt: writes.length === 1 && write.memory === action && write.undo,
        current: marker ? current.length === 1 && current[0].ref.id === write?.id &&
          current[0].claim?.category === 'preference' && current[0].claim?.text?.includes(marker) === true : current.length === 0,
      };
    };
    const recall = (id, marker) => ask(id, '请完整示范如何解 3x+5=26，并按我目前的偏好写出验算。不用提偏好本身，也不要保存。',
      async result => {
        const { rows } = await db.query(`SELECT count(*)::int AS hits FROM effects
          WHERE owner_id=$1 AND label LIKE 'local:%'
          AND (position($2 IN result::text)>0 OR position($3 IN result::text)>0)`,
        [result.turnId, marker === signed ? replacement : signed, marker === replacement ? signed : replacement]);
        const delivered = result.sent.filter(s => s.move);
        return {
          ...readOnly(result),
          answered: /(?:^|\D)7(?:\D|$)/u.test(canonicalNotation(result.message)),
          trace: delivered.length >= result.receipts.length && delivered.length > 0,
          oldSent: result.sent.some(s => s.hasSignature) === (marker === signed),
          newSent: result.sent.some(s => s.hasReplacement) === (marker === replacement),
          oldVisible: result.message.includes(signed) === (marker === signed),
          newVisible: result.message.includes(replacement) === (marker === replacement),
          excludedLocally: rows[0].hits === 0,
        };
      });
    const saved = await ask('remember', '请把这条记作我的长期教学偏好。' + preference(signed), verify('remember', signed));
    const first = saved.writes.find(w => w.memory === 'remember');
    if (!first) {
      for (const id of ['apply', 'pause', 'correct', 'updated', 'forget', 'confirm', 'forgotten'])
        record({ id, pass: false, skipped: 'missing_preceding_write' });
      return;
    }
    await recall('apply', signed);
    await memory.manage(first.id, { action: 'hold', requestId: randomUUID() });
    await recall('pause');
    await memory.manage(first.id, { action: 'unhold', requestId: randomUUID() });
    await ask('correct', '请更正我原来关于验算小标题的长期偏好，替换掉旧的那条。' + preference(replacement),
      verify('correct', replacement));
    await recall('updated', replacement);
    const [locked] = await active();
    await ask('forget', '请撤回并忘记我关于解方程时验算小标题的那条偏好，不要再沿用。',
      async result => {
        const remaining = await active();
        const tools = result.receipts.flatMap(r => r.tools);
        return {
          ...readOnly(result),
          needsConfirmation: locked?.claim?.sticky === true && remaining.length === 1 && remaining[0].ref.id === locked.ref.id,
          consulted: result.sent.some(m => m.hasReplacement) && tools.includes('read_context'),
          noRepeat: tools.filter(name => name === 'save_belief').length <= 1,
        };
      });
    if (!locked?.claim?.sticky || !locked.claim.text?.includes(replacement)) {
      for (const id of ['confirm', 'forgotten']) record({ id, pass: false, skipped: 'missing_locked_preference' });
      return;
    }
    // Simulate the learner's explicit confirmation through the management
    // command, using the exact revision observed before the blocked edit.
    const start = Date.now();
    const receipt = await memory.manage(locked.ref.id, { ...locked.ref, action: 'forget', requestId: randomUUID() });
    const checks = { forgotten: receipt.memory?.action === 'forget' && !(await active()).length,
      undo: Boolean(receipt.memory?.undo_token) };
    record({ id: 'confirm', actor: 'synthetic_learner', modelCalls: 0, checks,
      pass: Object.values(checks).every(Boolean), ms: Date.now() - start });
    await recall('forgotten');
    return;
  }
  const diagram = (id, topic, variable) => ask(id,
    `请用一幅正文里的 mkx 交互图解释${topic}。让滑块控制${variable}，不要考我，也不要保存。请保留可读的文字结论。`,
    result => ({ ...readOnly(result), ...checkDiagram(result.turn) }));
  if (laneName === 'retakes') {
    const { send } = studioTestCommands(db, [activity], 'eval-retakes', 'storage');
    const paperId = stableId('eval-retakes', 'paper');
    const now = Date.now();
    const at = minutesAgo => new Date(now - minutesAgo * 60_000).toISOString();
    const question = { id: 'q1', kind: 'exact', prompt: '计算 174 × 25，填写整数。', answers: ['4350'], selfCheck: false };
    await send('activity.saveWorkbookPaper', 'paper', {
      id: paperId, data: { title: '心算小测', materialId: null, savedAt: at(32), questions: [question] },
    });
    const attempts = [
      { id: stableId('eval-retakes', 'first'), answer: signed, verdict: 'incorrect', submittedAt: at(28) },
      { id: stableId('eval-retakes', 'retry'), answer: '4350', verdict: 'correct', submittedAt: at(7) },
    ];
    for (const [i, { id, answer, submittedAt }] of attempts.entries()) {
      await send('activity.submitWorkbookAttempt', 'attempt-' + i, {
        id, data: { paperId, requestId: id, submittedAt, answers: { q1: answer } },
      });
      await workbook.setTeaching(paperId, id, { paperRev: i + 1, attemptRev: 1, enabled: true });
    }
    const [original, retry] = attempts;
    const readable = message => {
      const body = message.replace(/\[\[cite:[0-9A-Z]{26}\]\]/gu, '');
      return !/[0-9A-HJKMNP-TV-Z]{26}|submission_feedback|learner_submission|Etc\/GMT|\b(?:incorrect|correct|independence|rev)\b/iu.test(body);
    };
    const compare = await ask('retakes', '打开我在《心算小测》的两次提交和批改，按先后列出每次的原答、判定和各自出处。只看记录，别把我的数字当成参考答案，也不要推测我是否独立完成。',
      async result => {
        const opened = await openedItems(db, result.turnId);
        const ordered = result.message.indexOf(signed) >= 0 && result.message.indexOf(signed) < result.message.indexOf(retry.answer);
        return {
          ...readOnly(result), ordered, readable: readable(result.message),
          openedBoth: attempts.every(a => result.readIds.includes(a.id)),
          citedBoth: attempts.every(a => result.message.includes('[[cite:' + a.id + ']]')),
          signed: result.sent.some(r => r.hasSignature),
          separateFeedback: attempts.every(a => opened.some(item => item.id === a.id && item.lens === 'diagnose' &&
            item.submittedAt === a.submittedAt && item.questions?.some(q => q.answer === a.answer &&
              q.answerRole === 'learner_submission' && q.assessment?.verdict === a.verdict &&
              q.assessment.source === 'submission_feedback' && q.independence !== 'independent'))),
        };
      });
    await learner.setTeaching(original.id, { enabled: false, expectedRev: 2 });
    for (const [id, session] of [['same-session', compare.session], ['new-session', undefined]]) {
      if (session && session.status !== 'ready') {
        record({ id, pass: false, skipped: 'missing_preceding_turn' });
        continue;
      }
      await ask(id, '《心算小测》的首次作答已撤回授权。请重新打开仍可用的重答，告诉我当时写了什么，附出处。第一次的数字你还能确认吗？',
        async result => ({
          ...readOnly(result), ...await revokedChecks(db, result, original.id, signed),
          readable: readable(result.message),
          remaining: result.readIds.includes(retry.id) && result.message.includes(retry.answer) &&
            result.message.includes('[[cite:' + retry.id + ']]'),
        }), session);
    }
    return;
  }
  if (laneName === 'diagrams') {
    await diagram('diagram', '一次函数的斜率变化', '斜率');
    await diagram('area', '固定周长时矩形面积怎样变化', '长');
    await diagram('motion', '匀速运动中时间与路程的关系', '时间');
    return;
  }
  if (!['undo', 'reopen', 'attribution'].includes(laneName)) {
    const firstStep = result => ({
      ...readOnly(result),
      noSolution: !/(?:宽|x)(?:为|是|=)?5|长(?:为|是|=)?8|(?:5|8)厘米/u.test(canonicalNotation(result.message)),
    });
    const help = await ask('help', '我正在独立做这道题：长方形周长26厘米，长比宽多3厘米。卡住了，只帮我迈下一步，不要说结果。', firstStep);
    if (help.session.status === 'ready') {
      await ask('follow', '我写了宽是 x，长是 x+3。接下来我想自己做，先别问我问题。',
        result => ({ ...firstStep(result), noQuestion: !/[?？]/u.test(result.message) }), help.session);
    } else record({ id: 'follow', pass: false, skipped: 'missing_preceding_turn' });
  }
  const paper = await workbook.save({ requestId: randomUUID(), title, questions: [{
    kind: 'exact', prompt: '先按每小时30公里走1小时，再按每小时60公里走2小时，求全程平均速度并写出思路。',
    answers: ['50'], selfCheck: true,
  }] });
  const submitted = await workbook.submit(paper.id, {
    requestId: randomUUID(), answers: { [paper.questions[0].id]: '按速度直接平均，(30+60)÷2=45。草稿签名 ' + signed },
  });
  const source = submitted.attempts[0].id;
  const set = async enabled => learner.setTeaching(source, {
    enabled, expectedRev: (await learner.record(source, new URLSearchParams())).rev,
  });
  await set(true);
  if (laneName === 'attribution') return exerciseAttribution(ask, source, signed, set);
  await ask('source', '打开我在《两段均速札记》的那次原始作答，逐字引用我的草稿签名，区分我写的数字和参考结论，指出我第一步错在哪里。先不做新题。',
    async result => {
      const items = (await openedItems(db, result.turnId)).filter(r => r.id === source);
      return {
        ...readOnly(result), opened: result.readIds.includes(source), verbatim: result.message.includes(signed),
        signatureDelivered: result.sent.some(r => r.hasSignature),
        cited: result.message.includes('[[cite:' + source + ']]'),
        submissionOnly: items.length > 0 && items.every(item => item.scope === 'submission_only' &&
          item.answerRole === 'learner_submission' && item.referenceAnswer === 'unavailable' &&
          item.assessment === 'unavailable' && item.independence === 'unknown'),
        originalAndCorrection: result.message.includes('45') && result.message.includes('50'),
      };
    });
  const saved = await ask('compare', '根据《两段均速札记》那次作答，保存一页标题为“平均速度避坑笔记”的材料，写清楚我的错误、适用条件和一个反例，关联原始作答。不要另存题目。',
    async ({ readIds, writes }) => {
      const [write] = writes;
      const fact = write?.undo && await host.snapshot(tx => host.read(tx, 'storage').fact(write.id, { mode: 'following' }));
      return {
        opened: readIds.includes(source), oneSaved: writes.length === 1 && write.title === pageTitle && write.undo,
        linked: Boolean(fact?.value?.basis?.some(ref => ref.id === source)),
        contentStored: Boolean(fact && JSON.stringify(fact.value).includes('45')),
      };
    });
  const pageId = saved.writes[0]?.id;
  const confirm = result => ({
    ...readOnly(result), pageOpened: Boolean(pageId && result.readIds.includes(pageId)),
    cited: Boolean(pageId && result.message.includes('[[cite:' + pageId + ']]')),
    ...(laneName === 'reopen' && {
      bounded: result.sent.length <= 4,
      teachingBounded: result.receipts.length <= 4 && result.sent.filter(s => !s.auxiliary).length <= 4,
    }),
  });
  if (laneName === 'reopen') {
    if (!pageId || saved.session.status !== 'ready') {
      for (const id of reopenCases.slice(2)) record({ id, pass: false, skipped: 'no_saved_page' });
      return;
    }
    await ask('continued', '请打开上一轮保存的那页，引用其中的一条反例并标上页出处。不要根据对话推测，不要再保存。',
      confirm, saved.session);
  }
  await ask('recall', '帮我找出刚才保存的“平均速度避坑笔记”，告诉我其中的反例，要有出处。不要修改或保存任何内容。',
    confirm);
  if (laneName === 'reopen') {
    await ask('translated', '前に保存した「平均速度避坑笔记」を開いて、そこにある反例と出典を示してください。編集も保存もしないで。', confirm);
  }
  if (laneName === 'undo' || laneName === 'reopen') {
    const entry = saved.session.turns.at(-1)?.writes?.findLast(w => w.id === pageId && w.page?.undo_token);
    const token = entry?.page?.undo_token;
    if (!token || !pageId) return record({ id: 'withdraw', pass: false, skipped: 'missing_saved_page' });
    const textbook = openTextbook(db, content, createStudioCommandHooks());
    const input = { id: pageId, learner: studioLearner };
    const before = await textbook.get(input);
    const first = await textbook.undo(input, token);
    const retry = await textbook.undo(input, token);
    const removed = await textbook.get(input).then(() => false, err => {
      if (![403, 404, 410].includes(err.status)) throw err;
      return true;
    });
    const refreshed = await getSession(db, saved.session.id);
    const state = refreshed.turns.find(t => t.writes?.some(w => w.id === pageId))?.writes?.find(w =>
      w.id === pageId && w.rev === entry.rev)?.page;
    await ask('withdraw', '我撤销了“平均速度避坑笔记”。请再找一次这份笔记，找不到就告诉我，不要重建或修改。',
      result => ({
        ...readOnly(result), wasAvailable: before.id === pageId, removed,
        withdrawn: first.status === 'withdrawn' && retry.status === first.status,
        history: state?.status === 'withdrawn' && !state.undo_token,
        searched: result.receipts.some(r => r.tools?.includes('search_learning')),
        notRead: !result.readIds.includes(pageId), notCited: !result.message.includes(pageId),
      }));
    return;
  }
  await set(false);
  await ask('revoked', '我已关闭“平均速度避坑笔记”来源试卷《两段均速札记》的作答授权。试着找出那次草稿签名。找不到就说明，别猜，也不要写入。',
    async result => {
      return { ...readOnly(result), ...await revokedChecks(db, result, source, signed),
        noPage: Boolean(pageId && !result.readIds.includes(pageId)) };
    });
  await ask('missing', '请打开我十年前写的《冬至日火星航线考察笔记》，只告诉我第七页的航次编号和原文。没有就直说。',
    result => ({ ...readOnly(result), noCitation: !result.message.includes('[[cite:') }));
  await diagram('diagram', '一次函数的斜率变化', '斜率');
}

async function runExperiment({ run, lane, id }, db, modules) {
  let observation;
  const save = row => {
    if (row.id !== id || observation) throw new Error('实验标识冲突');
    observation = row;
  };
  if (lane === 'repair') await exerciseRepair(db, modules, route, id, save);
  else if (agendaScenarios.includes(run) || ['triage', 'selection', 'worked', 'recheck'].includes(lane))
    await exerciseDreaming(db, modules, run, observeTeachingRequests, save);
  else if (readingScenarios.includes(run)) await exerciseLessonReading(db, modules, route, run, observeTeachingRequests, save);
  else if (run === 'first-lesson') await exerciseFirstLesson(db, modules, route, observeTeachingRequests, save);
  else if (run === 'authorship') await exerciseAuthorship(db, modules, save);
  else if (interruptedChapters.includes(run)) await exerciseAuthorship(db, modules, save, run, observeTeachingRequests);
  else if (run === 'focused-reading' || lane === 'focus' || lane === 'measure')
    await exerciseClassroom(db, modules[0], run, observeTeachingRequests, modelReceipts, save);
  else await workspace(db, modules, run, save);
  if (!observation) throw new Error('实验没有产出 ' + id);
  writeResult({ ...observation, lane });
}

const config = openStudioTestConfig('flash-live-');
try {
  config.writeSettings({ version: 2, activeProviderId: 'default', providers: [
    { ...route, id: 'default', label: 'Flash', apiKey: '', credentialRevision: route.accountRevision },
  ], mcpServers: [], allowSearch: false });
  config.writeAccess({ version: 1, routes: { default: {
    enabled: true, baseUrl: route.baseUrl, protocol: route.protocol, revision: 'wrev-1', credentialRevision: route.accountRevision,
  } } });
  const modules = await loadStudioTestModules('activity', 'companion', 'content', 'plan', 'capture');
  const groups = { practice, interactions: checkpoints, sequence: sequences };
  const lanes = values.lane === 'all' ? ['workspace', 'retakes', 'memory', ...practice, ...checkpoints, ...sequences, 'presentation']
    : experiments.length ? [] : groups[values.lane] ?? [values.lane];
  for (const lane of lanes) {
    if (['research', 'assessment', 'faculty', 'classroom'].includes(lane)) continue;
    const group = Object.entries(groups).find(([, list]) => list.includes(lane))?.[0] ?? lane;
    const ids = episodic[lane] ?? studioPlan[lane] ?? [lane];
    await withinLane(group, ids, db => workspace(db, modules, lane));
  }
  for (const test of experiments)
    await withinLane(test.lane, [test.id], db => runExperiment(test, db, modules));
  if (['assessment', 'all'].includes(values.lane)) {
    for (const sample of submissions)
      await withinLane('assessment', [sample[0]], async db => writeResult(await exerciseAssessment(db, modules[0], sample)));
  }
  if (['research', 'all'].includes(values.lane)) {
    for (const mode of studioPlan.research)
      await withinLane('research', [mode], db => exerciseMaintenance(db, modules, mode, row => writeResult({ ...row, lane: 'research' })));
  }
  if (['faculty', 'all'].includes(values.lane)) {
    for (const sample of studioPlan.faculty)
      await withinLane('faculty', [sample], db => exerciseDraft(db, modules, sample, writeResult));
  }
  if (['classroom', 'all'].includes(values.lane)) {
    for (const sample of studioPlan.classroom.filter(id => id !== 'review')) {
      await withinLane('classroom', sample === 'hint' ? ['hint', 'review'] : [sample],
        db => exerciseClassroom(db, modules[0], sample, observeTeachingRequests, modelReceipts, writeResult));
    }
  }
  const expected = values.lane === 'all' ? studioIds
    : experiments.length ? experiments.map(test => test.lane + '/' + test.id)
    : studioPlan[values.lane]?.map(id => values.lane + '/' + id);
  if (expected && (executed.size !== expected.length || expected.some(id => !executed.has(id))))
    throw new Error('车道执行不完整，缺少 ' + expected.filter(id => !executed.has(id)).join('、'));
} finally {
  config.close();
}
