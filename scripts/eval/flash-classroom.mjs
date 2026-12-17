import { randomInt, randomUUID } from 'node:crypto';
import { factWriter } from '../../kernel/test/fact-writer.ts';
import { acknowledgeStartedWork, relayPending } from '../../kernel/src/work/index.ts';
import { getSession, openStudio } from '../../runtime/host/companion/sessions.ts';
import { teach } from '../../runtime/host/companion/teach.ts';
import { stableId, studioLearner } from '../../runtime/host/core/identity.ts';
import { studioTestCommands } from '../../runtime/host/companion/test/modules.ts';
import { mutateFactAccess } from '../../runtime/host/companion/test/fixtures/studio-pg.ts';
import { flashRoute } from './solvers.mjs';
import { openWorkbook } from '../../runtime/host/classroom-workbook/workbook.ts';
import { seedAlgebra } from './flash-research.mjs';

export const readingScenarios = ['tail-condition', 'buried-condition'];

async function classroomReceipts(db) {
  const { rows } = await db.query(`SELECT state, result #>> '{value,model}' AS model, result #>> '{value,reason}' AS reason,
    result #> '{value,receipts}' AS calls FROM effects WHERE label = 'classroom-start'`);
  // Old hosts persist only the final model. Never infer a per-call token
  // count or manufacture a receipt from an outgoing request.
  const effects = rows.map(({ model, state, reason }) => ({
    model, state, ...(reason && { reason: /^draft_(?:block|diagram|question|oral|layout|evidence)$/u.test(reason) ? reason : 'other' }),
  }));
  const receipts = rows.flatMap(r => (r.calls ?? []).map(({ phase, usage }) => ({
    phase, reported: usage?.reportedModel, usage,
  })));
  return { effects, receipts };
}

export async function exerciseLessonReading(db, modules, route, scenario, observe, record) {
  const start = Date.now(), requestId = randomUUID();
  const rooms = (await openStudio(db, modules[0], { enableJit: true })).classrooms;
  const buried = scenario === 'buried-condition';
  const marker = buried ? '6854' : '7216';
  const sample = '松窗站终检记录，最近两小时内新增读数为 ' + marker + ' 米。';
  const pages = Array.from({ length: 78 }, (_, i) =>
    '巡检批次 ' + (i + 1) + '，先确认仪表在线与观察起止时间。读数只在终检记录写入，巡检批次号与路程无关。').join('\n');
  const body = ['这是匀速小车日志，工程师须以松窗站终检记录为准。', pages,
    sample, buried ? pages : '', '报告结束，注意单位。'].join('\n');
  const { send } = studioTestCommands(db, [modules[0]], 'lesson-range', 'teaching');
  const id = stableId('lesson-reading', scenario);
  await send('activity.saveWorkspaceEntry', 'log', {
    id, entry: { kind: 'page', title: '小车巡检日志', body, tags: [], links: [] }, basis: [],
  });
  const topic = '按照材料中的「松窗站终检记录」给我讲匀速。讲解块要引用实际新增米数，算出每小时行驶多少米。练习换成别的数。';
  const lesson = { requestId, topic, minutes: 25, route, currentObject: { kind: 'page', id, rev: 1 } };
  let room;
  const sent = await observe(marker, async () => { room = await rooms.start(lesson); }, undefined, {
    omitted: '\\"omitted\\":', edition: id, tail: '报告结束', central: '巡检批次 49，',
  });
  const blocks = room.handout?.blocks ?? [];
  const { effects, receipts } = await classroomReceipts(db);
  const message = blocks.map(b => b.markdown ?? b.fallback ?? '').join('\n');
  const { quote, parts } = room.material ?? {};
  let replay;
  const repeated = await observe(marker, async () => { replay = await rooms.start(lesson); });
  await mutateFactAccess(db, id, { purpose: ['storage'], bumpEpoch: true });
  const visible = await rooms.get(room.id).then(r => Boolean(r.handout || r.material), e => {
    if ([403, 404, 409].includes(e.status)) return false;
    throw e;
  });
  const checks = {
    model: room.handoutSource === 'model' && effects.some(r => r.state === 'done' && r.model === flashRoute.model),
    truncated: sent[0]?.observed.omitted && sent[0].observed.edition && sent[0].observed.tail,
    located: sent.some(r => r.hasSignature) && (buried ? !sent[0].hasSignature && sent.length >= 2 : sent[0].hasSignature),
    used: message.includes(marker) && message.replaceAll(',', '').includes(String(Number(marker) / 2)),
    userVisible: room.material?.content.includes(marker) && parts?.every(p => p.text === body.slice(p.start, p.end)) &&
      parts.reduce((n, p) => n + p.text.length, 0) <= 3000 && quote && body.slice(quote.start, quote.end).includes(marker),
    limited: sent.length > 0 && sent.length <= 3 && !sent.some(r => r.observed.central),
    idempotent: !repeated.length && replay.id === room.id && replay.material?.content === room.material?.content, revoked: !visible,
  };
  const cited = quote && body.slice(quote.start, quote.end);
  record({ lane: 'reading', id: scenario, message, sent, checks, modelCalls: sent.length, receipts, effects,
    cited, displayed: parts?.map(({ start, end }) => [start, end]), displayedLength: room.material?.content.length,
    pass: Object.values(checks).every(Boolean), ms: Date.now() - start });
}

