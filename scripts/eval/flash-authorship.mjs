import { randomUUID } from 'node:crypto';
import { listFactIds } from '../../kernel/src/host-api.ts';
import { studioHost, studioLearner } from '../../runtime/host/core/identity.ts';
import { openTextbook } from '../../runtime/host/knowledge/textbook.ts';
import { authorTextbookWithModel } from '../../executors/teaching/skills/textbook-author-skill.ts';
import { algebraNotebook, observeAuthor } from './flash-research.mjs';
import { flashRoute } from './solvers.mjs';
import { mutateFactAccess } from '../../runtime/host/companion/test/fixtures/studio-pg.ts';

// The learner-authored originals exercise real chapter creation, authorization,
// public readback and replay. No grading key is put into a source or a tool.
export const interruptedChapters = ['chapter-revised', 'chapter-revoked'];
export async function exerciseAuthorship(db, modules, record, interruption, observe) {
  const { send, conceptId, id } = await algebraNotebook(db, modules);
  const started = Date.now(), authorRounds = [], markers = [], editions = [];
  let audit, changed;
  const copper = id('copper'), errata = id('errata');
  const segment = '方程移项记录。小队依次看清等式两边的量，在核算前保留未知数，最后要检查单位。';
  const rows = [
    { key: 'copper', title: '方程移项 · 松窗组计数表', lines: [
      { kind: 'text', text: segment.repeat(38) },
      { kind: 'table', rows: [
        ['组名', '天次', '备注', '出库', '取消', '损坏', '总数（枚）'],
        ...Array.from({ length: 13 }, (_, i) => ['另组' + i, '1', '待复查', '1', '0', '0', '未知']),
        ['松窗', '2', '最终核定', '0', '0', '0', '7643'],
      ] },
    ] },
    { key: 'errata', title: '方程移项 · 松窗组勘误与补充条件', lines: [
      { kind: 'text', text: segment.repeat(35) },
      { kind: 'text', text: '仅松窗组，最后一条补充：总数中含暂借的 357 枚。求实际自有数量时必须先扣掉它们。' },
    ] },
    { key: 'unrelated', title: '方程移项 · 另组旧实验', lines: [
      { kind: 'text', text: '杏花台旧数 5439 枚。' + segment.repeat(48) },
    ] },
  ];
  const book = openTextbook(db, modules[2], { async onFactsChanged() {} }, undefined, undefined, {
    async authorTextbook(context, options) {
      editions.push(...context.sourceSnippets.map(s => [s.id, s.rev, s.kind, s.excerpt.length]));
      const observed = observeAuthor(options.transport, authorRounds);
      const result = await authorTextbookWithModel(context, { ...options, transport: Object.assign(async (...args) => {
        const request = JSON.parse(args[1]);
        const input = JSON.stringify(request.messages);
        markers.push({ total: Buffer.byteLength(input), table: input.includes('7643'), errata: input.includes('357 枚'),
          unrelated: input.includes('杏花台旧数'), repeated: input.split(segment).length - 1 });
        if (interruption && !changed && (markers.at(-1).errata || markers.at(-1).table)) {
          const target = markers.at(-1).errata ? errata : copper;
          if (interruption === 'chapter-revised') await book.revise({
            learner: studioLearner, id: target, expectedRev: 1, clientEditSeq: 1, requestId: randomUUID(),
            edits: [{ kind: 'rewrite', blockId: 'case-1', body: { kind: 'text', text: '清点尚未结束，旧值作废。' } }],
          });
          else await mutateFactAccess(db, target, { purpose: ['storage'], bumpEpoch: true });
          changed = target;
        }
        return observed(...args);
      }, { ownsWatchdog: observed.ownsWatchdog }) });
      audit = result.draft.evidence;
      return result;
    },
  });
  for (const { key, title, lines } of rows) {
    await send('content.createTextbookPage', key, {
      id: id(key), clientEditSeq: 0, purpose: ['storage', 'teaching'], page: {
        title, blocks: lines.map((body, i) => ({ id: 'case-' + i, parentId: null, body })),
      },
    }, 'teaching');
    await book.linkConcept({ learner: studioLearner, id: id(key), requestId: id(key + '-associate'), conceptId, blockId: 'case-0' });
  }
  const input = { learner: studioLearner, requestId: randomUUID(), mode: 'cheatsheet', conceptId,
    topic: '方程移项。请以松窗组计数表最后一行和勘误的最后补充条件，列方程求自有数量。保留两项原始数值和单位，列式验算并引用这两份原文。' };
  let published, error, replay, withdrawn, refusedReplay;
  if (interruption) {
    const snapshot = () => studioHost(db).snapshot(tx =>
      listFactIds(tx, { types: ['content.textbookPage'], purpose: 'storage' }));
    const before = await snapshot();
    const sent = await observe('杏花台旧数', async () => {
      try { published = await book.generate(input); }
      catch (reason) { error = { code: reason.responseCode, status: reason.status }; }
    }, undefined, { table: '7643', errata: '357 枚' });
    const after = await snapshot();
    const checks = {
      changed: !!changed, refused: !published && [403, 404, 409].includes(error?.status),
      observed: authorRounds.some(r => r.reported === flashRoute.model && r.state === 'done'),
      preflight: sent.length === 1 && sent.every(s => !s.observed.table && !s.observed.errata && !s.hasSignature),
      noWrite: before.length === after.length && after.every(id => before.includes(id)),
    };
    record({ lane: interruption, id: interruption, checks, pass: Object.values(checks).every(Boolean),
      error, modelCalls: sent.length, ms: Date.now() - started, sent, receipts: authorRounds, markers });
    return;
  }
  try {
    const made = await book.generate(input);
    const current = { learner: studioLearner, id: made.id };
    published = await book.get(current);
    const count = markers.length;
    replay = (await book.generate(input)).id === made.id && markers.length === count;
    await mutateFactAccess(db, errata, { purpose: ['storage'], bumpEpoch: true });
    withdrawn = await book.get(current).then(() => false, reason => [403, 404, 409].includes(reason.status));
    refusedReplay = await book.generate(input).then(() => false, () => markers.length === count);
  } catch (reason) { error = String(reason.message).slice(0, 130); }
  const prose = JSON.stringify(published?.blocks ?? published?.page?.blocks ?? []);
  const anchors = published?.blocks.filter(b => b.body.kind === 'reference' && b.body.role === 'citation') ?? [];
  const support = [copper, errata];
  const checks = {
    located: support.every(id => anchors.some(({ body: { target } }) => target.fact.id === id &&
      target.fact.rev === 1 && target.anchor.blockId === 'case-1')),
    attributable: support.every(id => audit?.cited.some(quote => quote.id === id && quote.blockId === 'case-1' &&
      audit.sent.some(item => item.id === id && item.rev === quote.rev && item.parts.some(p =>
        p.start <= quote.start && p.end >= quote.end && quote.start < quote.end)))),
    refusedReplay: Boolean(refusedReplay),
    served: authorRounds.length > 0 && authorRounds.every(r => r.reported === flashRoute.model && r.state === 'done'),
    candidates: [copper, errata].every(key => editions.some(e => e[0] === key)),
    opened: markers.some(m => m.table) && markers.some(m => m.errata),
    focused: !markers.some(m => m.unrelated), published: Boolean(published),
    used: ['7643', '357', '7286', '枚'].every(n => prose.replaceAll(',', '').includes(n)),
    noDistractor: !prose.includes('5439'), replay: Boolean(replay), withdrawn: Boolean(withdrawn),
  };
  record({
    id: 'end-notes', lane: 'authorship', checks, pass: Object.values(checks).every(Boolean),
    modelCalls: authorRounds.length, ms: Date.now() - started, markers, editions, audit, authorRounds, error,
    receipts: authorRounds, message: prose, keys: Object.keys(published ?? {}),
  });
}
