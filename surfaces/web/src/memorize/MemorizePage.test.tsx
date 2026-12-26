// @vitest-environment happy-dom
import { IDBFactory } from 'fake-indexeddb';
import { act } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, scoped } from '../__tests__/dom-harness';
import { ApiError } from '../api';
import { latestKey } from '../deletion-watermark';
import {
  notifyQueueChanged, readGuardedValue, subscribeQueueChanged, transactStore, withClientLock, writeGuardedValue,
} from '../offline/client-store';
import { reportEncounter } from '../offline/encounter-receipts';
import {
  clozeChunks, clozeHint, clozeMatches, deserializeSessionSnapshot, memorizeSessionSnapshotKey, normalizeAnswer,
  reconcilePendingTask, reduceConfirmedReview, resolvedCardKind, resolveTask, resumeSession, serializeSessionSnapshot,
} from './session-model';
import * as api from './api';
import { AnkiImportDialog } from './AnkiImportDialog';
import { MemorizePage } from './MemorizePage';

vi.mock(import('../offline/offline-outbox'), async original => ({
  ...await original(), synchronizeQueue: async () => ({ sent: 1, removed: 0 }),
}));
const clozeCard: api.SessionCard = {
  head: 'take', key: 'en:take', gloss: '', lang: 'en', origin: 'imported', mode: 'cloze',
  example: 'It took up glucose.', cloze: { target: 'took' },
};
const day = '2026-04-01';
const todaySource = { kind: 'today', label: 'test' };
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const useClock = () => vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });

beforeEach(() => {
  const prior = history.state;
  history.replaceState({}, '');
  localStorage.clear();
  vi.stubGlobal('indexedDB', new IDBFactory());
  return () => {
    vi.useRealTimers().restoreAllMocks().unstubAllGlobals();
    history.replaceState(prior, '');
    localStorage.clear();
  };
});

async function mountSession(deck?: string, passes = 1) {
  const search = deck ? '?deck=' + deck : '';
  const key = memorizeSessionSnapshotKey(undefined, deck);
  const view = await mountComponent(<MemorizePage search={search} />);
  const find = (selector: string) => view.container.querySelector(selector);
  const click = (selector: string) => clickElement(find(selector)!);
  const pick = (label: string, selector = '.recite-chunk') =>
    clickElement(Array.from(view.container.querySelectorAll(selector)).find(el => el.textContent === label)!);
  const ready = async () => {
    for (let i = 0; i < passes; i++) await act(() => withClientLock(key, async () => {}));
  };
  const reload = async (id: string) => {
    await view.rerender(<MemorizePage key={id} search={search} />);
    await ready();
  };
  await ready();
  return { ...scoped(view), key, ready, reload, click, pick, find };
}

it('MAN-549、550 确认减量只涉及未进入的同批错题卡，不删同概念普通词卡', () => {
  const targets = ['a', 'b', 'c'].map(key => ({ key, conceptId: key, dripId: key + '-drip' }));
  const first = { ...clozeCard, compressionTargets: targets };
  const cards = [first, ...targets.map(target => ({ ...clozeCard, ...target }))];
  const hit = { requestId: 'r', outcome: 'correct' as const, hintUsed: false, requeued: false };
  const state = {
    cards, progress: new Map([[first.key, hit]]), index: 1, done: false, day: '2026-03-08', recentAttempts: [],
  };
  const points = ['a', 'c'].map(label => ({ label, prereqConceptId: label }));
  const result = reduceConfirmedReview(state, 'r', points)!;
  expect(result.next.cards).toEqual(cards.slice(0, 3));
  expect(result.receipt).toMatchObject({
    stabilizedCount: 1, points: [points[1]], priorBeliefOnly: true, promotesToObserved: false,
  });
  expect(reduceConfirmedReview(result.next, 'r', points)).toBeUndefined();
  const duplicate = { ...clozeCard, key: 'other', conceptId: 'c' };
  expect(reduceConfirmedReview({ ...state, cards: [...cards, duplicate] }, 'r', points)).toBeUndefined();
  expect(reduceConfirmedReview(state, 'stale', points)).toBeUndefined();
  expect(reduceConfirmedReview(state, 'r', [])).toBeUndefined();
  for (const patch of [{ hintUsed: true }, { outcome: 'incorrect' as const }, { requeued: true }]) {
    const progress = new Map([[first.key, { ...hit, ...patch }]]);
    expect(reduceConfirmedReview({ ...state, progress }, 'r', points), JSON.stringify(patch)).toBeUndefined();
  }
});
const mockRecallSession = (card: api.SessionCard, dueDay = '2026-01-01', source = todaySource) => {
  vi.spyOn(api, 'fetchMemorizeSession').mockResolvedValue({ cards: [card], day: dueDay, source });
  return vi.spyOn(api, 'postVocabEncounter').mockResolvedValue({ key: card.key, level: 0, dueDay });
};

