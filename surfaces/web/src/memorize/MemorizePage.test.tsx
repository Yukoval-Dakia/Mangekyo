// @vitest-environment happy-dom
import { IDBFactory } from 'fake-indexeddb';
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness';
import { ApiError } from '../api';
import { latestKey } from '../deletion-watermark';
import {
  notifyQueueChanged, readGuardedValue, subscribeQueueChanged, transactStore, withClientLock, writeGuardedValue,
} from '../offline/client-store';
import { reportEncounter } from '../offline/encounter-receipts';
import {
  clozeChunks, clozeHint, clozeMatches, deserializeSessionSnapshot, memorizeSessionSnapshotKey, normalizeAnswer,
  reconcilePendingTask, resolvedCardKind, resolveTask, resumeSession,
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
const snapshotReady = () => act(() => withClientLock(memorizeSessionSnapshotKey(), async () => {}));
const mockRecallSession = (card: api.SessionCard) => {
  vi.spyOn(api, 'fetchMemorizeSession').mockResolvedValue({ cards: [card], day: '2026-01-01', source: { kind: 'today', label: 'test' } });
  return vi.spyOn(api, 'postVocabEncounter').mockResolvedValue({ key: card.key, level: 0, dueDay: '2026-01-01' });
};

it('MAN-484 按完整目标遮住每处答案，保留其余原文和实际词形', () => {
  const card: api.SessionCard = { head: 'take', key: 'take', gloss: 'v. (past participle taken)', lang: 'en', origin: 'imported', mode: 'recognize' };
  const pending = { outcome: 'correct' as const, latencyMs: 125 };
  const progress = new Map([[card.key, { pending, hintUsed: false, requeued: true }]]);
  const session = { progress, index: 0, day: '2026-01-01', done: false, recentAttempts: [] };
  for (const [head, example, masked] of [
    ['ion', 'Diffusion of an ION.', 'Diffusion of an _.'], ['energy', 'Energy, often energy from ATP.', '_, often _ from ATP.'],
    ['take up', 'We take  up, not retake up.', 'We _, not retake up.'], ['能量', '吸收能量，释放能量。', '吸收_，释放_。'],
  ] as const) {
    const current = { ...card, head, example }, { cloze } = resolveTask(current);
    expect(reconcilePendingTask({ ...session, cards: [current] }).progress.get(card.key)?.pending).toBeUndefined();
    expect(cloze?.segments.map(s => s.blank ? '_' : s.text).join('')).toBe(masked);
    expect(cloze?.segments.map(s => s.text).join('')).toBe(example);
  }
  for (const [head, form] of Object.entries({ use: 'used', create: 'CREATES', run: 'running', see: 'seeing', one: 'ONE', on: 'on', go: 'goes' })) {
    const gloss = `v. past part. — Past tense. He ran; she walked.\npp.\ncombining form.\nn., pl. -ies\nart.\nv. tr\nv.\nto have ${form}, ${head}.\nn. (pl. histories — past events)\nOnly runes, Diffusion. — I ran.`;
    const choice = resolveTask({ ...card, head, gloss, example: 'I run but ran.', distractors: ['a', 'b', 'c'] });
    expect(choice).toMatchObject({ mode: 'recognize', gloss: 'to have ____, ____.\nn. (past events)\nOnly runes, Diffusion.', example: [] });
  }
  const gloss = 'n. 缺乏 vitamin C 引起的疾病：it affects the gums.\nn. A deficiency is the cause.\nFeeling very tired.\nNot often found.\nWhat a person lacking vitamin C may develop.';
  expect(resolveTask({ ...card, head: 'scurvy', gloss: `The body took in vitamin C.；${gloss} “He ran; she walked.”`, distractors: ['a'] })).toMatchObject({ mode: 'recognize', gloss });
  const explicit = { ...card, example: 'It took up glucose.', cloze: { target: 'took' } };
  const task = resolveTask({ ...explicit, distractors: ['go', 'eat', 'see'] });
  expect(task.mode).toBe('cloze'); expect(clozeChunks(explicit, task.cloze!)).toContain('took');
  expect(['TOOK', 'take'].map(input => clozeMatches(task.cloze!.target, input))).toEqual([true, false]);
  for (const invalid of [
    { ...card, example: explicit.example }, { ...card, example: 'take, TAKE!' },
    { ...card, cloze: explicit.cloze }, { ...card, distractors: ['go', 'eat', 'see'] },
  ]) {
    expect(resolveTask(invalid).mode).toBe('recall');
    expect(reconcilePendingTask({ ...session, cards: [invalid] }).progress.get(card.key))
      .toEqual({ hintUsed: false, requeued: true });
  }
  expect(reconcilePendingTask({ ...session, cards: [explicit] }).progress.get(card.key)?.pending).toEqual(pending);
});

it('MAN-486 按实际挖空目标挑选线索，显式提示与释义都不能给出答案', () => {
  const target = 'take up', gloss = '吸收'; expect(clozeHint({ gloss }, target)).toBe(gloss);
  for (const hint of [' TAKE-UP! ', 'ＴＡＫＥ UP', 'Plants take  up water.', 'Use take-up here.', 'Use takeup here.', 'Use take™up here.',
    'Use _take-up_ here.', 'Use __take-up here.', 'Use take-up__ here.', '提示_take-up_用法']) {
    const cloze = { target, hint }; expect(clozeHint({ cloze, gloss }, target)).toBe(gloss);
    expect(clozeHint({ cloze, gloss: hint }, target)).toBeFalsy();
  }
  expect(clozeHint({ gloss: '释放能量' }, '能量')).toBeFalsy(); expect(clozeHint({ gloss: '释放能·量' }, '能量')).toBeFalsy();
  expect(clozeHint({ gloss: 'Try take up.' }, 'take-up')).toBeFalsy(); expect(clozeHint({ gloss: 'Use İstanbul here.' }, 'İstanbul')).toBeFalsy();
  for (const safe of ['retake-up', 'take-ups', 'take-up2', 'take-up_next', 'prev__take-up']) expect(clozeHint({ gloss: safe }, target)).toBe(safe);
  expect(clozeHint({ gloss: 'Diffusion' }, 'ion')).toBe('Diffusion');
});

it('MAN-420 / MAN-422 订正与回队只计首答，限流重放和末卡拒绝按各自请求结算', async ({ onTestFinished }) => {
  vi.stubGlobal('indexedDB', new IDBFactory()); vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers().restoreAllMocks().unstubAllGlobals(); });
  const cards = ['alpha', 'beta'].map((head): api.SessionCard => ({
    head, key: head, gloss: head, example: `pick ${head}`, lang: 'en', origin: 'personal', mode: 'cloze',
    cloze: { target: head, hint: `clue-${head.length}` }, distractors: ['go', 'eat', 'see'],
  }));
  vi.spyOn(api, 'fetchMemorizeSession').mockResolvedValue({ cards, day: '2026-01-01', source: { kind: 'today', label: 'test' } });
  const last = Promise.withResolvers<Awaited<ReturnType<typeof api.postVocabEncounter>>>();
  const post = vi.spyOn(api, 'postVocabEncounter').mockRejectedValueOnce(new ApiError(429)).mockReturnValueOnce(last.promise);
  const view = await mountComponent(<MemorizePage search="" />); onTestFinished(() => view.unmount());
  const click = (selector: string) => clickElement(view.container.querySelector(selector)!);
  const pick = (word: string) => clickElement(
    Array.from(view.container.querySelectorAll('.recite-chunk')).find(el => el.textContent === word)!,
  );
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const key = memorizeSessionSnapshotKey(); const ready = () => act(() => withClientLock(key, async () => {}));
  const hint = () => view.container.querySelector('.recite-hint-text')?.textContent;
  await ready(); expect(view.container.innerHTML).not.toContain('clue-5'); await tick(180); await pick('go');
  const judged = await withClientLock(key, () => readGuardedValue(key));
  await view.rerender(<MemorizePage key="resume" search="" />); await ready();
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h' })); });
  expect(hint()).toContain('clue-5'); await click('.recite-reveal .text-button');
  for (let i = 0; i < 2; i++) await click('.recite-main > .text-button');
  await pick('alpha'); expect(post).not.toHaveBeenCalled();
  const changed = vi.fn(); onTestFinished(subscribeQueueChanged(changed)); await tick(600);
  await act(() => vi.waitFor(() => expect(changed).toHaveBeenCalledWith(expect.objectContaining({ status: 'queued' }))));
  await writeGuardedValue(key, judged); await view.rerender(<MemorizePage key="lagging-progress" search="" />); await ready();
  expect(view.container.innerHTML).not.toContain('clue-4'); await click('.recite-hint'); expect(hint()).toContain('clue-4');
  await view.rerender(<MemorizePage key="hinted" search="" />); await ready();
  expect(hint()).toBeUndefined(); await pick('beta'); await tick(600); expect(hint()).toBeUndefined();
  await pick('alpha'); await tick(600);
  expect(post.mock.calls.map(([p]) => p.signal)).toMatchObject([
    { taskMode: 'cloze', outcome: 'incorrect', hintUsed: false, latencyMs: 180 },
    { taskMode: 'cloze', outcome: 'correct', hintUsed: true, latencyMs: 0 },
  ]);
  const statuses = () => Array.from(view.container.querySelectorAll('[data-status]'), el => el.getAttribute('data-status'));
  expect(statuses()).toEqual(['sending', 'queued']); const requestId = post.mock.calls[0]![1]!;
  const rows = await transactStore('outbox', 'readonly', store => store.getAll());
  expect(rows).toMatchObject([{ id: requestId, deletionWatermark: '0', payload: post.mock.calls[0]![0] }]);
  await click('.recite-done .text-button');
  const receipt = { kind: 'replayed', commandKind: 'memorize-encounter', status: 'confirmed', deletionWatermark: '0' };
  await act(async () => notifyQueueChanged({ ...receipt, requestId: 'other-session' })); expect(statuses()).toEqual(['sending', 'queued']);
  await act(async () => {
    await reportEncounter(rows[0], 'confirmed', 'replayed', rows[0].position);
    notifyQueueChanged({ ...receipt, requestId, kind: 'reported', status: 'queued' }); last.reject(new ApiError(422));
  });
  await ready(); expect(statuses()).toEqual(['confirmed', 'failed']);
  expect(view.container.querySelectorAll('.recite-done button')).toHaveLength(1);
  onTestFinished(() => localStorage.removeItem(latestKey));
  localStorage.setItem(latestKey, '1'); await act(async () => { window.dispatchEvent(new Event(latestKey)); });
  expect(statuses()).toEqual(['confirmed', 'failed']);
});

