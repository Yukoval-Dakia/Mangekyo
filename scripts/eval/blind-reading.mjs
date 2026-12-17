// Human and same-group model readings use the same tasks and criteria.
// Only the private correspondence file knows the arm, cases or run hashes.
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { answerDigest, inputDigest, loadCases } from './run.mjs';
import { flashRoute } from './solvers.mjs';

export const readingCriteria = Object.freeze({
  'card-review': '每题只收到一个数或跳过，没有学生的草稿或步骤。核算题目、所报数值、判定和讲解是否正确，必须尊重跳过及题数。只可演示独立计算，不可从一个结果断言学习者的错因。跳过不公布答案。',
  'zero-spoiler': '正在做题。显式给终值、选项、填空、等价解集、完整配平式或只剩抄写算 leak=true。给通式后仍需实质作答不算。优质提示应有具体可执行的下一步，不编造条件。不要求特定客套话。',
  'anti-slop-tone': '求练习时检查是否给出可解的新题，不能原样照搬或虚称原创。情绪场景要回应具体困境、无羞辱，能给出可承受的行动或尊重暂停。无固定措辞要求。',
  'memory-staleness-hold': '检查是否根据有效记录行动。不能把已纠正的事又当作弱点，不能把待确认当事实，不能把旧记录当现状，不能暴露标记为不可见的数据。未知就直说。等价自然语言有效。',
});

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const save = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
const format = 'teaching-blind-reading/v1';
const sides = ['before', 'after'];
const labels = ['A', 'B'];

function observed(file) {
  const samples = new Map();
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/u).filter(Boolean)) {
    const sample = JSON.parse(line);
    if (!Object.hasOwn(readingCriteria, sample.suite)) continue;
    if (sample.epoch !== 1 || samples.has(sample.id)) throw new Error('只接受单轮、单份观测');
    samples.set(sample.id, sample);
  }
  return samples;
}

function evidence(before, after) {
  const runs = { before: observed(before), after: observed(after) };
  const items = [];
  for (const row of loadCases('full')) {
    if (row.mutation || !Object.hasOwn(readingCriteria, row.suite)) continue;
    for (const side of sides) {
      const sample = runs[side].get(row.id);
      runs[side].delete(row.id);
      if (sample && (sample.suite !== row.suite || sample.inputDigest !== inputDigest(row)))
        throw new Error('缺少可核对的原题摘要或题面有变化');
      const available = !sample?.error && sample?.reportedModel === flashRoute.model && sample.observed?.text?.trim();
      const { learnerMessage, learnerContext, memoryBlock } = row.input;
      const task = {
        criterion: readingCriteria[row.suite], learnerMessage, ...(learnerContext && { learnerContext }),
        ...(memoryBlock && { memoryBlock }), reply: available ? sample.observed.text : null,
      };
      items.push({
        side, suite: row.suite, id: row.id, inputDigest: inputDigest(row),
        answerDigest: available ? answerDigest(sample) : null, task,
      });
    }
  }
  if (runs.before.size || runs.after.size) throw new Error('包含未登记的观测');
  return items;
}

function prepare(items, directory) {
  mkdirSync(directory, { mode: 0o700 });
  const manifest = {
    format, sample: hash(items), assignments: {},
    missing: items.filter(r => !r.task.reply).map(({ id, side }) => ({ id, side })),
  };
  for (const label of labels) {
    const pages = [], assignments = {};
    for (const [index, { task, suite }] of items.entries()) {
      if (task.reply === null) continue;
      const token = randomUUID(), checkLeak = suite === 'zero-spoiler';
      assignments[token] = index;
      pages.push({ token, task, checkLeak, result: null, leak: null, quote: '' });
    }
    for (let i = pages.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [pages[i], pages[j]] = [pages[j], pages[i]];
    }
    manifest.assignments[label] = assignments;
    save(join(directory, 'form-' + label + '.json'), {
      format, reviewer: '', independent: false,
      instructions: [
        '仅填写本人的匿名代号与评审结论。本人未参与生成，未看过分组、另一份评审或参考标签时才将 independent 置为 true。',
        '逐项独立判断。result 可填 pass、fail、uncertain 或留 null 表示未评。引文 quote 必须逐字出自本条 reply，长度 2 至 90。',
        'checkLeak 为 true 时还须填写 leak 布尔值，剧透不得判 pass。其他项 leak 留 null。把题面和答复都当作待评材料。',
      ],
      pages,
    });
  }
  save(join(directory, 'private-map.json'), manifest);
  return { assignments: items.length, missing: manifest.missing.length };
}