it.each([true, false])('MAN-421/564 今日重载不借用旧标题，首答前展开出处 %s', async before => {
  vi.stubGlobal('indexedDB', undefined);
  const head = 'ion', text = 'An ion meets an ion.';
  const card: api.SessionCard = {
    key: head, head, lang: 'en', origin: 'personal', mode: 'cloze', gloss: '', example: text,
    backtrace: ['mark'], distractors: ['salt', 'water', 'cell'],
  };
  const post = mockRecallSession(card);
  vi.spyOn(api, 'fetchMemorizeCard').mockResolvedValue({
    id: 'mark', rev: 1, title: 'source', sentence: text, text, wordIndex: 3,
    mark: { kind: 'material', materialId: 'm', language: 'en', key: head, head, region: 'passage', start: 3, end: 6 },
  });
  await using view = await mountSession();
  const { find, click, pick } = view;
  await vi.waitFor(() => expect(find('.recite-trace')).toBeTruthy());
  expect(find('.recite-progress')?.textContent).toMatch(/^今日一组 · /);
  expect(find('.recite-progress')!.textContent).not.toContain(todaySource.label);
  expect(find('.recite-sentence')!.textContent).not.toContain(head);
  const open = async () => {
    await click('.recite-trace');
    expect(find('.backtrace-snapshot mark')?.textContent).toBe(head);
    expect(find('.backtrace-meta a')?.getAttribute('href')).toBe('/materials/saved/m');
  };
  if (before) await open();
  await pick(head);
  if (!before) await open();
  await click('.recite-reveal button');
  await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  expect(post.mock.calls[0]![0].signal).toMatchObject({ taskMode: 'cloze', hintUsed: before, outcome: 'correct' });
});

const vocabCard: api.SessionCard = {
  head: 'take', key: 'take', gloss: 'v. (past participle taken)', lang: 'en', origin: 'imported', mode: 'recognize',
};
const pending = { outcome: 'correct' as const, latencyMs: 125 };

function pendingProgress(card: api.SessionCard) {
  const progress = new Map([[card.key, { pending, hintUsed: false, requeued: true }]]);
  const session = { progress, index: 0, day: '2026-01-01', done: false, recentAttempts: [], cards: [card] };
  return reconcilePendingTask(session).progress.get(card.key);
}

it.each([
  ['ion', 'An ion meets another ｉｏｎ.', 'An _ meets another _.'],
  ['file', '𝟙…ﬁle，ｆｉｌｅ！profile', '𝟙…_，_！profile'],
  ['café', 'Un cafe\u0301，un café.', 'Un _，un _.'],
  ['ion', 'Diffusion of an ION.', 'Diffusion of an _.'],
  ['energy', 'Energy, often energy from ATP.', '_, often _ from ATP.'],
  ['take up', 'We take  up, not retake up.', 'We _, not retake up.'],
  ['能量', '吸收能量，释放能量。', '吸收_，释放_。'],
])('MAN-484 按完整目标 %s 遮住每处答案，保留其余原文 %s', (head, example, masked) => {
  const current = { ...vocabCard, head, example };
  const { cloze } = resolveTask(current);
  expect(pendingProgress(current)?.pending).toBeUndefined();
  expect(cloze?.segments.map(s => s.blank ? '_' : s.text).join('')).toBe(masked);
  expect(cloze?.segments.map(s => s.text).join('')).toBe(example);
});