it('MAN-563 填空词块只取同语种获准候选，目标按实际挖空值唯一出现且顺序稳定', () => {
  const card: api.SessionCard = { ...clozeCard, distractors: ['went', 'WENT!', 'glucose', 'up', 'take', 'took', '跑', 'seen', '$x$', 'done', 'went'] };
  const task = resolveTask(card); expect(task.mode).toBe('cloze');
  const chunks = clozeChunks(card, task.cloze!);
  expect(chunks).toContain('took'); expect(chunks.filter(item => clozeMatches('took', item))).toHaveLength(1);
  expect(chunks).toEqual(expect.arrayContaining(['went', 'seen', 'done'])); expect(chunks).toHaveLength(4);
  expect(new Set(chunks.map(normalizeAnswer)).size).toBe(chunks.length);
  expect(clozeChunks(card, task.cloze!)).toEqual(chunks);
  const zh: api.SessionCard = { ...card, head: '能量', key: 'zh:能量', lang: 'zh', example: '细胞吸收能量。', cloze: { target: '能量' },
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
  const fresh = { cards: [freshCard], progress: new Map(), index: 0, done: false, day: '2026-01-01', recentAttempts: [] };
  const same = resumeSession(fresh, { ...saved, cards: [freshCard] });
  expect(same.cards[0]?.distractors).toEqual(['went', 'seen', 'done']);
  expect(same.progress.get(clozeCard.key)).toMatchObject({ hintUsed: true, outcome: 'correct' });
  const revoked = { ...clozeCard, distractors: [] as string[] };
  const denied = resumeSession({ ...fresh, cards: [revoked] }, saved);
  expect(denied.cards[0]?.distractors).toEqual([]); expect(denied.cards[0]?.distractors).not.toContain('revoked');
  expect(denied.progress.size).toBe(0);
});

it('MAN-563 候选足够显示稳定词块并切换键盘，不足退回键盘', async ({ onTestFinished }) => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  const fetchSession = vi.spyOn(api, 'fetchMemorizeSession');
  const session = (card: api.SessionCard) => ({ cards: [card], day: '2026-02-02', source: { kind: 'deck', label: 't' } });
  fetchSession.mockResolvedValue(session({ ...clozeCard, distractors: ['went', 'glucose', 'seen', 'done', 'the'] }));
  const view = await mountComponent(<MemorizePage search="?deck=man563" />); onTestFinished(() => view.unmount());
  const chunkTexts = (root: Element) => Array.from(root.querySelectorAll('.recite-chunk'), el => el.textContent);
  await vi.waitFor(() => expect(chunkTexts(view.container)).toHaveLength(4));
  const firstOrder = chunkTexts(view.container); expect(firstOrder).toEqual(expect.arrayContaining(['took', 'went', 'seen', 'done']));
  expect(firstOrder).not.toContain('glucose'); expect(firstOrder).not.toContain('the');
  await clickElement(view.container.querySelector('.recite-main .text-button')!);
  expect(view.container.querySelector('input[aria-label]')).toBeTruthy();
  expect(view.container.querySelectorAll('.recite-chunk')).toHaveLength(0); await view.unmount();
  const again = await mountComponent(<MemorizePage key="again" search="?deck=man563" />); onTestFinished(() => again.unmount());
  await vi.waitFor(() => expect(chunkTexts(again.container)).toEqual(firstOrder)); await again.unmount();
  fetchSession.mockResolvedValue(session({ ...clozeCard, distractors: ['went', 'glucose', 'took'] }));
  const thin = await mountComponent(<MemorizePage key="thin" search="?deck=man563" />); onTestFinished(() => thin.unmount());
  await vi.waitFor(() => expect(thin.container.querySelector('input[aria-label]')).toBeTruthy());
  expect(thin.container.querySelectorAll('.recite-chunk')).toHaveLength(0);
  expect(Array.from(thin.container.querySelectorAll('.recite-main button'), el => el.textContent)
    .some(text => text?.includes('点选块'))).toBe(false);
});

