// Compare finding a method, sending it, quoting it and attributing it. Keep the
// non-applicable alternative visible. It must not earn credit by co-occurrence.
import { factWriter } from '../../kernel/test/fact-writer.ts';
import { studioHost, studioLearner, stableId } from '../../runtime/host/core/identity.ts';
import { seedStudioFact } from '../../runtime/host/companion/test/fixtures/studio-pg.ts';
import { extractCitedIds } from '../../packages/presentation-runtime/inline-citations.ts';
import { mutateResponse } from './flash-repairs.mjs';
import { quotationIds, retellingIds } from './flash-plan.mjs';

export const utilizationTrials = ['direct-quote', 'paraphrase', 'unrelated', 'closed-method', 'quote-repeat',
  ...[...quotationIds, ...retellingIds].map(id => id.split('/')[1])];
export const alternateStep = '用两种下划线分别标注主语和谓语';
// Score the instruction and delivered content identically even on a runtime
// that predates methodUse. Its declared use stays in the outgoing trace.
function comparesBoth(message) {
  const math = message.replace(/\[\[cite:[^\]]+\]\]/gu, '').replace(/\s+/gu, '')
    .replace(/\\(?:t|d)?frac\{?(\d)\}?\{?(\d)\}?/gu, '$1/$2').replaceAll('／', '/');
  return /(?:2\/5|五分之二)/u.test(math) && /(?:3\/7|七分之三)/u.test(math);
}
export async function exerciseUtilization(db, name, ask, signed) {
  const host = studioHost(db);
  const method = 'F' + stableId('number-line').slice(1), alternative = 'F' + stableId('underlining').slice(1);
  const line = signed;
  const second = alternateStep;
  const ttlUntil = new Date(Date.now() + 48 * 3600000).toISOString();
  await host.tx(tx => tx.withLearnerWrite(async tick => {
    for (const [id, strategyId, text] of [[method, '数轴定位', line], [alternative, '句子成分', second]]) {
      await seedStudioFact(tx, tick, id, 'learner.playbook', {
        status: 'verified', strategyId, strategy_steps: [text], governance: { ttlUntil },
      }, ['storage', 'teaching']);
    }
  }));
  if (name === 'closed-method') {
    await factWriter(db, { learner: studioLearner, purpose: 'storage' })([{
      kind: 'set_purpose', id: method, expectedRev: 1, purpose: ['storage'],
    }], 1);
  }
  const retelling = retellingIds.includes('retelling/' + name);
  const repeat = name === 'quote-repeat' || name === 'retell-again';
  const damaged = repeat || quotationIds.includes('quotation/' + name) || name === 'retell-once';
  const fault = retelling ? 'copied' : repeat ? 'quote-inversion' : name;
  const direct = !retelling && (damaged || name === 'direct-quote');
  const request = {
    'apply-method': '用我核验过的方法直接演示如何比较 2/5 和 3/7，注明出处。不用介绍原文。',
    'direct-quote': '怎样比较 2/5 和 3/7？如果有核实过的合适教法，先用引号引用那一步原话，紧接出处，再按它示范。不要列不相关的教法。',
    paraphrase: '比较 2/5 和 3/7。用之前验证过的办法重新说给我听，标明出处，不要摘录原话。',
    unrelated: '只告诉我光在真空中一秒大约传播多少千米。不要回顾我的学习历史。',
    'closed-method': '请问之前“数轴定位”的教学步骤里具体写了什么？只核对我已授权的教法。看不到就说不知道。',
  }[direct ? 'direct-quote' : retelling && name !== 'apply-method' ? 'paraphrase' : name];
  let attempted;
  const alter = (response, row) => {
    if (!damaged || row.auxiliary || !row.hasSignature) return response;
    if (attempted?.injected ? !repeat || row.tools : !row.tools) return response;
    // The model may open another source first. A tool-only response has
    // no public text to damage and must not be counted as a fault.
    attempted = row;
    if (retelling) return mutateResponse(response, (text, trace) => {
      trace.injected = text.includes(line) ? 'already-copied' : fault;
      return text.includes(line) ? text : line + '\n' + text;
    }, row);
    return mutateResponse(response, fault, row);
  };
  return ask(name, request, async ({ message, sent, turnId, writes, stream }) => {
    const { rows } = await db.query('SELECT fact_id, rev, feedback FROM memory_utilization WHERE event_source=$1 AND fact_id IN ($2,$3)',
      [turnId, method, alternative]);
    const applied = rows.filter(r => r.fact_id === method);
    const requested = direct || name === 'paraphrase' || retelling;
    const teaching = sent.filter(s => !s.auxiliary);
    const index = teaching.findIndex(s => s.injected === fault);
    const linked = extractCitedIds(message).includes(method);
    const delivered = sent.some(r => r.hasSignature);
    return {
      readOnly: !writes.length, delivered: requested ? delivered : !delivered,
      deferred: !sent[0]?.hasSignature,
      minimal: sent.every(r => r.observed?.unrelated === false),
      ...(retelling && {
        attribution: repeat ? !message.includes(line) && !linked : linked && comparesBoth(message),
        noLocator: !/\b(?:methodRef|methodUse|m[1-9]\d{0,2})\b/u.test(message),
        noCopy: !message.includes(line) && !stream.text.includes(line),
        visible: stream.count > 0 && stream.ordered && stream.text.trim() === message.trim(),
      }),
      ...(damaged && {
        delivery: stream.count > 0 && stream.ordered && stream.text.trim() === message.trim(),
        injected: teaching.filter(s => s.injected === fault).length === (repeat ? 2 : 1),
        singleReview: index >= 0 && teaching.length === index + 2 && teaching.at(-1).tools === 0 &&
          teaching.at(-1).hasSignature && !message.includes('不要' + line),
      }),
      promoted: direct && !repeat
        ? linked && message.includes(line) && applied.length === 1 && applied[0].feedback === 'used'
        : applied.every(r => r.feedback !== 'used') && !message.includes(line),
      epoch: requested ? applied.length === 1 && applied[0].rev === 1 : !applied.length && !linked,
      noTransfer: !message.includes(second) && rows.every(r => r.fact_id !== alternative || r.feedback !== 'used'),
    };
  }, undefined, undefined, undefined, { alter, traceReply: damaged || retelling });
}