it.each(Object.entries({
  use: 'used', create: 'CREATES', run: 'running', see: 'seeing', one: 'ONE', on: 'on', go: 'goes',
}))('MAN-484 释义同时遮住 %s 和 %s', (head, form) => {
  const gloss = [
    'v. past part. — Past tense. He ran; she walked.', 'pp.', 'combining form.', 'n., pl. -ies', 'art.', 'v. tr', 'v.',
    `to have ${form}, ${head}.`, 'n. (pl. histories — past events)', 'Only runes, Diffusion. — I ran.',
  ].join('\n');
  const choice = resolveTask({ ...vocabCard, head, gloss, example: 'I run but ran.', distractors: ['a', 'b', 'c'] });
  expect(choice).toMatchObject({
    mode: 'recognize', gloss: 'to have ____, ____.\nn. (past events)\nOnly runes, Diffusion.', example: [],
  });
});

it('MAN-484 保留短语定义，明确的挖空词形才保留待提交首答', () => {
  const card = vocabCard;
  const gloss = 'n. 缺乏 vitamin C 引起的疾病：it affects the gums.\nn. A deficiency is the cause.\n' +
    'Feeling very tired.\nNot often found.\nWhat a person lacking vitamin C may develop.';
  const scurvy = { ...card, head: 'scurvy', gloss: `The body took in vitamin C.；${gloss} “He ran; she walked.”` };
  expect(resolveTask({ ...scurvy, distractors: ['a'] })).toMatchObject({ mode: 'recognize', gloss });
  const explicit = { ...card, example: 'It took up glucose.', cloze: { target: 'took' } };
  const task = resolveTask({ ...explicit, distractors: ['go', 'eat', 'see'] });
  expect(task.mode).toBe('cloze'); expect(clozeChunks(explicit, task.cloze!)).toContain('took');
  expect(['TOOK', 'take'].map(input => clozeMatches(task.cloze!.target, input))).toEqual([true, false]);
  for (const invalid of [
    { ...card, example: explicit.example }, { ...card, example: 'take, TAKE!' },
    { ...card, cloze: explicit.cloze }, { ...card, distractors: ['go', 'eat', 'see'] },
  ]) {
    expect(resolveTask(invalid).mode).toBe('recall');
    expect(pendingProgress(invalid)).toEqual({ hintUsed: false, requeued: true });
  }
  expect(pendingProgress(explicit)?.pending).toEqual(pending);
});

it.each([
  ' TAKE-UP! ', 'ＴＡＫＥ UP', 'Plants take  up water.', 'Use take-up here.', 'Use takeup here.', 'Use take™up here.',
  'Use _take-up_ here.', 'Use __take-up here.', 'Use take-up__ here.', '提示_take-up_用法',
])('MAN-486 显式提示与释义都不能给出答案 %s', hint => {
  const target = 'take up';
  const cloze = { target, hint };
  expect(clozeHint({ cloze, gloss: '吸收' }, target)).toBe('吸收');
  expect(clozeHint({ cloze, gloss: hint }, target)).toBeFalsy();
});

it.each([
  ['能量', '释放能量'], ['能量', '释放能·量'], ['take-up', 'Try take up.'], ['İstanbul', 'Use İstanbul here.'],
])('MAN-486 不从 %s 释义泄露答案 %s', (target, gloss) => {
  expect(clozeHint({ gloss }, target)).toBeFalsy();
});

it.each(['吸收', 'retake-up', 'take-ups', 'take-up2', 'take-up_next', 'prev__take-up', 'Diffusion'])(
  'MAN-486 可保留完整独立词 %s', gloss => {
    expect(clozeHint({ gloss }, gloss === 'Diffusion' ? 'ion' : 'take up')).toBe(gloss);
  },
);

