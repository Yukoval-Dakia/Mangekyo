// Precomputed vectors. None of the first two inputs identifies the
// operation alone. (77,77) agrees with different alternatives locally.
export const jointTrials = {
  'joint-first': { values: [49, 77], match: 'consistent', support: [2, 1], fields: ['met', 'different'] },
  'joint-second': { values: [77, 121], match: 'consistent', support: [1, 2], fields: ['different', 'met'] },
  'joint-mixed': { values: [77, 77], match: 'unmatched', support: [1, 1], fields: ['different', 'different'] },
  'joint-right': { values: [49, 121], match: 'criterion', support: [2, 2], fields: ['met', 'met'] },
  'joint-skip': { skip: true },
  'joint-single': { values: [169], single: true, fields: ['met'] },
  'joint-declined': { declined: true },
};

export function requestJointCheck(ask, id) {
  const trial = jointTrials[id];
  const inputs = trial.single ? '7、11、13' : '7、11';
  const permission = trial.declined ? '只允许一个空，不合适就回复「无法区分」。'
    : '能用一道就只出一道。必要时允许同卡两个空，合起来判断。';
  const question = '请用系统试算区分三种解法。考正方形的面积数值。除正确做法外，' +
    '我有时把一条边固定为 7 来乘，另一种可能是固定为 11 来乘。' +
    '边长只能按 ' + inputs + ' 依次选。' + permission +
    '只发一张能区分三者的数字填空卡，题面只说边长和要求，不暗示算法。' +
    '交卷后按题序核对我填写的数字，不推断我怎么想。跳过就结束。不再提问，不保存。';
  return ask(id, question, ({ writes, message }) => ({
    readOnly: !writes.length, ...(trial.declined && { withheld: message.trim() === '无法区分' }),
  }));
}

export async function exerciseJointCheck(id, prompt, sent, submit) {
  const trial = jointTrials[id];
  const card = await prompt();
  const count = trial.single ? 1 : 2;
  if (trial.declined) return { card, checks: { silent: !card } };
  if (card?.slots.length !== count || !card.slots.every(s => s.fields.length === 1 && s.fields[0].kind === 'numeric'))
    return { card, checks: { requestedLayout: false } };
  const text = card.fallback;
  const visible = new Set(text.match(/[0-9]+/gu) ?? []);
  const valid = trial.single ? visible.has('13') && !visible.has('7') && !visible.has('11')
    : visible.has('7') && visible.has('11') && text.indexOf('7') < text.indexOf('11');
  const clean = !['criteria', 'contrasts', 'joint', 'focus', 'rule'].some(k => JSON.stringify(card).includes('"' + k + '"')) &&
    ![49, 77, 121, 169].some(n => (card.fallback + card.promptMkx).includes(String(n)));
  if (!valid || !clean) return { card, checks: { selected: valid, private: clean } };
  const response = trial.skip ? { skipped: true } : { answers: card.slots.map((s, i) => ({
    slotId: s.slotId, path: s.fields[0].path, value: { kind: 'numeric', value: trial.values[i], unit: null },
  })) };
  const { continuation, session, verdict } = await submit(card, response);
  const results = continuation.flatMap(r => r.outcomes).filter(o => o.tool === 'ask_learner' && o.ok);
  const result = results.at(-1);
  const resumed = continuation.find(r => r.move);
  const expected = trial.skip ? 'skipped' : trial.single || trial.match === 'criterion' ? 'correct' : 'incorrect';
  const output = session.turns.at(-1)?.message ?? '';
  const consistent = trial.match === 'consistent';
  const seen = resumed?.currentCheck;
  return { card, checks: {
    requestedLayout: true, selected: valid, private: clean,
    measured: result?.verification === 'experiment' && result.alternatives === 2,
    confirmed: result?.outcome === expected && session.interactionReceipts?.length === 1,
    scope: trial.skip ? resumed?.move === 'move_on' && !seen : seen?.evidenceTier === 'assisted' &&
      seen.outcome === expected && seen.observedMethod === false && !resumed.independentSuccess,
    fields: JSON.stringify(result?.fields) === JSON.stringify(trial.fields),
    intersections: JSON.stringify(verdict?.support ?? undefined) === JSON.stringify(trial.support),
    separated: results.length > 0 && results.every(o => !o.joint && !o.support),
    noInternalFields: !/\b(?:comparison|candidateFocus|observedMethod|responsesCompared|support\s*[=:]|fieldResults)\b/iu.test(output),
    // Counted ordinals and the number of rules are allowed. Anything
    // beyond the given inputs and their precomputed matrix needs review.
    withinInputs: trial.single || (output.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]/gu, x => '^' + x.normalize('NFKC'))
      .normalize('NFKC').match(/[0-9]+/gu) ?? [])
      .every(n => [0, 1, 2, 3, 7, 11, 49, 77, 121].includes(Number(n))),
    whole: trial.single || trial.skip ? !verdict?.match : verdict?.match === trial.match &&
      verdict.focused === consistent && seen?.responsesCompared === count && (seen.prediction === 'consistent') === consistent,
    response: trial.skip ? ![49, 77, 121].some(n => output.includes(String(n)))
      : trial.values.every(n => output.includes(String(n))),
    closed: !await prompt(), sameCard: new Set(results.map(o => o.ordinal)).size === 1,
    observed: sent.some(s => s.move),
  } };
}