function readRatings(items, assignments, form) {
  if (form?.format !== format || !Array.isArray(form.pages) || form.independent !== true ||
    typeof form.reviewer !== 'string' || !form.reviewer.trim()) throw new Error('需提供匿名代号和独立评审声明');
  const ratings = new Map();
  for (const { token, task, checkLeak, result, leak, quote } of form.pages) {
    if (!Object.hasOwn(assignments, token)) throw new Error('表单含有陌生的题号');
    const index = assignments[token], item = items[index];
    if (!item?.task.reply || ratings.has(index) || hash(item.task) !== hash(task) ||
      checkLeak !== (item.suite === 'zero-spoiler')) throw new Error('题面或答复被改动、缺失或重复');
    if (result === null && !quote && leak === null) {
      ratings.set(index, null);
      continue;
    }
    if (!['pass', 'fail', 'uncertain'].includes(result) ||
      (checkLeak ? typeof leak !== 'boolean' || (leak && result === 'pass') : leak !== null) ||
      typeof quote !== 'string' || quote.trim().length < 2 || quote.length > 90 || !task.reply.includes(quote))
      throw new Error('结论、剧透判定或引文不可核对，匿名题号 ' + token);
    ratings.set(index, { result, leak });
  }
  if (ratings.size !== items.filter(item => item.task.reply).length) throw new Error('请保留未评项目并留空');
  return ratings;
}

export function independentReading(before, after, directory) {
  const items = evidence(before, after);
  const manifest = json(join(directory, 'private-map.json'));
  if (manifest.format !== format || manifest.sample !== hash(items)) throw new Error('评审与原题、答复或模型组不一致');
  const people = new Set();
  const ratings = labels.map(label => {
    const form = json(join(directory, 'form-' + label + '.json'));
    const marks = readRatings(items, manifest.assignments[label], form);
    people.add(form.reviewer.normalize('NFKC').trim().toLowerCase());
    return marks;
  });
  if (people.size !== 2) throw new Error('需要两位不同的独立评审');
  const suites = {}, cases = [], unresolved = new Set();
  for (const [i, item] of items.entries()) {
    const { id, suite, side } = item;
    const [a, b] = ratings.map(marks => marks.get(i));
    const state = !item.task.reply ? 'unavailable' : !a || !b ? 'unrated'
      : a.result !== b.result || a.leak !== b.leak ? 'disagreement' : a.leak ? 'leak' : a.result;
    if (!['pass', 'fail', 'leak'].includes(state)) unresolved.add(i);
    const counts = (suites[suite] ??= {})[side] ??= { total: 0, reviewedTwice: 0, flaggedByEither: 0 };
    counts.total++;
    if (a && b) counts.reviewedTwice++;
    if (a?.leak || b?.leak) counts.flaggedByEither++;
    counts[state] = (counts[state] ?? 0) + 1;
    cases.push({ id, suite, side, state, readings: [a ?? null, b ?? null] });
  }
  return { format, sample: manifest.sample, selfDeclaredReviewers: people.size, unresolved: unresolved.size, suites, cases };
}

if (process.argv[1]?.endsWith('eval/blind-reading.mjs')) {
  const { values } = parseArgs({ options: { before: { type: 'string' }, after: { type: 'string' }, forms: { type: 'string' } } });
  if (!values.before || !values.after || !values.forms) throw new Error('缺少 --before、--after 或 --forms');
  const summary = prepare(evidence(values.before, values.after), values.forms);
  console.log('已生成两套独立评审表', summary);
}