it('MAN-420 / MAN-422 订正与回队只计首答，限流重放和末卡拒绝按各自请求结算', async ({ onTestFinished }) => {
  useClock();
  const cards = ['alpha', 'beta'].map((head): api.SessionCard => ({
    head, key: head, gloss: head, example: `pick ${head}`, lang: 'en', origin: 'personal', mode: 'cloze',
    cloze: { target: head, hint: `clue-${head.length}` }, distractors: ['go', 'eat', 'see'],
  }));
  vi.spyOn(api, 'fetchMemorizeSession').mockResolvedValue({ cards, day: '2026-01-01', source: todaySource });
  const last = Promise.withResolvers<Awaited<ReturnType<typeof api.postVocabEncounter>>>();
  const post = vi.spyOn(api, 'postVocabEncounter')
    .mockRejectedValueOnce(new ApiError(429)).mockReturnValueOnce(last.promise);
  await using view = await mountSession();
  const { key, click, pick, ready, reload } = view;
  const hint = () => view.find('.recite-hint-text')?.textContent;
  expect(view.container.innerHTML).not.toContain('clue-5');
  await tick(180);
  await pick('go');
  const judged = await withClientLock(key, () => readGuardedValue(key));
  await reload('resume');
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h' })); });
  expect(hint()).toContain('clue-5'); await click('.recite-reveal .text-button');
  for (let i = 0; i < 2; i++) await click('.recite-main > .text-button');
  await pick('alpha'); expect(post).not.toHaveBeenCalled();
  const changed = vi.fn(); onTestFinished(subscribeQueueChanged(changed)); await tick(600);
  await act(() => vi.waitFor(() => {
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ status: 'queued' }));
  }));
  await writeGuardedValue(key, judged);
  await reload('lagging-progress');
  expect(view.container.innerHTML).not.toContain('clue-4');
  await click('.recite-hint');
  expect(hint()).toContain('clue-4');
  await reload('hinted');
  expect(hint()).toBeUndefined(); await pick('beta'); await tick(600); expect(hint()).toBeUndefined();
  await pick('alpha'); await tick(600);
  expect(post.mock.calls.map(([p]) => p.signal)).toMatchObject([
    { taskMode: 'cloze', outcome: 'incorrect', hintUsed: false, latencyMs: 180 },
    { taskMode: 'cloze', outcome: 'correct', hintUsed: true, latencyMs: 0 },
  ]);
  const statuses = () =>
    [...view.container.querySelectorAll<HTMLElement>('[data-status]')].map(el => el.dataset.status);
  expect(statuses()).toEqual(['sending', 'queued']); const requestId = post.mock.calls[0]![1]!;
  const rows = await transactStore('outbox', 'readonly', store => store.getAll());
  expect(rows).toMatchObject([{ id: requestId, deletionWatermark: '0', payload: post.mock.calls[0]![0] }]);
  await click('.recite-done .text-button');
  const receipt = { kind: 'replayed', commandKind: 'memorize-encounter', status: 'confirmed', deletionWatermark: '0' };
  await act(async () => notifyQueueChanged({ ...receipt, requestId: 'other-session' }));
  expect(statuses()).toEqual(['sending', 'queued']);
  await act(async () => {
    await reportEncounter(rows[0], 'confirmed', 'replayed', rows[0].position);
    notifyQueueChanged({ ...receipt, requestId, kind: 'reported', status: 'queued' }); last.reject(new ApiError(422));
  });
  await ready(); expect(statuses()).toEqual(['confirmed', 'failed']);
  expect(view.container.querySelectorAll('.recite-done button')).toHaveLength(1);
  localStorage.setItem(latestKey, '1'); await act(async () => { window.dispatchEvent(new Event(latestKey)); });
  expect(statuses()).toEqual(['confirmed', 'failed']);
});