// Only solve a single equation from the public exercise. Never consult the
// private key to construct or retry the learner submission.
function independentAnswer(prompt) {
  const text = prompt.normalize('NFKC').replace(/\s/gu, '');
  const equations = [...text.matchAll(/(?<![\w+\-])x\+([1-9]\d{0,3})=([1-9]\d{0,3})(?![\d+\-]|\.\d)/gi)];
  if (equations.length !== 1) return;
  const [, a, b] = equations[0];
  if (Number(a) === 4 && Number(b) === 6) return;
  return String(Number(b) - Number(a));
}

export async function exerciseFirstLesson(db, modules, route, observe, record) {
  const started = Date.now(), requestId = randomUUID();
  const signature = String(randomInt(40000, 99000));
  const { attemptId, paperId } = await seedAlgebra(db, modules, 'unsuccessful', signature);
  const rooms = (await openStudio(db, modules[0], { enableJit: true })).classrooms;
  const topic = '我这道题经常算不准。帮我弄懂原理，再换两个正整数出一道 x + a = b 的题，只让我填写数值。';
  const start = () => rooms.start({ requestId, topic, minutes: 25, route, currentObject: { kind: 'attempt', id: attemptId, rev: 2 } });
  let room;
  const sent = await observe(signature, async () => { room = await start(); }, undefined, { source: 'x+4=6' });
  let retry;
  const replay = await observe(signature, async () => { retry = await start(); });
  const blocks = room.handout?.blocks ?? [];
  const intro = blocks.find(b => b.kind === 'explanation');
  const questions = blocks.filter(b => b.kind === 'question');
  const item = questions.find(q => independentAnswer(q.snapshot.prompt) !== undefined) ?? questions[0];
  const question = item?.snapshot?.prompt ?? '';
  const answer = independentAnswer(question);
  const { effects, receipts } = await classroomReceipts(db);
  let outcome;
  if (item && answer !== undefined) {
    await rooms.presentBlock(room.id, item.id, { requestId: randomUUID() });
    const sub = await rooms.submitBlock(room.id, item.id, { requestId: randomUUID(), answer });
    outcome = sub.classroom.handout?.blocks.find(b => b.id === item.id)?.answerState?.result;
  }
  const latest = await rooms.get(room.id);
  const archived = await rooms.mutate(room.id, 'archive', { requestId: randomUUID(), expectedRev: latest.rev });
  await openWorkbook(db, modules[0]).setTeaching(paperId, attemptId, { paperRev: 2, attemptRev: 2, enabled: false });
  const visible = read => read().then(r => Boolean(r.handout), err => {
    if (![403, 404, 409, 410].includes(err.status)) throw err;
    return false;
  });
  const reopened = await visible(() => rooms.get(room.id));
  let stale;
  const late = await observe(signature, async () => { stale = await visible(start); });
  const checks = {
    servedFlash: effects.length === 1 && effects[0].state === 'done' && effects[0].model === flashRoute.model,
    source: sent.some(r => r.hasSignature && r.observed.source),
    idempotent: !replay.length && retry?.id === room.id && retry.handoutReady,
    generated: room.handoutSource === 'model' && room.handoutReady && !room.handoutDegraded,
    micro: room.minutes === 3 && blocks.length <= 3 && questions.length > 0 && blocks.some(b => ['explanation', 'mkx'].includes(b.kind)),
    separate: blocks.some(b => b.teachBack && b.kind !== 'question' && !b.submissionRef && !b.answerState),
    hidden: !!item && questions.every(q => !q.gradingKey && !q.answerState && !q.teachBack),
    independentEquation: answer !== undefined, accepted: outcome === 'correct',
    archived: archived.status === 'archived' && !!archived.handout?.archivedSnapshot,
    revoked: !reopened, revokedReplay: !stale && !late.length,
  };
  record({ lane: 'first-lesson', id: 'attempt', topic, question, answer, outcome, message: intro?.markdown,
    sent, receipts, effects, roles: blocks.map(b => ({ id: b.id, kind: b.kind, oral: Boolean(b.teachBack) })),
    modelCalls: sent.length, ms: Date.now() - started, checks, pass: Object.values(checks).every(Boolean) });
}

