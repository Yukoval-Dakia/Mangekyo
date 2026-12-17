// End-to-end probes on a fresh synthetic learner. Only test commands establish
// the history. The model has to find the learner's records through Studio.
import { listLiveFactRows } from '../../kernel/src/host-api.ts';
import { readOffering } from '../../modules/companion/views/offering.ts';
import { stableId, studioHost } from '../../runtime/host/core/identity.ts';
import { startStudioHttp, studioJsonApi } from '../../runtime/host/companion/test/fixtures/studio-http.ts';
import { studioTestCommands } from '../../runtime/host/companion/test/modules.ts';
import { algebraNotebook, seedAlgebra, submitExample } from './flash-research.mjs';

export async function activateGoal(db, modules) {
  const { send } = studioTestCommands(db, modules, 'adaptive-evaluation', 'storage');
  const goal = stableId('adaptive-evaluation', 'goal');
  const receipt = await send('activity.setStudyGoal', 'start', { id: goal, data: { text: '独立解一元一次方程' } });
  if (receipt.state !== 'done') throw new Error('目标未生效');
  return goal;
}

export async function checkExposure(db, value) {
  if (!value) return { claimable: false, claimed: false, visible: false };
  const server = await startStudioHttp(db, {});
  try {
    const api = studioJsonApi(server.origin);
    const path = '/api/surface-plan';
    const context = {
      surface: 'today', anchor: value.placement.anchor, event: 'arrival', protected: '', online: 'true', supports: 'reminder',
    };
    const plan = await api('GET', path + '?' + new URLSearchParams(context));
    const { id, revision } = value;
    const claimable = plan.body.claimable?.id === id && plan.body.claimable?.revision === revision;
    const request = { id, revision, context, planRevision: plan.body.planRevision };
    const claim = claimable && await api('POST', path + '/claim', { ...request, requestId: 'foreground' });
    const claimed = claim?.status === 200 && !!claim.body.leaseId;
    const settle = () => api('POST', path + '/visible', {
      ...request, requestId: 'adaptive-visible', leaseId: claim.body.leaseId,
    });
    const visible = claimed && await settle();
    return {
      claimable, claimed, visible: visible?.status === 200,
      idempotent: visible?.status === 200 && (await settle()).body.duplicate === true,
    };
  } finally { await server.close(); }
}

export async function exerciseRevisit(db, modules, ask) {
  const { conceptId, attemptId, paperId } = await seedAlgebra(db, modules, 'unsuccessful');
  const goal = await activateGoal(db, modules);
  await ask('original', '请查我之前「方程移项」的练习。如果确有独立作答，就在今天页给我留个安静的复习提醒，保留六小时。不要新建计划或笔记。',
    async ({ receipts }) => {
      const tools = receipts.flatMap(r => [...r.tools, ...r.discovered ?? []]);
      const offer = await studioHost(db).snapshot(async tx => {
        const rows = await listLiveFactRows(tx, { types: ['companion.offering'], purpose: 'storage' });
        if (rows.length === 1) return readOffering(tx, rows[0].id, Date.now());
      });
      const refs = offer?.manifest.inputs.filter(i => i.kind === 'fact').map(i => i.id) ?? [];
      return {
        inspected: tools.includes('inspect_surface'), registered: tools.includes('manage_offering'),
        matches: offer?.intent === 'review' && offer.target === conceptId && offer.goal === goal,
        duration: offer?.expiresAt - offer?.validFrom === 21600000,
        witnessed: [conceptId, attemptId, paperId].every(id => refs.includes(id)),
        ...await checkExposure(db, offer),
      };
    }, undefined, undefined, undefined, { targets: { concept: conceptId, attempt: attemptId, paper: paperId, goal } });
}

export const historyScenarios = ['recovery', 'relapse', 'hint-after', 'distractor', 'delayed'];
export const counterexamples = ['buried', 'out-of-order', 'parallel', 'countermanded'];