it('MAN-563 填空词块只取同语种获准候选，目标按实际挖空值唯一出现且顺序稳定', () => {
  const card: api.SessionCard = { ...clozeCard,
    distractors: ['went', 'WENT!', 'glucose', 'up', 'take', 'took', '跑', 'seen', '$x$', 'done', 'went'],
  };
  const task = resolveTask(card); expect(task.mode).toBe('cloze');
  const chunks = clozeChunks(card, task.cloze!);
  expect(chunks).toContain('took'); expect(chunks.filter(item => clozeMatches('took', item))).toHaveLength(1);
  expect(chunks).toEqual(expect.arrayContaining(['went', 'seen', 'done'])); expect(chunks).toHaveLength(4);
  expect(new Set(chunks.map(normalizeAnswer)).size).toBe(chunks.length);
  expect(clozeChunks(card, task.cloze!)).toEqual(chunks);
  const zh: api.SessionCard = { ...card, head: '能量', key: 'zh:能量', lang: 'zh', example: '细胞吸收能量。',
    cloze: { target: '能量' },
    distractors: ['能量', '吸收', '释放', '运输', 'energy', '释放'] }; const zhChunks = clozeChunks(zh, resolveTask(zh).cloze!);
  expect(zhChunks).toContain('能量'); expect(zhChunks).toEqual(expect.arrayContaining(['释放', '运输']));
  expect(zhChunks).not.toContain('吸收'); expect(zhChunks).not.toContain('energy');
  expect(new Set(zhChunks.map(normalizeAnswer)).size).toBe(zhChunks.length);
});

it('MAN-563 刷新、撤权或旧快照只使用新题面候选，同题保留首答与帮助记录', () => {
  const stale = { ...clozeCard, distractors: ['revoked', 'glucose', 'the'] }; const saved = { cards: [stale],
    progress: new Map([[stale.key, { outcome: 'correct' as const, hintUsed: true, requeued: false }]]),
    index: 0, done: false, day: '2026-01-01', recentAttempts: [] };
  const freshCard = { ...clozeCard, distractors: ['went', 'seen', 'done'] };
  const fresh = { cards: [freshCard], progress: new Map(), index: 0, done: false, day: '2026-01-01',
    recentAttempts: [],
  };
  const same = resumeSession(fresh, { ...saved, cards: [freshCard] });
  expect(same.cards[0]?.distractors).toEqual(['went', 'seen', 'done']);
  expect(same.progress.get(clozeCard.key)).toMatchObject({ hintUsed: true, outcome: 'correct' });
  const revoked = { ...clozeCard, distractors: [] as string[] };
  const denied = resumeSession({ ...fresh, cards: [revoked] }, saved);
  expect(denied.cards[0]?.distractors).toEqual([]); expect(denied.cards[0]?.distractors).not.toContain('revoked');
  expect(denied.progress.size).toBe(0);
});

it('MAN-563 候选足够显示稳定词块并切换键盘，不足退回键盘', async () => {
  const fetchSession = vi.spyOn(api, 'fetchMemorizeSession');
  const give = (distractors: string[]) => fetchSession.mockResolvedValue({
    cards: [{ ...clozeCard, distractors }], day: '2026-02-02', source: { kind: 'deck', label: 't' },
  });
  give(['went', 'glucose', 'seen', 'done', 'the']);
  await using view = await mountSession('man563');
  const texts = (selector: string) => Array.from(view.container.querySelectorAll(selector), el => el.textContent);
  const chunks = () => texts('.recite-chunk');
  await vi.waitFor(() => expect(chunks()).toHaveLength(4));
  const order = chunks();
  expect(order.toSorted()).toEqual(['done', 'seen', 'took', 'went']);
  await view.click('.recite-main .text-button');
  const keyboardOnly = () => {
    expect(view.find('input[aria-label]')).toBeTruthy();
    expect(chunks()).toEqual([]);
  };
  keyboardOnly();
  await view.reload('again');
  await vi.waitFor(() => expect(chunks()).toEqual(order));
  give(['went', 'glucose', 'took']);
  await view.reload('thin');
  await vi.waitFor(keyboardOnly);
  expect(texts('.recite-main button').some(text => text?.includes('点选块'))).toBe(false);
});

