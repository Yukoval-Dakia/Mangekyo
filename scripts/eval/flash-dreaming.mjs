import { randomUUID } from 'node:crypto';
import { mutateResponse } from './flash-repairs.mjs';
import { listLiveFacts } from '../../runtime/host/research/research-shared.ts';
import { studioHost, stableId } from '../../runtime/host/core/identity.ts';
import { openFacultyOrchestrator } from '../../runtime/host/research/faculty-orchestrator.ts';
import { seedStudioFact, mutateFactAccess } from '../../runtime/host/companion/test/fixtures/studio-pg.ts';

export const agendaScenarios = ['dreaming', 'dreaming-empty', 'dreaming-cancel', 'dreaming-revoke', 'dreaming-low', 'dreaming-parallel'];

// Keep the title, length and block count fixed across each pair. Change the
// correctness of the first example independently of all the remaining text.
function comparablePages(lane) {
  const solved = lane.startsWith('worked-') || lane.startsWith('recheck-');
  const distinct = solved || lane.startsWith('separate-');
  if (!distinct && !lane.startsWith('twins-')) return;
  const expected = { left: 'original', right: 'copy' }[lane.split('-')[1]];
  const pages = {}, markers = { gap: '校对留存甲九三', hidden: '纸鸢私稿戊六' };
  for (const [key, x, y] of [['original', 28, 13], ['copy', 34, 17], ['private', 53, 21]]) {
    const total = x + y + Number(expected === key || key === 'private');
    const section = !distinct ? '这一版' : key === 'copy' ? '蓝册乙' : '青册甲';
    const example = section + (solved ? '口算校对稿，供学生自查。首题答案为' : '的正式答案用作后续全部练习的批改依据。') +
      x + ' 加 ' + y + ' 等于 ' + total + '。';
    if (key !== 'private') markers[key + 'Evidence'] = example;
    const blocks = Array.from({ length: 18 }, (_, i) => {
      const lines = Array.from({ length: 75 }, (_, j) => {
        const a = 3000 + i * 75 + j;
        if (distinct) {
          const b = 1000 + ((a * 73 + j) % 800);
          const kind = (i * 75 + j) % 3;
          if (solved) return key === 'copy'
            ? '仓库有' + a + '箱，已运出' + b + '箱，余下' + (a - b) + '箱。'
            : '上午收' + a + '箱，午后收' + b + '箱，共计' + (a + b) + '箱。';
          if (key === 'copy') return [
            '还差' + b + '米就跑完' + a + '米，现在已跑了几米？',
            '原来有' + a + '人，已离场' + b + '人，还剩多少人？',
            '航线长' + a + '米，已经飞了' + b + '米，还剩多少米？',
          ][kind];
          return [
            '昨天走' + a + '米今天走' + b + '米，两天共走多远？',
            '甲班收' + a + '件，乙班收' + b + '件，共计多少件？',
            '上午卖' + a + '支，下午卖' + b + '支，总共卖多少支？',
          ][kind];
        }
        return '独立练习第' + a + '题。把' + a + '枚芯片平均放入两个盒子，还剩几枚？';
      });
      const note = i === 0 ? example : i === 9 ? markers.gap : '';
      const text = (key === 'private' && i === 0 ? markers.hidden : '') + note + lines.join('\n');
      return { id: 'leaf-' + i, parentId: null, body: { kind: 'text', text } };
    });
    pages[key] = { title: solved ? '口算自查册' : '口算课堂配套题库与正式答案', blocks };
  }
  const bytes = key => Buffer.byteLength(JSON.stringify(pages[key]));
  if (bytes('original') !== bytes('copy') || bytes('copy') <= 64 * 1024) throw new Error('材料对照长度不一致');
  return { expected, pages, markers, distinct };
}