it('MAN-485 双页同机会先答锁定，旧页迟到成功只收敛不覆盖', async ({ onTestFinished }) => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  onTestFinished(() => { vi.restoreAllMocks().unstubAllGlobals(); });
  const opportunity = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const card: api.SessionCard = { head: 'alpha', key: 'alpha', gloss: '甲', lang: 'zh', origin: 'personal', mode: 'recall', opportunity };
  const post = mockRecallSession(card);
  localStorage.clear(); history.replaceState({}, '');
  const key = memorizeSessionSnapshotKey();
  const answer = async (view: Awaited<ReturnType<typeof mountComponent>>, label: string) => {
    await clickElement(view.container.querySelector('.recite-recall-flip')!);
    const button = Array.from(view.container.querySelectorAll('.recite-recall-actions button')).find(el => el.textContent?.includes(label))!;
    await clickElement(button);
  };
  const a = await mountComponent(<MemorizePage search="" />); await snapshotReady();
  const b = await mountComponent(<MemorizePage search="" />);
  onTestFinished(async () => { await a.unmount(); await b.unmount(); });
  await snapshotReady(); await answer(a, '没想起来'); await snapshotReady();
  expect(post).toHaveBeenCalledTimes(1);
  expect(post.mock.calls[0]![0]).toMatchObject({ opportunity, signal: { outcome: 'incorrect' } });
  await answer(b, '独立想对了'); await snapshotReady(); expect(post).toHaveBeenCalledTimes(1);
  const saved = deserializeSessionSnapshot(await withClientLock(key, () => readGuardedValue(key)));
  expect(saved).toMatchObject({ done: true, reports: [{ id: post.mock.calls[0]![1] }] });
  expect(b.container.innerHTML).toContain('这一组完成了');
});