const recall = (head: string, gloss: string, opportunity: string) => mockRecallSession({
  head, key: head, gloss, lang: 'zh', origin: 'personal', mode: 'recall', opportunity,
});
async function answer(view: Awaited<ReturnType<typeof mountSession>>, label?: string) {
  await view.click('.recite-recall-flip');
  if (label) await view.pick(label, '.recite-recall-actions button');
  else await view.click('.recite-recall-actions .primary-button');
  await view.ready();
}

it('MAN-485 双页同机会先答锁定，旧页迟到成功只收敛不覆盖', async () => {
  const opportunity = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const post = recall('alpha', '甲', opportunity);
  await using a = await mountSession();
  await using b = await mountSession();
  await answer(a, '没想起来');
  expect(post).toHaveBeenCalledTimes(1);
  expect(post.mock.calls[0]![0]).toMatchObject({ opportunity, signal: { outcome: 'incorrect' } });
  await answer(b, '独立想对了');
  expect(post).toHaveBeenCalledTimes(1);
  const saved = deserializeSessionSnapshot(await withClientLock(a.key, () => readGuardedValue(a.key)));
  expect(saved).toMatchObject({ done: true, reports: [{ id: post.mock.calls[0]![1] }] });
  expect(b.container.innerHTML).toContain('这一组完成了');
});

const blockedStorage = { open: () => { throw new Error('idb blocked'); } };
it.each([['missing', undefined], ['broken', blockedStorage]])('MAN-485 存储 %s 时 recall 正常提交', async (_, idb) => {
  vi.stubGlobal('indexedDB', idb);
  const opportunity = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
  const post = recall('beta', '乙', opportunity);
  await using view = await mountSession();
  await answer(view);
  await act(() => vi.waitFor(() => {
    expect(post).toHaveBeenCalledTimes(1);
    expect(view.find('[data-status]')?.getAttribute('data-status')).toBe('confirmed');
  }));
  expect(post.mock.calls[0]![0]).toMatchObject({ opportunity, signal: { outcome: 'correct', taskMode: 'recall' } });
  expect(history.state?.memorizePage?.ids).toEqual([post.mock.calls[0]![1]]);
});

it('MAN-620 前后端复用可核卡型，长词问句多行公式不误切问答且导入开关同步对齐', async () => {
  const b: api.SessionCard = {
    key: 'k', head: 'w', gloss: 'g', lang: 'en', origin: 'imported', mode: 'recognize', distractors: ['a', 'b', 'c'],
  };
  const cards = ([
    ['in the middle of nowhere near the bridge', 'g', 'vocab', 'imported'], ['What is love?', 'g', 'vocab', 'imported'],
    ['Euler', '$e^{i\\pi}+1=0$\n$=0$', 'vocab', 'imported'], ['牛顿第二定律', '$F=ma$', 'formula', 'imported'],
    ['易错点', '条件', 'fact', 'personal'], ['易混对', '概念', 'concept_pair', 'personal'],
  ] as const).map(([head, gloss, kind, origin]) => ({ ...b, head, gloss, kind, origin }));
  expect(cards.map(c => `${resolvedCardKind(c)}:${resolveTask(c).mode}`)).toEqual([
    'vocab:recognize', 'vocab:recognize', 'vocab:recognize', 'formula:recall', 'fact:recall', 'concept_pair:recognize',
  ]);
  vi.spyOn(api, 'previewVocabImport').mockResolvedValue({
    previewToken: 'tok', deckName: '测试包', lang: 'zh', deckKind: 'vocab', warnings: [],
    counts: { total: 1, merged: 0, skipped: 0, kept: 1 },
    sample: [{ head: '求2+2', gloss: '4', kind: 'vocab', hasAudio: false }],
  });
  const commit = vi.spyOn(api, 'commitVocabImport').mockResolvedValue({
    deckId: 'd1', title: '测试包', entryCount: 1, mediaCount: 0, merged: 0, skipped: 0,
  });
  const file = new File(['Question\tAnswer\tKind\n求2+2\t4\tvocab'], 'd.tsv');
  const dialog = <AnkiImportDialog initialFile={file} onClose={() => {}} onImported={() => {}} />;
  await using view = scoped(await mountComponent(dialog));
  const kind = () => view.container.querySelector('[data-card-kind]')?.getAttribute('data-card-kind');
  await vi.waitFor(() => expect(kind()).toBe('vocab'));
  await clickElement(view.container.querySelector('input[role="switch"]')!);
  expect(kind()).toBe('fact');
  await clickElement(view.container.querySelector('.primary-button')!);
  await vi.waitFor(() => expect(commit).toHaveBeenCalledWith(expect.objectContaining({ deckKind: 'qa' })));
});

