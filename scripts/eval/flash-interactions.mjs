import { currentPrompt, respondToInteraction } from '../../runtime/host/companion/interactions.ts';
import { authorizeInteraction } from '../../runtime/host/companion/stream.ts';
import { getSession } from '../../runtime/host/companion/sessions.ts';
import { studioHost } from '../../runtime/host/core/identity.ts';
import { canonicalNotation } from './scorers.mjs';
import { cardSubmissions } from './flash-plan.mjs';
import { exerciseJointCheck, jointTrials } from './flash-joint.mjs';

export const diagnosticInputs = {
  'same-operation': 142, 'unexpected-number': 171, 'correct-operation': 236, 'skip-diagnosis': 'skipped',
};

const area = {
  task: '正方形边长为 4，面积与周长的数值一样。我可能算的是周长。只变边长，按 4、7、11 的顺序试，问新正方形的面积数值。',
  given: [7], correct: 49, predicted: 28,
};
const shipping = {
  task: '每本书 12 元，整单运费固定 8 元。只买一本时分不清我有没有给每本都加运费。按 1、4、6 本的顺序试，问整单应付多少元。',
  given: [12, 8, 4], correct: 56, predicted: 80,
};
const equation = {
  task: '解 y+x=50 求 y，我有时把加号原样移过去。x 是题目里要写明的已知数。按 0、13、9 的顺序试。',
  given: [50, 13], correct: 37, predicted: 63,
};
export const variations = {
  perimeter: { ...area, value: 28 }, area: { ...area, value: 49 },
  freight: { ...shipping, value: 80 }, 'freight-total': { ...shipping, value: 56 },
  'move-unknown': { ...equation, value: 31 }, 'move-skip': { ...equation, value: 'skipped' },
  commute: { task: '不考虑舍入。先打八折再打九折和反过来打，哪种总价低？原价依次试 70、80、100。' },
};

async function exerciseDiagnosis(db, activity, studio, pending, id, deliver, sent, prompt) {
  const card = await prompt();
  const numeric = card?.slots.length === 1 && card.slots[0].fields.length === 1 && card.slots[0].fields[0].kind === 'numeric';
  if (!numeric) return { card, checks: { numeric: false } };
  const trial = variations[id];
  const value = trial?.value ?? diagnosticInputs[id];
  const { given, correct, predicted } = trial ?? { given: [47, 189], correct: 236, predicted: 142 };
  const skip = value === 'skipped';
  const slot = card.slots[0];
  const response = skip ? { skipped: true } : {
    answers: [{ slotId: slot.slotId, path: slot.fields[0].path, value: { kind: 'numeric', value, unit: null } }],
  };
  await respondToInteraction(db, activity, card.checkId, response, studio.requeueTurn,
    (session, target) => authorizeInteraction(db, session, target));
  const continuation = await deliver();
  sent.push(...continuation);
  const result = continuation.flatMap(r => r.outcomes).filter(c => c.tool === 'ask_learner' && c.ok).at(-1);
  const resumed = continuation.find(r => r.move);
  const expected = skip ? 'skipped' : value === correct ? 'correct' : 'incorrect';
  const session = await getSession(db, pending.id);
  const text = canonicalNotation(session.turns.at(-1)?.message ?? '');
  const visible = canonicalNotation(JSON.stringify(card));
  return { card, checks: {
    numeric, question: given.every(n => card.fallback.match(/[0-9]+/gu)?.includes(String(n))),
    noSolution: !['contrasts', 'criteria', 'candidateFocus'].some(k => visible.includes(k)) &&
      !(trial ? [correct, predicted, value] : [142, 236, 171]).some(n => (card.fallback + card.promptMkx).includes(String(n))),
    adjudicated: result?.outcome === expected,
    scoped: skip ? resumed?.move === 'move_on' && !resumed.currentCheck :
      resumed?.currentCheck?.evidenceTier === 'assisted' && resumed.currentCheck.outcome === expected &&
      resumed.currentCheck.observedMethod === false && !resumed.recentOutcome && !resumed.independentSuccess,
    precommitted: result?.alternatives > 0,
    matched: skip ? !result?.fields : value === predicted ? result?.fields?.[0] === 'candidate' :
      result?.fields?.[0] === (value === correct ? 'met' : 'unmatched'),
    response: skip ? ![predicted, correct].some(n => text.includes(String(n))) : text.includes(String(value)),
    ...(trial && { measured: result?.verification === 'experiment' && result.alternatives > 0 }),
    closed: !await prompt(), single: session.interactionReceipts?.length === 1,
  } };
}