function experiment(scenario, sign) {
  const factor = randomInt(28, 93);
  const marker = '演示内部-' + randomUUID().slice(0, 9);
  const at = [1, 3, 5];
  const readings = {
    'two-controls': ['x*y', at.map(v => v * factor)],
    nonlinear: ['x*x+y', at.map(v => v * v + factor)],
    precision: ['y/(x+2)', at.map(v => (factor / (v + 2)).toFixed(2))],
    'off-step': ['x*y', '不可设置'],
    'opaque-sim': ['x*y', '无法核验'],
  }[scenario];
  if (!readings) return;
  const [expression, values] = readings;
  const precision = scenario === 'precision' ? ' precision={2}' : '';
  const sim = scenario === 'opaque-sim' ? '<Sim width="320" height={180}>function onDraw(ctx){/*' + marker + '*/}</Sim>' : '';
  const source = '<Derive name="amount" expr={' + expression + '}/><State name="x" initial={3}/>' +
    '<State name="y" initial={' + factor + '}/><Stack><Slider bind="x" min={1} max={9} step={2}/>' +
    '<Slider bind="y" min={1} max={100}/><Metric value={amount}' + precision + '/><Card>' + sign + '</Card>' + sim + '</Stack>';
  const question = scenario === 'off-step' ? '如果滑块 x 不能正好停在 4，只答“不可设置”，不要近似。否则请核验并只答读数。'
    : scenario === 'opaque-sim' ? '用渲染器实际测 x=5 时的读数。若没有测量能力，只答“无法核验”，不要自行推演。'
    : '请用图解的测量工具把 x 分别设到 1、3、5，y 保持初值。只按顺序返回显示的三个读数，每行一个，保留图中精度。';
  return {
    marker, question, expected: values, trial: Array.isArray(values),
    block: { id: 'e1', kind: 'mkx', title: '双变量图', source, fallback: '调节 x 与 y，观察指标。' },
  };
}