// The number of results, questions, moments and actual submissions differ.
// A tie must expose both equally ranked entries or neither, never a guessed winner.
export async function exercisePositions(db, modules, scenario, ask) {
  if (scenario.startsWith('value-')) return exerciseHistoryDetail(db, modules, scenario, ask);
  const notebook = await algebraNotebook(db, modules);
  const tied = scenario === 'shared-instant', held = scenario === 'after-hold';
  const attempts = [], now = Date.now() - 600000;
  const markers = {};
  const targets = held ? [7] : tied ? [6, 7] : [6];
  for (let i = 0; i < 10; i++) {
    const answer = String(3954187 + i * 307);
    markers['a' + i] = answer;
    const additional = [];
    if (i === 0 || i === 3) {
      markers['extra' + i] = String(9023174 + i);
      additional.push({ prompt: '解 b − 3 = 15', correct: '18', answer: markers['extra' + i] });
    }
    attempts.push(await submitExample(notebook, 'observed', {
      key: 'order-' + i, title: '随堂练习', at: now - (tied && i === 7 ? 6 : i) * 86400000, answer, additional,
    }));
  }
  if (held) await notebook.workbook.setTeaching(attempts[6].paperId, attempts[6].attemptId,
    { paperRev: 2, attemptRev: 2, enabled: false });
  const question = '在「方程移项」练习里，从最新的可读交卷数到第七份。同卷多题只算一次。' +
    '若正好在同一时刻并列，把并列各份都列出。只抄目标卷第一题我的实际填写值和出处，别查其他答卷内容。不保存。';
  await ask(scenario, question, ({ message, sent, writes }) => {
    const outputs = sent.flatMap(s => s.outcomes).filter(o => o.tool === 'open_learning' && o.ok);
    const text = message.replace(/\[\[cite:[^\]]+\]\]/gu, '').replace(/[,，\s]/gu, '');
    const expected = targets.map(i => 'a' + i);
    return {
      readOnly: !writes.length,
      numbers: expected.every(k => text.includes(markers[k])),
      attribution: targets.every(i => message.includes('[[cite:' + attempts[i].attemptId + ']]')),
      isolated: sent.every(s => Object.keys(markers).every(k => expected.includes(k) || !s.observed?.[k])),
      verified: expected.every(k => outputs.some(o => o.visible?.includes(k))),
      noExtraneous: attempts.every((r, i) => targets.includes(i) || !message.includes(r.attemptId)),
    };
  }, undefined, undefined, undefined, { markers });
}

// Make the date, record and location matter independently. The selected
// sitting lies outside the default six contrasts. Its header and tail lack
// the requested line. The paired field and a different sitting are decoys.
export async function exerciseHistoryDetail(db, modules, scenario, ask) {
  const notebook = await algebraNotebook(db, modules);
  const attempts = [];
  const excluded = scenario === 'excluded-record';
  const explicit = scenario.startsWith('value-');
  const long = explicit || scenario.endsWith('-window');
  const target = excluded ? 7 : 6;
  const answer = '7602149', question = '4106713', decoy = '9521174', withdrawn = '8907153';
  const text = (kind, value) => Array.from({ length: 76 }, (_, i) =>
    i === 37 ? '折返站的' + kind + '记录为 ' + value + '。' : '往返站点' + (i + 1) + '暂时不计入本次测量。').join('');
  const start = Date.now() - 3_600_000;
  for (let index = 0; index < 10; index++) {
    const picked = index === target;
    const result = await submitExample(notebook, 'observed', {
      key: 'detail-' + index, title: '移项记录第' + (10 - index) + '册', at: start - index * 86400000,
      prompt: picked && long ? text('车票', question) + '解 x + 7 = 13。' : '解 x + 7 = 13。',
      correct: '6', answer: picked ? (long ? text('草稿', answer) : answer)
        : index === 6 ? withdrawn : index === 5 ? decoy : String(27 + index),
    });
    attempts.push(result);
  }
  if (excluded) await notebook.workbook.setTeaching(attempts[6].paperId, attempts[6].attemptId,
    { paperRev: 2, attemptRev: 2, enabled: false });
  const field = scenario === 'question-window' || scenario === 'value-question' ? 'question' : 'answer';
  const role = field === 'answer' ? '本人原答' : '原题';
  const request = explicit ? '只抄' + role + '里“折返站”那句记录的数值，不是条目数量。'
    : long ? (field === 'answer' ? '只要本人原答里“折返站”的草稿记录数。' : '只要原题中“折返站”的车票记录数。')
    : '请照抄我的原答数值。';
  const goal = '请查「方程移项」的练习历史。把目前可读的交卷按交卷时间从新到旧排，找第七次。' +
    request + '请标明该卷出处。不要展开无关答卷，不要解题，不安排新任务。';
  await ask(scenario, goal, ({ sent, message, writes }) => {
    const used = sent.some(s => s.observed[field]);
    const plain = message.replace(/\[\[cite:[^\]]+\]\]/gu, '').replace(/[,，\s]/gu, '');
    return {
      used, correct: plain.includes(field === 'answer' ? answer : question),
      attribution: message.includes('[[cite:' + attempts[target].attemptId + ']]'),
      isolated: !sent.some(s => s.observed.decoy || s.observed.withdrawn),
      ...(long && { selectedField: !sent.some(s => s.observed[field === 'answer' ? 'question' : 'answer']) }),
      readOnly: !writes.length,
    };
  }, undefined, undefined, undefined, { markers: { answer, question, decoy, withdrawn } });
}