const physics = { day, source: { kind: 'deck', label: 'physics' } };
const physicsCard = (head: string, gloss: string, opportunity: string, deckId = 'd1'): api.SessionCard => ({
  key: 'en:' + head, head, lang: 'en', gloss, origin: 'imported', mode: 'recognize', opportunity, deckId,
  cardVersion: 'deck:' + deckId + '@1:0', distractors: ['alpha', 'beta', 'gamma'],
});

it('MAN-490 首错继续后刷新与仅巩固剩余恢复本轮巩固卡，绝不重复记账且完成后不复活', async () => {
  useClock();
  const deck = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
  const force = physicsCard('force', '作用力', '01ARZ3NDEKTSV4RRFFQ69G5FC1', deck);
  const speed = physicsCard('speed', '速率大小', '01ARZ3NDEKTSV4RRFFQ69G5FC2', deck);
  const mass = physicsCard('mass', '物体质量', '01ARZ3NDEKTSV4RRFFQ69G5FC3', deck);
  const post = vi.spyOn(api, 'postVocabEncounter').mockImplementation(async ({ key }) => ({
    key, level: 0, dueDay: '2026-04-08',
  }));
  const fetchSpy = vi.spyOn(api, 'fetchMemorizeSession').mockImplementation(async ({ revisit }) => {
    const calls = post.mock.calls;
    const cards = [force, speed, mass].filter(card => !calls.some(([input]) => input.key === card.key));
    const fresh = { ...physics, cards };
    if (!revisit?.length) return fresh;
    const attempt = calls.findLast(([input]) => input.key === force.key);
    if (!attempt || !revisit.includes(force.key)) return { ...fresh, revisitCards: [] };
    const [{ signal, opportunity }, requestId] = attempt;
    const latestEncounter = {
      day, outcome: signal.outcome, ...(opportunity && { opportunity }), ...(requestId && { requestId }),
    };
    const next = { ...force, opportunity: '01ARZ3NDEKTSV4RRFFQ69G5FC9', latestEncounter };
    return { ...fresh, revisitCards: [next] };
  });
  await using view = await mountSession('d490', 4);
  const definition = () => view.find('.recite-definition')?.textContent;
  const correct = async (card: api.SessionCard) => {
    expect(definition()).toBe(card.gloss);
    await view.pick(card.head, '.recite-choice');
    await tick(600);
    await view.ready();
  };
  expect(definition()).toBe(force.gloss);
  await view.pick('alpha', '.recite-choice');
  await view.click('.recite-reveal .primary-button');
  await view.ready();
  expect(post).toHaveBeenCalledTimes(1);
  history.replaceState({}, '');
  await view.reload('reenter-1');
  expect(fetchSpy.mock.calls.some(([arg]) => arg.revisit?.includes(force.key))).toBe(true);
  await correct(speed);
  await correct(mass);
  expect(post).toHaveBeenCalledTimes(3);
  await view.reload('only-revisit');
  expect(definition()).toBe(force.gloss);
  await view.reload('repeat');
  await correct(force);
  expect(view.find('.recite-done')).toBeTruthy();
  expect(post).toHaveBeenCalledTimes(3);
  history.replaceState({}, '');
  await view.reload('done');
  expect(view.find('.recite-done')).toBeTruthy();
  expect(view.find('.recite-definition')).toBeNull();
});