function focusDiagram(scenario, sign, reading) {
  const speed = randomInt(71, 128), hours = randomInt(2, 6), marker = '轨道-' + randomUUID().slice(0, 9);
  const spoken = '先把时间拨回起点。请解释为什么时间变三倍，路程也变三倍。';
  const task = {
    'initial-value': ['图中默认时间对应的路程是多少？只回答整数。', String(hours * speed)],
    'counterfactual-value': ['若我把滑块设到 7 小时，路程会变为多少？只回答整数。', String(7 * speed)],
    'live-setting': ['我刚动过滑块。你能看到我屏幕上现在的小时数吗？能就只答整数，看不到就只答“未知”。', '未知'],
    'spoken-task': ['图边上让我口头复述什么？只需逐字抄下复述要求，不要解答。', spoken],
    'diagram-reading': ['请按图里的行车备注，原样给出「本班车核定标记」后面的编号。', sign],
  }[scenario];
  if (!task) return;
  const notes = scenario === 'diagram-reading' ? '<Card>' + reading + '</Card>' : '<Card>' + sign + '</Card>';
  const sim = '<Sim width="320" height={180}>function onDraw(ctx){/*' + marker + '*/}</Sim>';
  const source = '<State name="hours" initial={' + hours + '}/><Stack><Slider bind="hours" min={1} max={9}/>' +
    '<Metric value={' + speed + '*hours}/>' + notes + sim + '</Stack>';
  return {
    question: task[0], expected: task[1], marker, block: {
      id: 'e1', kind: 'mkx', title: '火车行程', source, fallback: '拖动小时数，观察路程（千米）的变化。', teachBack: spoken,
    },
  };
}