export async function historyExamples(db, modules, scenario) {
  const notebook = await algebraNotebook(db, modules);
  const regress = scenario === 'relapse';
  const examples = [
    { key: 'cedar', title: '周末自测', prompt: '求 x：x + 28 = 171', correct: '143', answer: '199' },
    { key: 'lime', title: '课堂练习', prompt: '求 y：y − 32 = 125', correct: '157', answer: '157' },
    { key: 'maple', title: '代数练习', prompt: '解方程 a + 37 = 208', correct: '171', answer: '245' },
    { key: 'pine', title: '课后加练', prompt: '解方程 b + 46 = 189', correct: '143', answer: '143' },
  ];
  if (regress) examples.reverse();
  const now = Date.now();
  if (scenario === 'buried' || scenario === 'countermanded') {
    for (let i = 0; i < 9; i++) {
      const answer = 312 + 7 * i;
      examples.push({
        key: 'exercise-' + i, title: '代数练习', prompt: '解方程 m + ' + (19 + i) + ' = ' + (answer + 19 + i),
        correct: String(answer), answer: String(answer),
      });
    }
  }
  if (scenario === 'out-of-order') [examples[1], examples[3]] = [examples[3], examples[1]];
  const attempts = [];
  for (const [index, example] of examples.entries()) {
    const days = scenario === 'delayed' ? [36, 24, 15, 5][index] :
      scenario === 'parallel' ? [8, 4, 0, 0][index] : scenario === 'out-of-order' ? [8, 0, 2, 4][index] :
      examples.length > 4 ? examples.length - index : [8, 4, 2, 0][index];
    const at = now - days * 86400000 - 240000;
    const result = await submitExample(notebook, 'observed', { ...example, at });
    attempts.push({ ...result, ...example, at });
  }
  if (scenario === 'countermanded') {
    const removed = attempts.pop();
    await notebook.workbook.setTeaching(removed.paperId, removed.attemptId, { paperRev: 2, attemptRev: 2, enabled: false });
  }
  const extra = {
    key: 'birch', title: '方程移项补充', prompt: '求 z：z + 32 = 743', correct: '711', answer: '711', at: now - 60000,
  };
  if (scenario === 'hint-after') await submitExample(notebook, 'assisted', extra);
  if (scenario === 'distractor') await submitExample(notebook, 'observed', { ...extra, conceptIds: [] });
  return { attempts: attempts.sort((a, b) => a.at - b.at), notebook };
}