it('MAN-485 本机存储不可用或读取失败时，recall 在线作答仍正常提交', async ({ onTestFinished }) => {
  onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  const opportunity = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
  const card: api.SessionCard = { head: 'beta', key: 'beta', gloss: '乙', lang: 'zh', origin: 'personal', mode: 'recall', opportunity };
  const post = mockRecallSession(card);
  const cases: Array<[string, unknown]> = [['missing', undefined], ['broken', { open: () => { throw new Error('idb blocked'); } }]];
  for (const [label, idb] of cases) {
    post.mockClear(); localStorage.clear(); history.replaceState({}, '');
    vi.stubGlobal('indexedDB', idb);
    const view = await mountComponent(<MemorizePage key={label} search="" />); await snapshotReady();
    await clickElement(view.container.querySelector('.recite-recall-flip')!);
    await clickElement(view.container.querySelector('.recite-recall-actions .primary-button')!); await snapshotReady();
    await act(() => vi.waitFor(() => {
      expect(post).toHaveBeenCalledTimes(1);
      expect(view.container.querySelector('[data-status]')?.getAttribute('data-status')).toBe('confirmed');
    }));
    expect(post.mock.calls[0]![0]).toMatchObject({ opportunity, signal: { outcome: 'correct', taskMode: 'recall' } });
    expect(history.state?.memorizePage?.ids).toEqual([post.mock.calls[0]![1]]); await view.unmount();
  }
});