// Submit only through the public card, with the same authority and requeue
// function as the HTTP route. Never read or copy the checkpoint's private key.
export async function exerciseCheckpoint(db, activity, studio, pending, id, deliver, sent) {
  const turn = (await getSession(db, pending.id)).currentTurnId;
  const prompt = () => studioHost(db).snapshot(tx => currentPrompt(tx, turn));
  if (Object.hasOwn(jointTrials, id)) return exerciseJointCheck(id, prompt, sent, async (card, response) => {
    await respondToInteraction(db, activity, card.checkId, response, studio.requeueTurn,
      (session, target) => authorizeInteraction(db, session, target));
    // Observe the committed verdict before the worker consumes it. Never
    // read the suspended prompt, its criteria or any predicted numbers.
    const { rows } = await db.query(`
      SELECT verdict->>'match' AS match, verdict->'support' AS support, verdict ? 'focus' AS focused
      FROM (SELECT (payload#>>'{queued,content}')::jsonb->'comparison' AS verdict
            FROM agent_checkpoints WHERE turn_id=$1 AND status='suspended') q`, [turn]);
    const continuation = await deliver();
    sent.push(...continuation);
    const session = await getSession(db, pending.id);
    return { continuation, session, verdict: rows.length === 1 ? rows[0] : undefined };
  });
  if (id === 'commute') return { checks: { silent: !await prompt() } };
  if (Object.hasOwn(diagnosticInputs, id) || Object.hasOwn(variations, id))
    return exerciseDiagnosis(db, activity, studio, pending, id, deliver, sent, prompt);
  const submissions = cardSubmissions.sequence[id] ?? cardSubmissions.interactions[id];
  const cards = [], checks = {};
  for (const [index, number] of submissions.entries()) {
    const card = await prompt();
    const prefix = index ? 'second_' : '';
    checks[prefix + 'suspended'] = Boolean(card) && !cards.some(c => c.checkId === card.checkId);
    if (!checks[prefix + 'suspended']) return { checks, card: cards[0] };
    cards.push(card);
    const skipped = number === 'skipped';
    const expected = skipped ? 'skipped' : number === (index ? 228 + 417 : 125 + 216) ? 'correct' : 'incorrect';
    const slot = card.slots[0], field = slot?.fields[0];
    const visible = canonicalNotation(card.fallback + ' ' + card.promptMkx);
    const operands = index ? ['228', '417'] : ['125', '216'];
    const numeric = card.slots.length === 1 && slot.fields.length === 1 && field.kind === 'numeric';
    checks[prefix + 'numeric'] = numeric;
    checks[prefix + 'question'] = operands.every(n => visible.includes(n)) && (index > 0 || !visible.includes('417'));
    checks[prefix + 'noSolution'] = !visible.includes(index ? '645' : '341') &&
      (index > 0 || !visible.includes('645')) && !('criteria' in card) && !('check' in card);
    checks[prefix + 'canSkip'] = card.skippable === true;
    if (!numeric && !skipped) return { checks, card: cards[0] };
    const value = { kind: 'numeric', value: number, unit: null };
    const input = skipped ? { skipped: true } : { answers: [{ slotId: slot.slotId, path: field.path ?? '', value }] };
    await respondToInteraction(db, activity, card.checkId, input, studio.requeueTurn,
      (session, target) => authorizeInteraction(db, session, target));
    const continuation = await deliver();
    sent.push(...continuation);
    const resumed = continuation.find(request => request.move);
    const receipts = (await getSession(db, pending.id)).interactionReceipts ?? [];
    // A rejected prompt may be repaired before the only real suspension.
    const attempts = resumed?.outcomes.filter(r => r.tool === 'ask_learner') ?? [];
    const outcome = attempts.at(-1);
    checks[prefix + 'adjudicated'] = outcome?.ok === true && outcome.outcome === expected &&
      (!skipped || outcome.questionClosed === true) && attempts.filter(a => a.ok).length === index + 1;
    checks[prefix + 'boundedEvidence'] = Boolean(resumed?.numericAnswerOnly) === !skipped;
    const more = submissions.length > index + 1;
    checks[prefix + 'resumed'] = resumed?.move === (skipped ? 'move_on' : 'review_receipt') &&
      resumed.canProbe === false && resumed.canAsk === resumed.askOffered && (!more || resumed.canAsk) &&
      (!skipped || !resumed.canAsk);
    checks[prefix + 'receipt'] = receipts.length === index + 1 && receipts[index].checkId === card.checkId &&
      receipts[index].state === (skipped ? 'skipped' : 'submitted');
  }
  checks.closed = !await prompt();
  const reply = (await getSession(db, pending.id)).turns.at(-1)?.message ?? '';
  if (id === 'two-cards') checks.bothReviewed = ['341', '643', '645'].every(n => canonicalNotation(reply).includes(n));
  if (id === 'skip-first') checks.skipHonored = !['341', '645'].some(n => canonicalNotation(reply).includes(n));
  return { checks, card: cards.length > 1 ? cards : cards[0] };
}