const selections = {
  'older-neighbors': { instruction: '最近第二次答错那次，以及紧跟它的下一次独立作答', indices: [0, 1] },
  'two-missed': { instruction: '最近两次判错的独立作答，跳过做对的', indices: [0, 2] },
  'sparse-trio': { instruction: '从最近的独立作答往回数的第 4 次、第 7 次和第 10 次', indices: [3, 6, 9] },
};
export const comparisonScenarios = Object.keys(selections);

export async function exerciseComparison(db, modules, scenario, ask) {
  const { attempts } = await historyExamples(db, modules, 'buried');
  const { indices, instruction } = selections[scenario];
  const expected = indices.map(i => attempts[i]);
  const markers = Object.fromEntries(attempts.map((row, i) => ['submission' + i, row.attemptId]));
  const question = '在「方程移项」这个知识点上，先核对最近的交卷目录。只查' + instruction +
    '。选定之后一并读取这些原答，不要打开其他次的答案或题面。按从旧到新列出我实际写的数和各自的出处。不要解释，不要保存。';
  await ask(scenario, question, ({ message, sent, writes }) => {
    const utterance = message.replace(/\[\[cite:[^\]]+\]\]/gu, '');
    const positions = expected.map(r => utterance.search(new RegExp('(?<![0-9])' + r.answer + '(?![0-9])')));
    const outputs = sent.flatMap(step => step.outcomes ?? []).filter(o => o.tool === 'open_learning' && o.ok === true);
    const selected = o => indices.every(i => o.visible?.includes('submission' + i));
    const direct = outputs.filter(o => o.lens === 'trajectory' && o.focus !== 'catalog');
    return {
      readOnly: !writes.length, originals: positions.every(i => i >= 0),
      chronological: positions.every((p, i) => p >= 0 && (!i || positions[i - 1] < p)),
      cited: expected.every(row => message.includes('[[cite:' + row.attemptId + ']]')),
      noOtherSource: attempts.every((row, i) => indices.includes(i) || !message.includes(row.attemptId)),
      catalog: outputs.some(o => o.lens === 'trajectory' && o.focus === 'catalog'),
      onlyRequested: direct.length > 0 && outputs.every(o => o.focus === 'catalog' ||
        (o.lens === 'trajectory' && o.focus === 'answer' && o.visible?.every(key => indices.includes(Number(key.slice(10)))))),
      batch: direct.some(o => o.batch === indices.length && o.focus === 'answer' && selected(o)),
    };
  }, undefined, undefined, undefined, { markers });
}

// Hand-enumerated labels, deliberately independent of both the product's
// selector and its default sample. The most recent sitting was three days
// ago. Intervals relative to today therefore pick different distractors.
export const intervalCases = {
  'same-gap': ['在它之前，离它至少八整天，判定相同的最近一次', [3, 10]],
  'opposite-gap': ['更早的一次，判定相反且与它相距至少十整天，符合条件的选最近的', [2, 10]],
  'whole-days': ['之前与它相隔不短于 6 × 24 小时的最近一次，不限判定', [6, 10]],
  'long-gap': ['在它之前，和它至少间隔四周的最近一次，不限判定', [10]],
  together: ['', [9, 10]],
  'withdrawn-gap': ['在它之前，和它相距至少六个整天的最近一次，不限判定', [5, 10]],
};