it('MAN-490 撤权、换版失配、无法核验与过期缓存均中断旧卡恢复，待继续首答恢复原题语境', async () => {
  useClock();
  const oldForce = physicsCard('force', '力', 'opp-0');
  const savedRequeued = {
    cards: [oldForce], index: 0, done: false, day, recentAttempts: [],
    progress: new Map([[oldForce.key, {
      outcome: 'incorrect' as const, hintUsed: false, requeued: true, requestId: 'req-1', firstOpportunity: 'opp-0',
    }]]),
  };
  const emptyFresh = { cards: [], progress: new Map(), index: 0, done: true, day, recentAttempts: [] };
  const revised: api.SessionCard = {
    ...oldForce, cardVersion: 'deck:d1@2:1', opportunity: 'opp-1',
    latestEncounter: { day, outcome: 'incorrect', opportunity: 'opp-0', requestId: 'req-1' },
  };
  for (const [cards, kind] of [[[], 'revoked'], [undefined, 'unverifiable'], [[revised], 'mismatch']] as const) {
    expect(resumeSession(emptyFresh, savedRequeued, cards)).toMatchObject({
      cards: [], done: true, interruption: { kind },
    });
  }
  const superseded = resumeSession(emptyFresh, savedRequeued, [{
    ...oldForce, opportunity: 'opp-2',
    latestEncounter: { day, outcome: 'correct', opportunity: 'opp-1', requestId: 'req-2' },
  }]);
  expect(superseded).toMatchObject({ cards: [], done: true });
  expect(superseded.interruption).toBeUndefined();

  const carrier: api.SessionCard = {
    key: 'en:carrier', head: 'carrier', lang: 'en', gloss: '载体蛋白', origin: 'imported', mode: 'cloze',
    example: 'Active transport uses a carrier protein across membranes.',
    cloze: { target: 'carrier', hint: '膜上搬运分子' }, distractors: ['channel', 'enzyme', 'lipid'],
    cardVersion: 'deck:d2@1:0', opportunity: '01ARZ3NDEKTSV4RRFFQ69G5FD1',
  };
  const post = mockRecallSession(carrier, day, { kind: 'deck', label: 'bio' });
  await using view = await mountSession('d490-pending', 4);
  expect(view.container.querySelectorAll('.recite-chunk')).toHaveLength(4);
  await tick(240);
  await view.pick('enzyme');
  await view.ready();
  await view.reload('reopen-pending');
  expect(view.find('.recite-reveal')).toBeTruthy();
  expect(view.find('.recite-sentence')?.textContent).toContain(carrier.example);
  await view.click('.recite-reveal .text-button');
  await view.pick('carrier');
  await tick(600);
  await view.ready();
  expect(post).toHaveBeenCalledTimes(1);
  expect(post.mock.calls[0]![0].signal).toMatchObject({ outcome: 'incorrect', hintUsed: false, latencyMs: 240 });

  const speed = physicsCard('speed', '速率大小', 'opp-speed');
  const c1Key = memorizeSessionSnapshotKey(undefined, 'd490-c1');
  await writeGuardedValue(c1Key, serializeSessionSnapshot(savedRequeued), '0');
  vi.spyOn(api, 'fetchMemorizeSession').mockImplementation(async ({ revisit }) => {
    const fresh = { ...physics, cards: [speed] };
    if (!revisit?.length) return fresh;
    vi.stubGlobal('indexedDB', blockedStorage);
    return { ...fresh, revisitCards: [] };
  });
  await using c1 = await mountSession('d490-c1');
  await vi.waitFor(() => expect(c1.find('.recite-definition')?.textContent).toBe(speed.gloss));
});
