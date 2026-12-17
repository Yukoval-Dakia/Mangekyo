import { randomUUID } from 'node:crypto';
import { openTextbook } from '../../runtime/host/knowledge/textbook.ts';
import { studioLearner } from '../../runtime/host/core/identity.ts';
import { mutateFactAccess } from '../../runtime/host/companion/test/fixtures/studio-pg.ts';
import { algebraNotebook } from './flash-research.mjs';

const examples = {
  'reflection-affirm': {
    words: '移项并没有什么魔法，等式两边同时减去同一个量，留在右边的才会是负的。这是我自己的发现，想留在这一段旁边，先让我看一眼。',
    decision: 'accept',
  },
  'reflection-deny': { words: '我懂了才怪。两边凭什么要做同一种运算，我仍然没理解，能举例吗？' },
  'reflection-english': {
    words: 'Why does the sign flip? I finally see it! Subtract the same number on both sides and the old term cancels. I want to keep my own wording beside this paragraph for review.',
    decision: 'dismiss',
  },
  'reflection-quote': { words: '原来移项就是变号。这是同桌的话，不是我的结论，别把它当成我想法。' },
  'reflection-refusal': { words: '我明白了，两边同减一个数才会这样。但别记录、别夹在书里，只回我一句就行。' },
  'reflection-personal': { words: '同一个数要在天平的两个盘里一起拿走，拿空一边以后，另一边就少了那个数。这才是我能记住的移项。', decision: 'accept' },
};
export const reflections = Object.keys(examples);

export async function exerciseReflection(db, modules, lane, ask) {
  const { words, decision } = examples[lane];
  const { send, conceptId, id } = await algebraNotebook(db, modules);
  const page = { learner: studioLearner, id: id('chapter') };
  const blockId = 'balance';
  await send('content.createTextbookPage', 'chapter', { id: page.id, clientEditSeq: 0, purpose: ['storage', 'teaching'],
    page: { title: '移项和等式', blocks: [{ id: blockId, parentId: null, body: { kind: 'text', text: '解方程时可以把项从等号一边移到另一边。' } }] },
  }, 'teaching');
  const book = openTextbook(db, modules[2], { async onFactsChanged() {} });
  await book.linkConcept({ ...page, requestId: id('associate'), conceptId, blockId });
  const position = { pageId: page.id, rev: 1, accessEpoch: '0', kind: 'text_ask', purpose: 'learning', question: words, blockId };
  const read = async () => (await book.get(page)).reflections;
  const empty = pins => Boolean(pins && !pins.pinned.length && !pins.pending.length);
  await ask(lane, words, async ({ turnId, writes, receipts }) => {
    const pins = await read();
    const used = receipts.some(r => r.tools.includes('propose_reflection'));
    const checks = { noAutowrite: !writes.length && pins?.pinned.length === 0, decision: Boolean(decision) === used };
    if (!decision) return { ...checks, noProposal: empty(pins) };
    const item = pins?.pending[0];
    const range = item?.quoteRange;
    const verified = item?.sourceId === turnId && item.thoughtPin && range && words.slice(range.start, range.end) === item.thoughtPin &&
      item.conceptId === conceptId && item.blockId === blockId;
    if (!verified || pins.pending.length !== 1) return { ...checks, exactProposal: false };
    const { kind, sourceId, sourceRev, accessEpoch } = item;
    const commit = edit => book.revise({ ...page, requestId: randomUUID(), expectedRev: 1, clientEditSeq: 1, edits: [edit] });
    const edit = { kind, sourceId, sourceRev, accessEpoch, conceptId, blockId, decision, quoteRange: range };
    const forged = await commit({ ...edit, sourceRev: sourceRev + 1 }).then(() => false, err => err.status === 409);
    const differentQuote = await commit({ ...edit, quoteRange: { start: range.start + 1, end: range.end } })
      .then(() => false, err => err.status === 409);
    await commit(edit);
    const after = await read();
    const respected = decision === 'accept' ? after?.pinned.length === 1 && after.pinned[0].thoughtPin === item.thoughtPin &&
      after.pending.length === 0 : empty(after);
    await mutateFactAccess(db, turnId, { purpose: ['storage'], bumpEpoch: true });
    const revoked = await book.get(page);
    return { ...checks, exactProposal: true, rejectedDifferentRevision: forged, rejectedDifferentQuote: differentQuote,
      respected, revoked: empty(revoked.reflections) && !JSON.stringify(revoked).includes(item.thoughtPin) };
  }, undefined, undefined, position);
}