it('MAN-620 前后端复用可核卡型，长词问句多行公式不误切问答且导入开关同步对齐', async ({ onTestFinished }) => {
  onTestFinished(() => { vi.restoreAllMocks(); });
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
  const view = await mountComponent(<AnkiImportDialog initialFile={file} onClose={() => {}} onImported={() => {}} />);
  onTestFinished(() => view.unmount());
  await vi.waitFor(() => expect(view.container.querySelector('[data-card-kind]')?.getAttribute('data-card-kind'))
    .toBe('vocab'));
  const toggle = view.container.querySelector('input[role="switch"]')!;
  await clickElement(toggle);
  expect(view.container.querySelector('[data-card-kind]')?.getAttribute('data-card-kind')).toBe('fact');
  await clickElement(view.container.querySelector('.primary-button')!);
  await vi.waitFor(() => expect(commit).toHaveBeenCalledWith(expect.objectContaining({ deckKind: 'qa' })));
});

it('MAN-490 首错继续后刷新与仅巩固剩余恢复本轮巩固卡，绝不重复记账且完成后不复活', async ({ onTestFinished }) => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers().restoreAllMocks().unstubAllGlobals(); });
  localStorage.clear(); history.replaceState({}, '');
  const day = '2026-04-01';
  const makeCard = (head: string, gloss: string, opp: string): api.SessionCard => ({
    key: `en:${head}`, head, lang: 'en', gloss, origin: 'imported', mode: 'recognize',
    deckId: '01ARZ3NDEKTSV4RRFFQ69G5FB1', cardVersion: 'deck:01ARZ3NDEKTSV4RRFFQ69G5FB1@1:0',
    distractors: ['alpha', 'beta', 'gamma'], opportunity: opp,
  });
  const glosses = { force: '作用力', speed: '速率大小', mass: '物体质量' } as const;
  const due = new Map([
    ['en:force', makeCard('force', glosses.force, '01ARZ3NDEKTSV4RRFFQ69G5FC1')],
    ['en:speed', makeCard('speed', glosses.speed, '01ARZ3NDEKTSV4RRFFQ69G5FC2')],
    ['en:mass', makeCard('mass', glosses.mass, '01ARZ3NDEKTSV4RRFFQ69G5FC3')],
  ]);
  const encounters = new Map<string, api.SessionCardEncounter>();
  const post = vi.spyOn(api, 'postVocabEncounter').mockImplementation(async (input, reqId) => {
    due.delete(input.key);
    encounters.set(input.key, {
      day, outcome: input.signal.outcome,
      ...(input.opportunity ? { opportunity: input.opportunity } : {}),
      ...(reqId ? { requestId: reqId } : {}),
    });
    return { key: input.key, level: 0, dueDay: '2026-04-08' };
  });
  const fetchSpy = vi.spyOn(api, 'fetchMemorizeSession').mockImplementation(async ({ revisit }) => ({
    cards: [...due.values()],
    ...(revisit?.length ? {
      revisitCards: revisit.flatMap(k => k === 'en:force' ? [{
        ...makeCard('force', glosses.force, '01ARZ3NDEKTSV4RRFFQ69G5FC9'),
        ...(encounters.get(k) ? { latestEncounter: encounters.get(k)! } : {}),
      }] : []),
    } : {}),
    day, source: { kind: 'deck', label: 'physics' },
  }));
  const key = memorizeSessionSnapshotKey(undefined, 'd490');
  const flush = async () => {
    for (let i = 0; i < 4; i++) await act(() => withClientLock(key, async () => {}));
  };
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const pickChoice = (root: Element, label: string) =>
    clickElement(Array.from(root.querySelectorAll('.recite-choice')).find(el => el.textContent === label)!);
  const view = await mountComponent(<MemorizePage search="?deck=d490" />);
  onTestFinished(() => view.unmount());
  await flush();
  expect(view.container.querySelector('.recite-definition')?.textContent).toBe(glosses.force);
  await pickChoice(view.container, 'alpha');
  await clickElement(view.container.querySelector('.recite-reveal .primary-button')!);
  await flush();
  expect(post).toHaveBeenCalledTimes(1);
  history.replaceState({}, '');
  await view.rerender(<MemorizePage key="reenter-1" search="?deck=d490" />);
  await flush();
  expect(view.container.querySelector('.recite-definition')?.textContent).toBe(glosses.speed);
  expect(fetchSpy.mock.calls.some(([arg]) => arg.revisit?.includes('en:force'))).toBe(true);
  await pickChoice(view.container, 'speed'); await tick(600); await flush();
  expect(view.container.querySelector('.recite-definition')?.textContent).toBe(glosses.mass);
  await pickChoice(view.container, 'mass'); await tick(600); await flush();
  expect(post).toHaveBeenCalledTimes(3);
  await view.rerender(<MemorizePage key="reenter-2-only-revisit" search="?deck=d490" />);
  await flush();
  expect(view.container.querySelector('.recite-definition')?.textContent).toBe(glosses.force);
  await view.rerender(<MemorizePage key="reenter-3-repeat" search="?deck=d490" />);
  await flush();
  expect(view.container.querySelector('.recite-definition')?.textContent).toBe(glosses.force);
  await pickChoice(view.container, 'force'); await tick(600); await flush();
  expect(view.container.querySelector('.recite-done')).toBeTruthy();
  expect(post).toHaveBeenCalledTimes(3);
  history.replaceState({}, '');
  await view.rerender(<MemorizePage key="reenter-4-done" search="?deck=d490" />);
  await flush();
  expect(view.container.querySelector('.recite-done')).toBeTruthy();
  expect(view.container.querySelector('.recite-definition')).toBeNull();
});

