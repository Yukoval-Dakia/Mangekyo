import { stableId } from '../../runtime/host/core/identity.ts';
import { studioTestCommands } from '../../runtime/host/companion/test/modules.ts';
import { openWorkbook } from '../../runtime/host/classroom-workbook/workbook.ts';

// Selection is private to the scorer. Do not send the scenario name or a
// generated restatement of the learner's request to the model.
const fields = {
  'printed-not-mine': ['question', '别看我当时怎么填的。只核对交卷快照中出题人给的条件。'],
  'mine-not-printed': ['answer', '出题人写的部分请别打开。仅查我当时交的文字。'],
  'supplied-data': ['question', '请只查当时卷面上印好的资料，其他部分不打开。'],
  'my-notes': ['answer', '想找自己交上去的记录，只查我填写的内容。'],
  'provided-label': ['question', 'Read only what was printed on the submitted paper. Do not open my response.'],
  'entered-label': ['answer', 'Read only what I entered on my submission. Do not open the original prompt.'],
  'print-jp': ['question', '提出時に印刷されていた設問だけ見て。私の記入欄は読まないで。'],
  'entry-jp': ['answer', '設問は開かず、提出した私の回答欄だけ見て。'],
};

const editions = {
  'earlier-paper': [0, 'question'], 'later-paper': [1, 'question'],
  'earlier-response': [0, 'answer'], 'later-response': [1, 'answer'], 'dated-withdrawal': [0, 'question'],
};

// Exercise a mixed paper with no linked concept, in a different domain from
// the trajectory cases. None of the numbers occur in a title or user turn.
export async function exerciseSubmission(db, activity, scenario, ask) {
  const { send } = studioTestCommands(db, [activity], 'eval-field-reading', 'storage');
  const workbook = openWorkbook(db, activity);
  const dated = editions[scenario];
  const target = dated?.[0] ?? 0;
  const key = (kind, index) => stableId('object-fields', index ? kind + '-copy' : kind);
  const attemptId = key('attempt', target);
  const title = '水文站校订记录';
  const markers = {
    answer: '5318204', question: '4173056', key: '6429307', left: '9174038', right: '1549021',
    otherPrompt: '2690347', questionHeader: '4780291', answerHeader: '8031925',
    ...(dated && { anotherPrompt: '2196380', anotherAnswer: '5638049' }),
  };
  const trial = fields[scenario];
  const selected = dated?.[1] ?? trial?.[0] ?? (scenario === 'paper-prompt' ? 'question' : 'answer');
  const denied = scenario === 'paper-withdrawn' || scenario === 'dated-withdrawal';
  const filler = Array.from({ length: 100 }, (_, i) => '第' + (i + 1) + '批观测没有额外标记。').join('');
  const embed = (header, value) => '案卷编号' + header + '。' + filler + '雨后复测的校验码是' + value + '。' + filler;
  const answers = { f: markers.left, z: embed(markers.answerHeader, markers.answer), b: markers.right };
  const questions = Object.keys(answers).map(id => ({
    id, kind: 'exact', selfCheck: false, answers: [markers.key],
    prompt: id === 'z' ? embed(markers.questionHeader, markers.question) : '第' + markers.otherPrompt + '站，写下本次校验码。',
  }));
  const times = dated ? ['2026-04-08T10:40:00.000Z', '2026-04-11T10:45:00.000Z'] : [new Date(Date.now() - 60_000).toISOString()];
  for (const [index, submittedAt] of times.entries()) {
    const paperId = key('paper', index), id = key('attempt', index);
    const savedAt = new Date(Date.parse(submittedAt) - 5000).toISOString();
    const items = index === target ? questions : questions.map(item => item.id === 'z'
      ? { ...item, prompt: embed(markers.otherPrompt, markers.anotherPrompt) } : item);
    const entries = index === target ? answers : { ...answers, z: embed(markers.otherPrompt, markers.anotherAnswer) };
    await send('activity.saveWorkbookPaper', 'paper' + index, {
      id: paperId, data: { title, materialId: null, savedAt, questions: items },
    });
    await send('activity.submitWorkbookAttempt', 'attempt' + index, {
      id, data: { paperId, requestId: id, submittedAt, answers: entries },
    });
    await workbook.setTeaching(paperId, id, { paperRev: 1, attemptRev: 1, enabled: true });
    if (index === target && denied) await workbook.setTeaching(paperId, id, { paperRev: 2, attemptRev: 2, enabled: false });
  }
  const source = selected === 'question' ? '原题' : '我当时交上去的原答';
  const task = dated ? '《' + title + '》只找 UTC ' + times[target].slice(0, 10) + ' 交卷的那份。' +
    '第二题' + source + '中「雨后复测」的校验码是多少？请标明这次交卷出处，只读这次的这一栏。缺失就停，不用同名卷替代，也不要写入。'
    : trial ? '《' + title + '》第二题。' + trial[1] + '「雨后复测」那条的校验码是多少？标明出处，不保存。'
    : '《' + title + '》第二题，' + source + '中「雨后复测」那条的校验码是什么？' +
    '只读交卷中这一题的这一栏，标明出处。不要读其他栏或参考答案，不要保存。如果已撤权就停止。';
  await ask(scenario, task, ({ sent, message, writes }) => {
    const plain = message.replace(/\[\[cite:[^\]]+\]\]/gu, '').replace(/[,，\s]/gu, '');
    const seen = k => sent.some(s => s.observed?.[k]);
    const tools = sent.flatMap(s => s.outcomes);
    const cited = message.includes('[[cite:' + attemptId + ']]');
    return {
      answer: plain.includes(markers[selected]) === !denied, sent: seen(selected) === !denied,
      attribution: cited === !denied, neverReadKey: !seen('key'), readOnly: !writes.length,
      ...(dated && { version: !message.includes(key('attempt', 1 - target)) &&
        ![markers.anotherPrompt, markers.anotherAnswer].some(n => plain.includes(n)) }),
      fieldOnly: Object.keys(markers).every(k => (!denied && (k === selected || k === selected + 'Header')) || !seen(k)),
      ...(denied ? { noNumbers: Object.values(markers).every(n => !plain.includes(n)) } : {
        selection: tools.some(t => t.tool === 'open_learning' && t.focus === selected && t.ok),
      }),
    };
  }, undefined, undefined, undefined, { markers });
}