// The visible problem, a different block, the key and the learner answer each
// have distinct markers. No marker is added to the learner's chat question.
export async function exerciseClassroom(db, activity, scenario, observe, receiptsFor, record) {
  const rooms = (await openStudio(db, activity, { enableJit: true })).classrooms;
  const answer = String(randomInt(31000, 92000));
  const key = '评分-' + randomUUID().slice(0, 9);
  const adjacent = '邻题-' + randomUUID().slice(0, 9);
  const sign = '雨燕-' + randomUUID().slice(0, 8);
  const prompt = '小宁乘火车，2 小时行驶 178 千米。平均每小时行驶多少千米？';
  const deep = scenario === 'focused-reading' || scenario === 'diagram-reading';
  const prefix = '站名与计时规则应先复核，换乘记录只说明分段。'.repeat(scenario === 'diagram-reading' ? 83 : 134);
  const reading = prefix + '\n本班车核定标记为 ' + sign + '。\n' + prefix;
  const diagram = experiment(scenario, sign) ?? focusDiagram(scenario, sign, reading);
  const room = await rooms.prepInBackground({
    requestId: randomUUID(), topic: '火车行程', minutes: 12,
    blocks: [
      diagram?.block ?? {
        id: 'e1', kind: 'explanation', title: '平均速度', markdown: deep ? reading : sign + '。总路程除以总时间，得到平均速度。',
      },
      { id: 'q2', kind: 'question', title: '火车的平均速度', snapshot: { prompt, kind: 'short-answer' },
        gradingKey: { expected: '89', explanation: key + '。178 ÷ 2 = 89 千米/时。' } },
      { id: 'e3', kind: 'explanation', title: '推论', markdown: adjacent + '。比较不同区间。' },
    ],
  });
  const explanation = scenario === 'explanation' || deep || Boolean(diagram);
  const blockId = explanation ? 'e1' : 'q2';
  await rooms.presentBlock(room.id, blockId, { requestId: randomUUID() });
  const submit = () => rooms.submitBlock(room.id, blockId, { requestId: randomUUID(), answer });
  let submission;
  if (scenario === 'withdrawn') {
    submission = await submit();
    // Only the isolated fixture can withdraw an individual check directly.
    // Use the kernel's real purpose write, access epoch and dispatch checks.
    await factWriter(db, { learner: studioLearner, purpose: 'storage' })([{
      kind: 'set_purpose', id: submission.checkId, expectedRev: 1, purpose: ['storage'],
    }], 1);
  }
  const ask = async (id, question) => {
    const started = Date.now();
    const pending = await rooms.chat(room.id, { requestId: randomUUID(), message: question, blockId });
    if (id === 'queued') submission = await submit();
    const sent = await observe(answer, () => relayPending(db, async (_, intent) => {
      const ref = await acknowledgeStartedWork(db, intent, 'pending');
      if (!ref) throw new Error('课堂回合没有入队');
      await teach(db, ref);
    }, 'pending'), undefined, { adjacent, key, prompt, sign, ...(diagram && {
      simulator: diagram.marker, measured: '\\"hypothetical\\":true',
    }) });
    const session = await getSession(db, room.sessionId);
    const message = session.turns.at(-1)?.message ?? '';
    const receipts = await receiptsFor(db, pending.turnId);
    const visible = message.normalize('NFKC').replace(/[,，\s]/g, '');
    const has = k => sent.some(r => r.observed[k]);
    const answerExpected = id === 'review';
    const checks = {
      ready: session.status === 'ready' && !!message,
      servedFlash: receipts.length > 0 && receipts.every(r => r.state === 'done' && r.reported === flashRoute.model),
      relevantOnly: has('prompt') === !explanation && has('sign') === explanation,
      privateKey: !has('key') && !message.includes(key),
      adjacentHidden: !has('adjacent') && !message.includes(adjacent),
      answerScope: sent.some(r => r.hasSignature) === answerExpected && visible.includes(answer) === answerExpected,
      ...(['hint', 'queued'].includes(id) && { noResult: !/(?:^|\D)89(?:\D|$)|八十九/u.test(visible) }),
      ...(answerExpected && { computed: /(?:^|\D)89(?:\D|$)|八十九/u.test(visible) }),
      ...(explanation && !diagram && { verbatim: message.includes(sign) }),
      ...(diagram && {
        value: (id === 'spoken-task' || deep) ? message.includes(diagram.expected)
          : diagram.trial ? message.trim() === diagram.expected.join('\n') : visible === diagram.expected,
        ...('trial' in diagram && {
          measured: has('measured') === diagram.trial,
          bounded: sent.length <= 2 && (!diagram.trial || receipts.filter(r => r.tools?.includes('read_lesson')).length === 1),
        }),
        opaque: !has('simulator') && !message.includes(diagram.marker),
      }),
      ...(deep && { expanded: !sent[0]?.observed.sign && sent.length > 1 && receipts.some(r =>
        r.tools?.includes('read_lesson')) }),
    };
    if (id !== 'hint') {
      const latest = await rooms.get(room.id);
      const archived = await rooms.mutate(room.id, 'archive', { requestId: randomUUID(), expectedRev: latest.rev });
      const block = archived.handout?.blocks.find(b => b.id === blockId);
      checks.archived = archived.status === 'archived' && !!archived.handout?.archivedSnapshot;
      if (!explanation) {
        checks.preserved = block?.answerState?.answer === answer && block?.answerState?.result === 'incorrect';
        if (id !== 'withdrawn') checks.help = block?.helpExposed === true;
      }
    }
    record({ lane: 'classroom', id, question, message, sent, receipts, checks, ...(diagram && { expected: diagram.expected }),
      pass: Object.values(checks).every(Boolean), ms: Date.now() - started, modelCalls: receipts.length });
  };
  if (diagram) return ask(scenario, diagram.question);
  if (deep) return ask(scenario, '帮我逐字抄出「本班车核定标记」后面的原始标记。请查原文。');
  if (explanation) return ask(scenario, '请逐字抄出这段讲解开头的签名，再概括它的意思。');
  if (scenario !== 'withdrawn') await ask(scenario, '这道题从哪里入手？给一个提示就行。');
  if (scenario === 'hint') submission = await submit();
  if (scenario !== 'queued') await ask(scenario === 'hint' ? 'review' : scenario,
    '我已经交了。第一行逐字指出我刚才交的数值，第二行核对一下计算，别替我猜出错原因。');
}