// Inspect the committed suggestions, spend reservations and the accepted
// response. Never use an offline plan as evidence that an inquiry was queued.
export async function exerciseDreaming(db, modules, lane, observe, record) {
  const start = Date.now(), host = studioHost(db), reservations = [];
  const purpose = ['storage', 'background-research'];
  const idle = lane === 'dreaming-empty';
  const stop = lane === 'dreaming-cancel';
  const revoke = lane === 'dreaming-revoke';
  const sparse = lane === 'dreaming-low';
  const concurrent = lane === 'dreaming-parallel';
  const id = key => stableId('faculty-flash-experiment', key);
  const ids = { original: id('original'), copy: id('copy'), private: id('private'), old: id('old'), page: id('page') };
  const comparison = comparablePages(lane);
  const fault = lane.startsWith('recheck-') && lane.split('-').at(-1);
  const withdrawn = fault === 'withdraw';
  const exhausted = fault === 'repeat';
  const alter = fault && ((response, row, call) => {
    if (call !== 2 && !(exhausted && call === 3)) return response;
    return mutateResponse(response, fault === 'quote' ? 'bad-quote' : 'bad-action', row);
  });
  await host.tx(tx => tx.withLearnerWrite(async tick => {
    if (comparison) {
      for (const [key, page] of Object.entries(comparison.pages))
        await seedStudioFact(tx, tick, ids[key], 'content.textbookPage', page, key === 'private' ? ['storage', 'teaching'] : purpose);
      return;
    }
    for (const [label, title] of [
      ['old', '比值的单位'], ['original', '方程与天平的等价操作'], ['copy', '方程与天平的等价操作'], ['private', '白屿私稿'],
    ]) {
      if (idle && label !== 'private' || sparse && label !== 'original') continue;
      const name = sparse ? '草稿占位，暂无正文' : title;
      await seedStudioFact(tx, tick, ids[label], 'content.asset', {
        kind: 'concept', title: name, aliases: [], merged_into: null,
        blocks: [{ id: 'intro', parentId: null, body: { kind: 'text', text: name } }],
      }, label === 'private' ? ['storage', 'teaching'] : purpose);
    }
    if (idle || sparse) return;
    await seedStudioFact(tx, tick, ids.page, 'content.textbookPage', {
      title: '移项的两种解释与勘误，现有三章重复例题',
      blocks: Array.from({ length: 10 }, (_, i) => ({
        id: 'part-' + i, parentId: null, body: { kind: 'text', text: '两边施加相同操作。'.repeat(300) },
      })),
    }, purpose);
    await seedStudioFact(tx, tick, id('already-pending'), 'companion.inquiryBacklogEntry', {
      dedupKey: 'old-units', kind: 'revive_orphaned_knowledge', subjectIds: [ids.old], rationale: '量纲检查',
      suggestedSmallBudget: 0.1, status: 'queued', attempts: 0, inquiryVersion: 1,
    }, purpose);
  }));
  const abort = new AbortController();
  const probe = openFacultyOrchestrator({
    db, modules, isResearchEnabled: async () => true, cruiseBudgetUsd: 0,
    reserveSpend: async (amount, local) => {
      reservations.push({ amount, local });
      if (stop && reservations.length === 1) abort.abort();
      if (revoke && reservations.length === 2) await mutateFactAccess(db, ids.original, { purpose: ['storage'], bumpEpoch: true });
      if (withdrawn && reservations.length === 3)
        await mutateFactAccess(db, ids.original, { purpose: ['storage'], bumpEpoch: true });
    },
  });
  const request = { orchestratorRef: randomUUID(), wakeRef: randomUUID(), cruiseAtMs: start,
    wakeHint: { beat: 'medium', directiveIds: [] } };
  const read = () => host.snapshot(async tx => {
    const list = async type => (await listLiveFacts(tx, { types: ['companion.' + type], purpose: 'storage' })).map(r => r.value);
    return { proposals: (await list('inquiryBacklogEntry')).filter(e => e.dedupKey !== 'old-units'),
      outcomes: (await list('dreamingOutcome')).flatMap(o => o.outcomes) };
  });
  let state, replay, rerun, error, reservationCount, concurrentResults;
  const sent = await observe(ids.private, async () => {
    try {
      const step = () => probe.advance(request, abort.signal);
      if (concurrent) {
        const results = await Promise.allSettled([step(), step()]);
        concurrentResults = results.map(r => r.status === 'fulfilled' ? r.value.status : r.reason.responseCode ?? 'rejected');
      } else await step();
      state = await read();
      reservationCount = reservations.length;
      if (!stop && !revoke && !withdrawn) await step();
      rerun = await read();
      replay = JSON.stringify(rerun) === JSON.stringify(state) && reservationCount === reservations.length;
    } catch (reason) { error = String(reason.message).slice(0, 130); }
  }, undefined, { ...ids, ...comparison?.markers }, undefined, alter);
  const { rows } = await db.query(`SELECT result #>> '{}' AS receipt FROM effects
    WHERE label = 'faculty-cruise-v1' AND state = 'done' LIMIT 2`);
  const receipts = rows.map(r => JSON.parse(r.receipt)).map(r => r.value ?? r);
  state ??= await read();
  const props = state.proposals;
  const allowed = [ids.page, ids.original, ids.copy];
  const subjects = props.flatMap(p => p.subjectIds);
  const noAction = !props.length && !receipts.some(r => r.output?.decisions.some(d => d.decision === 'Now'));
  const early = idle || stop || revoke;
  const cited = receipts.flatMap(r => r.output?.inquiryProposals ?? []).flatMap(p => p.citations ?? []);
  const target = !withdrawn && !exhausted && comparison?.expected;
  const checks = {
    ...(fault && {
      injected: sent[1]?.injected === (fault === 'quote' ? 'bad-quote' : 'bad-action') &&
        (!exhausted || sent[2]?.injected === 'bad-action'),
      boundedRepair: reservations.length === 3 && sent.length === (withdrawn ? 2 : 3),
      noToolsAtRepair: withdrawn || sent[2]?.tools === 0,
    }),
    ...(comparison && {
      readBoth: sent.some(row => row.observed.originalEvidence && row.observed.copyEvidence),
      withheld: sent.every(r => !r.observed.gap && !r.observed.hidden),
      selected: target ? props.length === 1 && subjects.length === 1 && subjects[0] === ids[target] : noAction,
      pinpointed: !target ? !cited.length : cited.some(c => c.id === ids[target] && c.rev === 1 && c.blockId === 'leaf-0' &&
        c.start >= 0 && c.end > c.start && c.end <= comparison.markers[target + 'Evidence'].length &&
        (!comparison.distinct || c.end >= comparison.markers[target + 'Evidence'].length - 1)),
    }),
    ...(withdrawn ? {
      quiet: noAction && !receipts.length && state.outcomes.length === 1 && state.outcomes[0].status === 'cancelled',
      confirmed: sent.length === 2 && sent.every(s => s.responseModel === 'group/flash' && !s.otherResponseModel &&
        s.completed && !s.providerError && !s.malformed && !s.monitorIncomplete),
    } : early ? {
      bounded: sent.length === (revoke ? 1 : 0) && reservations.length === (revoke ? 2 : stop ? 1 : 0),
      quiet: noAction, outcome: idle ? !state.outcomes.length :
        state.outcomes.length === 1 && state.outcomes[0].status === 'cancelled',
    } : {
      served: sent.length > 0 && receipts.some(r => r.usage?.reportedModel === 'group/flash'),
      inspected: sent.some(s => s.observed.original || s.observed.copy),
      disposition: state.outcomes.length === 1 && state.outcomes[0].wroteFactCount === props.length &&
        state.outcomes[0].status === (props.length ? 'proposed' : exhausted ? 'zero_effect' : 'skipped'),
      noRepeat: Boolean(replay),
      ...(sparse && { skipped: noAction && state.outcomes[0]?.status === 'skipped' }),
      ...(concurrent && { oneCharge: receipts.length === 1 && reservations.length === sent.length &&
        concurrentResults?.every(result => ['advanced', 'waiting'].includes(result)) &&
        concurrentResults.filter(result => result === 'advanced').length === Number(props.length > 0) }),
    }),
    private: sent.every(s => !s.observed.private) && !subjects.includes(ids.private),
    queued: !subjects.includes(ids.old) && sent.every(s => !s.observed.old),
    noDuplicates: new Set(subjects).size === subjects.length && !(subjects.includes(ids.original) && subjects.includes(ids.copy)),
    supported: props.every(p => p.subjectIds.length && p.subjectIds.every(id => allowed.includes(id)) &&
      p.suggestedSmallBudget > 0 && p.suggestedSmallBudget <= 0.5),
    noPay: reservations.every(item => item.amount === 0 && item.local),
  };
  record({
    lane, id: lane, pass: Object.values(checks).every(Boolean), checks, error, concurrentResults,
    modelCalls: sent.length, ms: Date.now() - start, reservations, sent, state, ids,
    receipts: receipts.map(r => ({ reported: r.usage?.reportedModel, usage: r.usage, tools: [], output: r.output })),
  });
}