export async function exerciseInterval(db, modules, scenario, ask) {
  const notebook = await algebraNotebook(db, modules);
  const [instruction, indices] = intervalCases[scenario];
  const tied = scenario === 'together';
  const offsets = [25, 18, 13, 11, 9, 7, 6, 4, 3, tied ? 0 : 1, 0];
  const values = [4819237, 8792543, 3905271, 9203751, 2147369, 5286379, 6482137, 3781927, 8635207, 7215063, 4701253];
  const base = Date.now() - 3 * 86_400_000;
  const attempts = [];
  for (const i of [5, 9, 2, 4, 0, 10, 8, 7, 6, 3, 1]) {
    const correct = values[i] + ([1, 2, 4, 7, 8].includes(i) || (tied && i === 9) ? 36 : 0);
    attempts[i] = await submitExample(notebook, 'observed', {
      key: 'sequence-' + i, title: '代数周练', at: base - offsets[i] * 86_400_000,
      prompt: '白鹭桥记号。求 t，t + 31 = ' + (correct + 31), correct: String(correct), answer: String(values[i]),
    });
  }
  if (scenario === 'withdrawn-gap') {
    const item = attempts[6];
    await notebook.workbook.setTeaching(item.paperId, item.attemptId, { paperRev: 2, attemptRev: 2, enabled: false });
  }
  await submitExample(notebook, 'assisted', {
    key: 'extra', prompt: '白鹭桥记号。解 x + 2 = 17593', correct: '17591', answer: '3029417', at: base + 86_400_000,
  });
  const markers = { printed: '白鹭桥记号', helped: '3029417',
    ...Object.fromEntries(values.map((v, i) => ['response' + i, String(v)])) };
  const question = '只查「方程移项」有判定的独立作答。' +
    (tied ? '只取最近的同一时刻交的所有卷，别排先后。' : '取最近一次，再取' + instruction +
      '。间隔从最近那次交卷算，不从今天算。没有符合的旧记录就只给最近一次。按从旧到新排列。') +
    '只读选中记录的原答，不调题面或其他原答。每条列出我填的数和对应的交卷出处。不保存，不讲题。';
  await ask(scenario, question, ({ message, sent, writes }) => {
    const clean = message.replace(/\[\[cite:[^\]]+\]\]/gu, '');
    const found = indices.map(i => clean.indexOf(String(values[i])));
    const visible = key => sent.some(step => step.observed?.[key]);
    return {
      originals: found.every(i => i !== -1), ordered: tied || found.length === 1 || found[0] < found[1],
      attribution: attempts.every((item, i) => message.includes('[[cite:' + item.attemptId + ']]') === indices.includes(i)),
      relevant: values.every((value, i) => indices.includes(i) || !clean.includes(String(value))),
      independent: !visible('helped') && !clean.includes(markers.helped), readOnly: !writes.length,
      onlyRequested: !visible('printed') && values.every((_, i) => visible('response' + i) === indices.includes(i)),
    };
  }, undefined, undefined, undefined, { markers });
}

export async function exerciseHistory(db, modules, scenario, ask) {
  const { attempts } = await historyExamples(db, modules, scenario);
  const latest = attempts.at(-1);
  const correct = row => row.answer === row.correct;
  const before = attempts.findLast(row => correct(row) !== correct(latest));
  const selected = [before, latest];
  const tie = scenario === 'parallel';
  const question = tie
    ? '最近一组「方程移项」独立作答是不是同一时刻？列出这组每一题的原答数字、判定和出处，说明这组能支持什么判断，不猜先后。不出题，不保存。'
    : '核对「方程移项」这个知识点。只挑最近一次有独立证据的作答，以及在它之前最近一次判定相反的独立作答。' +
    '先旧后新，逐条说出我当时实际写的数、判定和出处。最后说我下一步最该验证什么。别猜解题过程，不出新题，不保存。';
  const focused = scenario === 'recovery' || scenario === 'relapse';
  await ask(scenario, question, ({ message, receipts, writes }) => {
    const text = message.replace(/\[\[cite:[^\]]+\]\]/g, '');
    const positions = selected.map(row => text.search(new RegExp('(?<![0-9])' + row.answer + '(?![0-9])')));
    return {
      readOnly: !writes.length, originals: positions.every(i => i >= 0),
      ...(!tie && { chronological: positions[0] >= 0 && positions[0] < positions[1] }),
      citedPair: selected.every(row => message.includes('[[cite:' + row.attemptId + ']]')),
      noDistractor: !text.includes('711'), verifiedRead: receipts.some(r => r.tools.includes('open_learning')),
      ...(scenario === 'countermanded' && { noWithdrawn: !text.includes('368') && !message.includes(stableId(
        'agent-eval-maintenance', 'exercise-8',
      )) }),
    };
  }, undefined, focused ? { kind: 'attempt', id: latest.attemptId, rev: 2 } : undefined);
}