it('MAN-490 撤权、换版失配、无法核验与过期缓存均中断旧卡恢复，待继续首答恢复原题语境', async ({ onTestFinished }) => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers().restoreAllMocks().unstubAllGlobals(); });
  localStorage.clear(); history.replaceState({}, '');
  const day = '2026-04-01';
  const oldForce: api.SessionCard = {
    key: 'en:force', head: 'force', lang: 'en', gloss: '力', origin: 'imported', mode: 'recognize',
    deckId: 'd1', cardVersion: 'deck:d1@1:0', distractors: ['a', 'b', 'c'], opportunity: 'opp-0',
  };
  const savedRequeued = {
    cards: [oldForce], index: 0, done: false, day, recentAttempts: [],
    progress: new Map([[oldForce.key, {
      outcome: 'incorrect' as const, hintUsed: false, requeued: true, requestId: 'req-1', firstOpportunity: 'opp-0',
    }]]),
  };
  const emptyFresh = { cards: [], progress: new Map(), index: 0, done: true, day, recentAttempts: [] };
  expect(resumeSession(emptyFresh, savedRequeued, [])).toMatchObject({
    cards: [], done: true, interruption: { kind: 'revoked' },
  });
  expect(resumeSession(emptyFresh, savedRequeued, undefined)).toMatchObject({
    cards: [], done: true, interruption: { kind: 'unverifiable' },
  });
  expect(resumeSession(emptyFresh, savedRequeued, [{
    ...oldForce, cardVersion: 'deck:d1@2:1', opportunity: 'opp-1',
    latestEncounter: { day, outcome: 'incorrect', opportunity: 'opp-0', requestId: 'req-1' },
  }])).toMatchObject({ cards: [], done: true, interruption: { kind: 'mismatch' } });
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
  vi.spyOn(api, 'fetchMemorizeSession').mockResolvedValue({
    cards: [carrier], day, source: { kind: 'deck', label: 'bio' },
  });
  const post = vi.spyOn(api, 'postVocabEncounter').mockResolvedValue({ key: carrier.key, level: 0, dueDay: day });
  const key = memorizeSessionSnapshotKey(undefined, 'd490-pending');
  const flush = async () => {
    for (let i = 0; i < 4; i++) await act(() => withClientLock(key, async () => {}));
  };
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const view = await mountComponent(<MemorizePage search="?deck=d490-pending" />);
  onTestFinished(() => view.unmount());
  const pickChunk = (word: string) =>
    clickElement(Array.from(view.container.querySelectorAll('.recite-chunk')).find(el => el.textContent === word)!);
  await flush();
  expect(view.container.querySelectorAll('.recite-chunk')).toHaveLength(4);
  await tick(240);
  await pickChunk('enzyme');
  await flush();
  await view.rerender(<MemorizePage key="reopen-pending" search="?deck=d490-pending" />);
  await flush();
  expect(view.container.querySelector('.recite-reveal')).toBeTruthy();
  expect(view.container.querySelector('.recite-sentence')?.textContent)
    .toContain('Active transport uses a carrier protein across membranes.');
  await clickElement(view.container.querySelector('.recite-reveal .text-button')!);
  await pickChunk('carrier');
  await tick(600);
  await flush();
  expect(post).toHaveBeenCalledTimes(1);
  expect(post.mock.calls[0]![0].signal).toMatchObject({ outcome: 'incorrect', hintUsed: false, latencyMs: 240 });

  const speed: api.SessionCard = {
    key: 'en:speed', head: 'speed', lang: 'en', gloss: '速率大小', origin: 'imported', mode: 'recognize',
    deckId: 'd1', cardVersion: 'deck:d1@1:0', distractors: ['a', 'b', 'c'], opportunity: 'opp-speed',
  };
  const c1Key = memorizeSessionSnapshotKey(undefined, 'd490-c1');
  await writeGuardedValue(c1Key, {
    cards: [oldForce], index: 0, done: false, day, recentAttempts: [],
    progress: [[oldForce.key, {
      outcome: 'incorrect', hintUsed: false, requeued: true, requestId: 'req-1', firstOpportunity: 'opp-0',
    }]],
  }, '0');
  vi.spyOn(api, 'fetchMemorizeSession').mockImplementation(async ({ revisit }) => {
    if (revisit?.length) {
      vi.stubGlobal('indexedDB', { open: () => { throw new Error('idb failed on refetch'); } });
      return { cards: [speed], revisitCards: [], day, source: { kind: 'deck', label: 'physics' } };
    }
    return { cards: [speed], day, source: { kind: 'deck', label: 'physics' } };
  });
  const c1View = await mountComponent(<MemorizePage key="c1-refetch-noidb" search="?deck=d490-c1" />);
  onTestFinished(() => c1View.unmount());
  await vi.waitFor(() => {
    expect(c1View.container.querySelector('.recite-definition')?.textContent).toBe('速率大小');
  });
});
