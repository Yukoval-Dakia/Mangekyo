// @vitest-environment happy-dom
import { act, createElement, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, scoped, setInputValue } from './__tests__/dom-harness.ts';
import { notifyAccessChange, subscribeDeletionWatermark } from './deletion-watermark';
import { ClassroomPrint } from './classroom-print';
import { ClassroomHandoutPane } from './ClassroomHandoutPane';
import type { Classroom } from './classroom-contract';
import { Organizer } from './organizer';
import { useClassroomPreparations } from './classroom-preparations';
import { ClassroomStart, type ClassroomSubmission } from './classroom-start';
import { MaterialOriginal } from './intake';
import { IntakeLearningConsent } from './IntakeLearningConsent.tsx';
import { EraseOriginal, ErasureProgress } from './erasure.tsx';
import { CompanionCorePane, CompanionLensSlot } from './shell/DeskLens.tsx';
import { useCuriosityHandoff } from './shell/curiosity-handoff';
import { CuriosityEcho, exploreCuriosity, SaveCuriosity } from './CuriosityEcho';
import { reconcilePocketCard } from './today-v2/ExamTaperCard';
import StudioCritiqueSurface from './studio-critique/StudioCritiqueSurface';
import { QuestionBankTab } from './materials-v2/QuestionBankTab';
import { ExamMinefieldPanel } from './textbook/ExamMinefieldPanel';
import { UnifiedCaptureSheet, type UnifiedCaptureResult } from './ui/UnifiedCaptureSheet.tsx';
import type { Settings, StudyAttachment } from './api.ts';

const MATERIAL = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const json = (body: unknown, status = 200, headers: Record<string, string> = { 'Content-Type': 'application/json' }) =>
  new Response(JSON.stringify(body), { status, headers }); const settings = {
  activeProviderId: 'p1', accountRevision: '00000000-0000-4000-8000-000000000001', protocol: 'openai',
  baseUrl: 'http://127.0.0.1:11434/v1', model: 'm', reasoningEffort: 'low',
  providers: [{ id: 'p1', label: '本机模型', protocol: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', model: 'm',
    reasoningEffort: 'low', hasKey: true, accountRevision: '00000000-0000-4000-8000-000000000001' }],
  mcpServers: [{ id: 'tools', label: '学习工具', url: 'https://tools.example/mcp', allowedTools: ['search'], enabled: true,
    hasToken: true }],
  hasExaKey: false, allowSearch: false,
} as unknown as Settings;
const fetchLog: { url: string; init?: RequestInit | undefined }[] = [];
let reply: (url: string, init: RequestInit | undefined) => Response | Promise<Response> =
  () => json({ error: 'unhandled in test' }, 503);
beforeEach(() => {
  localStorage.clear(); sessionStorage.clear(); fetchLog.length = 0;
  vi.stubGlobal('EventSource', class { constructor(public url: string) {} addEventListener() {}
    removeEventListener() {} close() {} }); vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    fetchLog.push({ url, init }); return reply(url, init);
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const q = (id: string, choices: string[], more = {}) => ({
  id, title: id, kind: 'question', status: 'presented', questionRef: { id: MATERIAL, rev: 1, source: 'inline' },
  snapshot: { kind: 'choice', prompt: 'p', choices }, ...more });
const lesson = (blocks: object[], status: Classroom['status'] = 'active') => ({
  id: MATERIAL, rev: 1, topic: 't', minutes: 5, status, sessionId: MATERIAL,
  steps: [], activeStepId: null, handout: { version: 2, rev: 1, blocks } }) as unknown as Classroom;
const pane = (room: Classroom, u: (next: Classroom) => void = vi.fn()) => <ClassroomHandoutPane room={room}
  focusedBlockId={null} onFocusBlock={vi.fn()} onRoomUpdated={u} onArchive={async () => false} archiving={false} />;

it.each(['active', 'archived'])('MAN-479 %s 复核撤下打印树，迟到的读取和 PDF 均失效', async status => {
  const session = { id: 's', turns: [] };
  const classroom = { id: MATERIAL, topic: 'private479', status, sessionId: session.id, steps: [{ id: 'a', status: 'presented', title: 'alpha' }] };
  const pdf = Promise.withResolvers<Response>(), late = Promise.withResolvers<Response>();
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const ok = () => json({ classroom, session }); reply = url => url.endsWith('/export-pdf') ? pdf.promise : ok();
  const view = await mountComponent(<ClassroomPrint id={MATERIAL} />);
  const paper = () => view.container.querySelector('.print-paper');
  const actions = () => view.container.querySelectorAll('.classroom-print-actions button:not(:disabled)');
  try {
    expect(paper()?.textContent).toContain(classroom.topic); await clickElement(actions()[0]!);
    reply = () => late.promise; await act(() => { window.dispatchEvent(new Event('focus')); });
    expect(paper()).toBeNull(); expect(actions()).toHaveLength(0);
    for (const code of [404, 403, 503]) {
      reply = () => json({}, code); await act(notifyAccessChange);
      expect(view.container.textContent).not.toContain(classroom.topic); expect(actions()).toHaveLength(0);
    }
    await act(async () => { late.resolve(ok()); pdf.resolve(new Response('pdf')); });
    expect(download).not.toHaveBeenCalled(); expect(paper()).toBeNull();
    reply = ok; await clickElement(view.container.querySelector('.m3-banner-actions button')!);
    expect(actions()).toHaveLength(2);
  } finally { await view.unmount(); }
});

it('MAN-672 跳过随堂题后保留题面并撤下作答与提交控件', async () => {
  const lesson = (status: 'unpresented' | 'skipped'): Classroom => ({
    id: MATERIAL, rev: 1, topic: 't', minutes: 5, status: 'active', sessionId: MATERIAL, steps: [], activeStepId: null,
    handout: { version: 2, rev: 1, blocks: [{
      id: 'q', title: 'q', kind: 'question', status, questionRef: { id: MATERIAL, rev: 1, source: 'inline' },
      snapshot: { kind: 'choice', prompt: '1+1', choices: ['1', '2'] },
    }] },
  });
  function Lesson() {
    const [room, setRoom] = useState(lesson('unpresented'));
    return <ClassroomHandoutPane room={room} focusedBlockId={null} onFocusBlock={vi.fn()} onRoomUpdated={setRoom}
      onArchive={async () => false} archiving={false} />;
  }
  reply = () => json({ ...lesson('skipped'), changedBlockIds: ['q'] });
  await using view = scoped(await mountComponent(<Lesson />));
  const body = () => view.container.querySelector('.classroom-question-block')!;
  expect(body().querySelectorAll('input[type=radio], button')).toHaveLength(3);
  await clickElement(view.container.querySelector('.classroom-block-actions button:last-child')!);
  expect(body().closest('[data-status]')?.getAttribute('data-status')).toBe('skipped');
  expect(body().querySelector('.classroom-question-stem')?.textContent).toContain('1+1');
  expect(body().querySelector('button, textarea, input, [role=radiogroup]')).toBeNull();
  expect(body().querySelector('[role=status]')).not.toBeNull();
});

it('MAN-503 原生同组单选按索引区分同文项，首未选、题组独立且不自动交卷', async () => {
  const blocks = [q('q1', ['同文', '同文']), q('q2', ['A. 甲', 'B、乙'])];
  await using view = scoped(await mountComponent(pane(lesson(blocks))));
  const groups = [...view.container.querySelectorAll('[role=radiogroup][aria-label="题目选项"]')];
  const radios = (i: number) => [...groups[i]!.querySelectorAll<HTMLInputElement>('input[type=radio]')];
  const submit = (i: number) => groups[i]!.parentElement!.querySelector<HTMLButtonElement>('button')!;
  expect([...groups[1]!.querySelectorAll('label')].map(l => l.textContent)).toEqual(['A. 甲', 'B. 乙']);
  expect(radios(0).map(r => r.checked)).toEqual([false, false]); expect(submit(0).disabled).toBe(true);
  await clickElement(radios(0)[1]!); expect(radios(0).map(r => r.checked)).toEqual([false, true]);
  expect([...groups[0]!.querySelectorAll('[data-selected]')].map(l => l.textContent)).toEqual(['B. 同文']);
  expect(radios(1).some(r => r.checked)).toBe(false); expect(fetchLog.some(c => c.url.includes('/submit'))).toBe(false);
  await clickElement(radios(0)[0]!); expect(radios(0).map(r => r.checked)).toEqual([true, false]);
});

it('MAN-503 提交只发选项原答，提交后与归档态对照编号原文，旧歧义题不猜编号', async () => {
  const done = (answer: string, expected: string, choices = ['1', '2']) => lesson([q('q', choices, {
    status: 'answered', answerState: { answer, expected } })]);
  function Lesson() {
    const [room, setRoom] = useState(lesson([q('q', ['1', '2'])]));
    return pane(room, setRoom);
  }
  const pending = Promise.withResolvers<Response>();
  await using view = scoped(await mountComponent(<Lesson />));
  const radios = [...view.container.querySelectorAll<HTMLInputElement>('input[type=radio]')];
  const submit = view.container.querySelector<HTMLButtonElement>('.classroom-question-submit-row button')!;
  expect(view.container.textContent).not.toContain('参考答案'); expect(submit.disabled).toBe(true);
  await clickElement(radios[1]!); reply = () => pending.promise; await clickElement(submit); await flushMicrotasks();
  expect(fetchLog.at(-1)?.url).toBe(`/api/classrooms/${MATERIAL}/blocks/q/submit`);
  expect(JSON.parse(String(fetchLog.at(-1)?.init?.body))).toMatchObject({ answer: '2' });
  await clickElement(radios[0]!); expect(radios.map(r => r.checked)).toEqual([false, true]);
  await act(async () => pending.resolve(json({ classroom: done('2', '1') }))); await flushMicrotasks();
  expect(view.container.textContent).toMatch(/你的作答：B\. 2[\s\S]*参考答案：A\. 1/);
  await using old = scoped(await mountComponent(pane({ ...done('1', '1', ['1', '1']), status: 'archived' })));
  expect(old.container.textContent).toContain('你的作答：1'); expect(old.container.textContent).not.toContain('A. 1');
});

it('MAN-456 首段只展示本课精确匹配的错因，换课和撤权后不复用旧结果', async () => {
  const other = MATERIAL.slice(0, -1) + 'X'; const pattern = (conceptId: string, formatted: string) => ({
    conceptId, conceptTitle: 'alpha', anchor: { formatted }, competition: { loadStatus: 'unknown' },
  });
  const hit = pattern(MATERIAL, 'target456'), miss = pattern(other, 'other456');
  const pane = (id: string, conceptId?: string) => <ClassroomHandoutPane
    room={{ id, rev: 1, topic: 'alpha', minutes: 5, status: 'active', sessionId: id, steps: [], activeStepId: null,
      handout: { version: 2, rev: 1, blocks: [{ id: 'b', title: 'alpha', kind: 'explanation',
        markdown: 'body', status: 'presented', ...(conceptId && { conceptId }) }] } }}
    focusedBlockId={null} onFocusBlock={vi.fn()} onRoomUpdated={vi.fn()}
    onArchive={async () => false} archiving={false} />;
  const patterns = [miss, hit]; reply = url => url.includes('/fault-patterns') ? json({ patterns }) : json({});
  await using view = scoped(await mountComponent(pane(MATERIAL)));
  const card = () => view.container.querySelector('.classroom-block-anchor');
  expect(card()).toBeNull(); expect(fetchLog.some(call => call.url.includes('/fault-patterns'))).toBe(false);
  await view.rerender(pane(MATERIAL, MATERIAL));
  expect(fetchLog.some(call => call.url.endsWith(`/fault-patterns?conceptId=${MATERIAL}`))).toBe(true);
  expect(card()?.querySelector('.wbv2-inhibition-text')?.textContent).toBe(hit.anchor.formatted);
  patterns.reverse(); await act(notifyAccessChange); expect(card()?.textContent).toContain(hit.anchor.formatted);
  const late = Promise.withResolvers<Response>(); reply = () => late.promise; await act(notifyAccessChange);
  expect(card()).toBeNull();
  reply = () => json({ patterns: [miss] }); await view.rerender(pane(other, MATERIAL));
  expect(card()).toBeNull(); await act(async () => late.resolve(json({ patterns }))); expect(card()).toBeNull();
});

function Route({ rev }: { rev: number }) {
  const preparations = useClassroomPreparations();
  const submission = useState<ClassroomSubmission>();
  const search = rev ? `?record=page&id=${MATERIAL}&rev=${rev}` : '';
  return rev < 0 ? null : <ClassroomStart preparations={preparations} settings={settings}
    search={search} submission={submission} />;
}
const start = (rev = 0) => <Route rev={rev} />;
const input = () => document.querySelector<HTMLTextAreaElement>('.classroom-modal-input')!;
const click = (selector: string) => clickElement(document.querySelector(selector)!);

it('MAN-425 没有推荐排队时跟踪同名两课，断流回读、逆序完成只更新所属课堂', async () => {
  const events = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()];
  const rooms = [MATERIAL, MATERIAL.slice(0, -1) + 'X'].map((id, i) => ({
    id, topic: 'alpha', minutes: i ? 35 : 20, handoutReady: !!i, handoutDegraded: !i,
  }));
  const active: typeof rooms = [];
  const jobs: { id: string; requestId: string; input: unknown; kind: string; status: string }[] = [];
  reply = (url, init) => {
    if (url.endsWith('/classrooms/prep')) {
      const input = JSON.parse(String(init?.body));
      jobs.push({ input, requestId: input.requestId, kind: 'classroom_prep', id: 'job_' + crypto.randomUUID(), status: 'running' });
      return jobs.length === 1 ? events[0]!.promise.then(() => json({}, 503)) : json({ mode: 'queued', job: jobs[1] }, 202);
    }
    if (url.endsWith('/classrooms/prep/' + jobs[0]?.requestId)) return json({ jobId: jobs[0]?.id });
    if (url.includes('/events?')) return events[jobs.findIndex(job => url.includes(job.id))]!.promise;
    if (url.endsWith('/jobs/' + jobs[0]?.id)) return json({
      job: active.length === 2 ? { status: 'done', result: rooms[0] } : jobs[0] });
    if (url.endsWith('/classrooms?status=active')) return json({ items: active });
    return json(url.endsWith('/review') ? [] : { items: [], templates: [{ templateId: 'predict_counterexample_check', version: 2 }] });
  };
  await using view = scoped(await mountComponent(start(1))); const prepare = () => click('.classroom-modal-foot button[type=button]');
  const link = () => document.querySelector('.classroom-modal-form .classroom-prep-receipt a')?.getAttribute('href');
  await setInputValue(input(), 'alpha'); await prepare();
  expect(document.querySelector('.classroom-prep-receipt button:not(:disabled)')).not.toBeNull();
  await click('.classroom-prep-receipt button'); await click('.classroom-modal-presets [role=radiogroup]:last-child button:last-child');
  expect(document.querySelector('.classroom-modal-form .classroom-prep-receipt')).toBeNull();
  await prepare(); active.push(rooms[1]!);
  await act(async () => events[1]!.resolve(new Response('event: done\ndata: ' + JSON.stringify(rooms[1]) + '\n\n')));
  expect(link()).toBe('/classroom/' + rooms[1]!.id);
  expect(fetchLog.filter(r => r.url.endsWith('/classrooms?status=active'))).toHaveLength(2);
  await view.rerender(<></>); await view.rerender(start());
  await click('.classroom-prep-receipt button:not(:disabled)'); await view.rerender(start(1));
  expect(document.querySelector('.classroom-modal-foot button:not(:disabled)')).toBeNull();
  await view.rerender(start(2)); expect(link()).toBeUndefined(); active.push(rooms[0]!);
  await act(async () => events[0]!.resolve(json({}, 503)));
  expect(view.container.querySelectorAll('.classroom-ready-card')).toHaveLength(2); expect(link()).toBeUndefined();
  await view.rerender(start(1)); expect(link()).toBe('/classroom/' + MATERIAL);
  expect(fetchLog.filter(r => r.url.includes('/events?after='))).toHaveLength(2); expect(jobs).toHaveLength(2);
  expect(jobs[0]?.input).toMatchObject({
    currentObject: { kind: 'page', id: MATERIAL, rev: 1 }, route: { accountRevision: settings.accountRevision },
    studyMethodTemplateId: 'predict_counterexample_check', studyMethodTemplateVersion: 2,
  });
});

it('MAN-423 换版、解除与返回只允许重试当前选择的未确认请求', async () => {
  const writes: Record<string, unknown>[] = [], late = Promise.withResolvers<Response>();
  reply = (url, init) => {
    if (url.endsWith('/api/classrooms') && init?.method === 'POST') {
      writes.push(JSON.parse(String(init.body)));
      return writes.length === 5 ? late.promise : json({}, writes.length === 4 ? 503 : 404);
    }
    if (url.includes('/bus/query?')) return json({ items: [{ kind: 'note', id: MATERIAL, recordKind: 'page', rev: 3, title: 'gamma' }] });
    return json(url.endsWith('/review') ? [] : { items: [], templates: [{ templateId: 'predict_counterexample_check', version: 2 }] });
  };
  await using view = scoped(await mountComponent(start(1)));
  const submit = () => act(async () => { input().form!.requestSubmit(); });
  await setInputValue(input(), 'alpha'); await submit();
  expect(writes[0]?.currentObject).toEqual({ kind: 'page', id: MATERIAL, rev: 1 });
  await setInputValue(input(), 'beta'); await view.rerender(start(2)); await submit();
  expect(writes[1]).toMatchObject({ topic: 'beta', currentObject: { id: MATERIAL, rev: 2 } });
  await view.rerender(start()); await submit(); expect(writes[2]?.topic).toBe('beta');
  expect(writes[2]).not.toHaveProperty('currentObject'); expect(writes[2]?.requestId).not.toBe(writes[1]?.requestId);
  await click('.sop-trigger'); await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  await click('.sop-row'); await click('.sop-footer-actions button:last-child'); await submit();
  expect(writes[3]?.currentObject).toEqual({ kind: 'page', id: MATERIAL, rev: 3 });
  await view.rerender(start(-1)); await view.rerender(start(1)); await submit();
  expect(writes).toHaveLength(4); await view.rerender(start());
  expect(document.querySelector('.sop-chip-title')?.textContent).toBe('gamma');
  await submit(); expect(writes[4]).toEqual(writes[3]);
  await view.rerender(start(2)); await act(async () => late.resolve(json({ id: MATERIAL }, 202)));
  await click('.classroom-modal-form .m3-banner-actions button'); await submit();
  expect(writes).toHaveLength(5); await setInputValue(input(), 'delta'); await submit();
  expect(writes[5]).toMatchObject({ topic: 'delta', currentObject: { rev: 2 } });
});

it('MAN-408 封存件重试取消后重新核对接收方，不沿用上次勾选', async () => {
  const onConfirm = vi.fn(); const material = { title: '【考后封存】卷', materialRev: 2,
    original: { name: 'scan.png', mediaType: 'image/png', size: 45, sha256: 'a'.repeat(64) } }; let token = 'A'.repeat(26);
  reply = () => json({ visionOcr: true, visionRecipient: 'test', visionConsent: token });
  const consent = createElement(IntakeLearningConsent, { material, busy: false, retry: true, page: 1, onConfirm });
  await using view = scoped(await mountComponent(consent)); const open = async () => {
    await clickElement(view.container.querySelector('button')!); await flushMicrotasks(8);
    const form = document.querySelector('.intake-consent')!;
    expect(form.querySelector<HTMLButtonElement>('.primary-button')!.disabled).toBe(true);
    await clickElement(form.querySelector('input')!); return form;
  };
  await clickElement((await open()).querySelector('.text-button')!); expect(onConfirm).not.toHaveBeenCalled();
  token = 'B'.repeat(26); await clickElement((await open()).querySelector('.primary-button')!);
  expect(onConfirm).toHaveBeenCalledExactlyOnceWith(token);
});

const intakeReplies = (): void => {
  reply = (url, init) => {
    if (url.endsWith('/api/lifecycle')) return json({ watermark: '0', tombstones: [] },
      200, { 'Content-Type': 'application/json', 'X-Deletion-Watermark': '0' });
    if (url.endsWith('/api/intake')) {
      const purposePreset = String((init?.body as FormData).get('purposePreset')); const receipt = purposePreset === 'ephemeral_24h'
        ? { purposePreset, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shredded: true, text: '本机识别出的临时文字' }
        : { id: MATERIAL, examReturn: (init?.body as FormData).get('intent') === 'exam-return' || undefined,
          title: '课后速记', fullText: '这道题我卡在哪一步？', revision: 1, purposePreset, pageCount: 1,
          teaching: false, extraction: { status: 'ok', method: 'utf8' }, original: { mediaType: 'text/plain' } };
      return json(receipt, 201, { 'Content-Type': 'application/json', 'X-Deletion-Watermark': '0' });
    }
    return json({ error: 'unhandled in test' }, 503);
  };
};

it('MAN-417 解封冲突重读父子、保留提示，过期或错件的回读不能恢复追加操作', async () => {
  const changed = vi.fn(); const original = { id: MATERIAL, title: '【考后封存】fixture', revision: 1, materialRev: 1, teaching: false,
    needsVision: false, purposePreset: 'save_only', original: { mediaType: 'image/png', size: 23, name: 'test.png' },
    text: 'abc', extraction: { status: 'ok', method: 'utf8', warnings: [] } };
  const enabled = { ...original, revision: 3, materialRev: 2, teaching: true, purposePreset: 'learning', backgroundResearch: 'allowed' };
  let current = original; reply = url => json(url.endsWith(MATERIAL) ? current : {}, url.endsWith('/enable-learning') ? 409 : 200);
  await using view = scoped(await mountComponent(<MaterialOriginal id={MATERIAL} changed={changed} previewText="abc" />));
  const append = () => view.container.querySelector<HTMLButtonElement>('.intake-page-meta button');
  await clickElement(view.container.querySelector('.intake-retry-vision button')!); current = enabled;
  await clickElement(document.querySelector('.intake-consent .primary-button')!);
  expect(changed).toHaveBeenCalledTimes(2); expect(document.querySelector('.intake-consent')).toBeNull();
  expect(view.container.querySelector('[role="alert"]')).toBeTruthy();
  expect(view.container.querySelector<HTMLInputElement>('.intake-research input')?.checked).toBe(true);
  for (current of [{ ...enabled, id: 'other' }, { ...enabled, materialRev: 1 }, original, enabled]) {
    await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: 'mangekyo:access-changed' })); });
    expect(append()?.disabled).toBe(current !== enabled);
  }
  expect(fetchLog.filter(r => r.url.endsWith('/enable-learning'))).toHaveLength(1);
  await clickElement(view.container.querySelector('.intake-correction-toggle')!); const draft = view.container.querySelector('textarea')!;
  await setInputValue(draft, 'local-draft'); current = { ...enabled, revision: 4, text: 'other-edit' };
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  const save = view.container.querySelector<HTMLButtonElement>('.intake-correction .primary-button')!;
  expect(save.disabled).toBe(true); await clickElement(view.container.querySelector('.intake-correction [role="alert"] button')!);
  expect(fetchLog.some(r => r.url.endsWith('/correction'))).toBe(false); await clickElement(save);
  const posts = fetchLog.filter(r => r.url.endsWith('/correction'));
  expect(posts.map(r => JSON.parse(String(r.init?.body)))).toMatchObject([{ expectedRev: 4, text: 'local-draft' }]);
  const picker = view.container.querySelector<HTMLInputElement>('.intake-page-meta input')!;
  Object.defineProperty(picker, 'files', { value: [new File(['a'], 'x.png')] }); await act(async () => {
    window.dispatchEvent(new Event('focus')); picker.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(fetchLog.some(r => r.url.endsWith('/pages'))).toBe(false);
  expect(view.container.querySelector('.intake-page-meta [role="status"]')).toBeTruthy();
  reply = () => json({}, 404); await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(view.container.querySelector('a[download]')).toBeNull(); expect(view.container.querySelector('[role="status"] button')).toBeTruthy();
});

it('MAN-406/464 批注冲突核对独立版本，成功才通知授权订阅者，不触发删除水位', async () => {
  let item = { sourceId: MATERIAL, annotationId: 'private-note', ref: 'source', kind: 'note', quote: 'fixture', factRev: 1, teaching: true };
  let status = 409;
  const late = Promise.withResolvers<Response>();
  let read = () => Promise.resolve(json({ sourceId: MATERIAL, items: [item] })); reply = (url, init) => {
    if (url.endsWith('/materials/' + MATERIAL)) return json({ id: MATERIAL, title: 'sample', revision: 1, teaching: true, text: 'abc',
      fullText: 'abc', original: { mediaType: 'text/plain' }, extraction: { status: 'ok', method: 'utf8', warnings: [] } });
    if (url.includes('/bus/annotations?')) return read();
    return json({ rev: item.factRev }, init?.method === 'PUT' || init?.method === 'POST' ? status : 200);
  };
  const view = await mountComponent(<MaterialOriginal id={MATERIAL} />);
  const access = vi.fn(), deletion = vi.fn();
  const off = subscribeDeletionWatermark(access, true), offDeletion = subscribeDeletionWatermark(deletion);
  try {
    const list = () => view.container.querySelector('.intake-annotation-list');
    if (!list()) await clickElement([...view.container.querySelectorAll('.intake-details button')].at(-1)!);
    const toggle = () => clickElement(list()!.querySelector('.text-button')!);
    const alert = () => view.container.querySelector('.intake-annotations [role="alert"]');
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    await act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(list()).toBeNull(); hidden.mockReturnValue(false); item = { ...item, factRev: 2, teaching: false };
    await act(() => { window.dispatchEvent(new Event('focus')); }); item = { ...item, factRev: 3, teaching: true };
    await toggle(); expect(alert()).toBeTruthy(); expect(access).not.toHaveBeenCalled();
    status = 200; item = { ...item, factRev: 4, teaching: false }; await toggle();
    expect(fetchLog.filter(r => r.init?.method === 'PUT').map(r => JSON.parse(String(r.init?.body)))).toEqual([
      { expectedRev: 2, enabled: true }, { expectedRev: 3, enabled: false },
    ]);
    expect(access).toHaveBeenCalledTimes(1); const token = localStorage.getItem('mangekyo:access-changed');
    expect(token).toBeTruthy(); expect(token).not.toContain(item.annotationId); expect(alert()).toBeNull();
    status = 503; await clickElement(list()!.querySelector('.intake-annotation-delete')!);
    expect(alert()).toBeTruthy(); expect(access).toHaveBeenCalledTimes(1);
    const old = await read(); read = () => late.promise;
    await act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'mangekyo:access-changed' })); });
    expect(access).toHaveBeenCalledTimes(2); expect(list()).toBeNull();
    read = () => Promise.resolve(json({ hidden: true })); await act(() => { window.dispatchEvent(new Event('focus')); });
    await act(async () => late.resolve(old)); expect(list()).toBeNull();
    read = () => Promise.resolve(json({ sourceId: MATERIAL, items: [item] }));
    await clickElement(view.container.querySelector('.intake-annotations button')!);
    status = 200; read = () => Promise.resolve(json({ sourceId: MATERIAL, items: [] }));
    await clickElement(list()!.querySelector('.intake-annotation-delete')!); expect(list()).toBeNull();
    expect(access).toHaveBeenCalledTimes(3); expect(localStorage.getItem('mangekyo:access-changed')).not.toBe(token);
    expect(deletion).not.toHaveBeenCalled();
  } finally { off(); offDeletion(); await view.unmount(); }
});

async function mountCapture() {
  intakeReplies(); const saved: UnifiedCaptureResult[] = [];
  const view = await mountComponent(createElement(UnifiedCaptureSheet,
    { embedded: true, draftKey: 'test:man116', onSaved: r => saved.push(r) }));
  return { ...scoped(view), saved };
}

it('MAN-407 封存只为明确选中的这一份登记返卷', async () => {
  await using view = await mountCapture(); const root = view.container;
  await clickElement(root.querySelector('.m3-capture-slot1 button.m3-chip[aria-pressed]')!);
  for (const paper of [false, true, false]) {
    await setInputValue(root.querySelector('textarea')!, '同一个标题');
    if (paper) await clickElement(root.querySelector('input[name="examReturn"]')!);
    await clickElement(root.querySelector('button[type="submit"]')!); await flushMicrotasks(12);
  }
  expect(view.saved.map(s => [s.metadata?.purposePreset, s.metadata?.examReturn])).toEqual([
    ['save_only', undefined], ['save_only', true], ['save_only', undefined],
  ]);
});

const capsule = (root: ParentNode) => root.querySelector<HTMLElement>('.purpose-capsule');
const trigger = (root: ParentNode) => root.querySelector<HTMLButtonElement>('.purpose-capsule-trigger');
const menuItems = (root: ParentNode) => [...root.querySelectorAll<HTMLButtonElement>('.purpose-capsule-menu [role="menuitemradio"]')];
async function choose(root: ParentNode, label: string): Promise<void> {
  await clickElement(trigger(root)!);
  const item = menuItems(root).find(btn => btn.textContent?.includes(label));
  expect(item, `menu item ${label}`).toBeTruthy(); await clickElement(item!);
}
const sessionReceipt = (status = 'ready', currentTurnId: string | null = 't') => json({
  id: MATERIAL, caseId: 'companion', status, currentTurnId, turns: [], privacyProfile: 'turn_only',
}, 202);

describe('MAN-116 四档用途「现场物理隐喻胶囊」', () => {
  it.each([['只我自己存着', 'save_only'], ['交给教研团一起学', 'learning']])('交入：%s 以实际用途提交，不显示临时标记', async (label, purpose) => {
    await using view = await mountCapture();
    if (purpose !== 'save_only') await choose(view.container, label);
    await setInputValue(view.container.querySelector('textarea')!, '速记');
    await clickElement(view.container.querySelector('button[type="submit"]')!); await flushMicrotasks(12);
    expect(view.saved.at(-1)?.metadata?.purposePreset).toBe(purpose);
    expect(view.container.querySelector('[data-purpose-mode]')).toBeNull();
  });

  it('交入：切至阅后即焚清除本机草稿，后续编辑只存在内存中', async () => {
    await using view = await mountCapture(); const textarea = view.container.querySelector('textarea')!;
    await setInputValue(textarea, '普通草稿'); expect(localStorage.getItem('mangekyo:test:man116')).toBe('普通草稿');
    await choose(view.container, '阅后即焚'); expect(textarea.value).toBe('普通草稿');
    expect(localStorage.getItem('mangekyo:test:man116')).toBeNull();
    await setInputValue(textarea, '临时文字'); expect(localStorage.getItem('mangekyo:test:man116')).toBeNull();
  });

  it.each([
    ['只聊这一轮', 'turn_only', '「仅本轮 · 不入记忆」'],
    ['阅后即焚（≤24h）', 'ephemeral_24h', '「临时便笺 · 用完即焚」'],
  ])('交入：切到 %s 激活虚线纸笺态与轻标，并按 %s 真实提交', async (label, purpose, ribbon) => {
    await using view = await mountCapture(); await setInputValue(view.container.querySelector('textarea')!, '这是课后速记');
    await choose(view.container, label); expect(view.container.querySelector('form')!.getAttribute('data-purpose-mode')).toBe(purpose);
    expect(capsule(view.container)!.textContent).toContain(ribbon);
    await clickElement(view.container.querySelector<HTMLButtonElement>('button[type="submit"]')!); await flushMicrotasks(12);
    const posted = fetchLog.find(call => call.url.endsWith('/api/intake'));
    expect(posted).toBeTruthy(); expect(String((posted!.init!.body as FormData).get('purposePreset'))).toBe(purpose);
    expect(view.saved.at(-1)).toMatchObject(purpose === 'ephemeral_24h'
      ? { temporary: { purposePreset: 'ephemeral_24h', shredded: true } } : { metadata: { purposePreset: 'turn_only' } });
  });

  const fire = (type: 'scroll' | 'resize') => act(async () => { window.dispatchEvent(new Event(type)); });
  it('同伴：默认 save_only；只聊这一轮激活虚线态并以 mcpGrants=[] 真实发送', async () => {
    intakeReplies();
    const intake = reply, posted: Record<string, unknown>[] = [];
    reply = (url, init) => {
      if (url.endsWith('/api/sessions')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>; posted.push(body);
        return json({ id: '01ARZ3NDEKTSV4RRFFQ69G5FAX', caseId: 'companion', status: 'pending',
          currentTurnId: null, turns: [], privacyProfile: 'turn_only' }, 202);
      }
      return intake(url, init);
    };
    await using view = scoped(await mountComponent(createElement(CompanionCorePane, { mode: 'page', settings })));
    const form = () => view.container.querySelector('form')!;
    expect(trigger(view.container)!.textContent).toContain('只我自己存着'); expect(form().getAttribute('data-purpose-mode')).toBeNull();
    await setInputValue(view.container.querySelector('textarea')!, '这道题我卡在哪一步？'); await fire('scroll');
    expect(form().querySelector('.m3-jump-latest')).toBeNull(); expect(posted).toHaveLength(0);
    await clickElement(trigger(view.container)!);
    const ephemeral = menuItems(view.container).find(b => b.textContent?.includes('阅后即焚'))!;
    expect(ephemeral.getAttribute('aria-disabled')).toBe('true'); expect(ephemeral.textContent).toContain('同伴对话暂不支持阅后即焚');
    await clickElement(ephemeral); expect(trigger(view.container)!.textContent).toContain('只我自己存着');
    await clickElement(trigger(view.container)!);
    await clickElement(menuItems(view.container).find(b => b.textContent?.includes('只聊这一轮'))!);
    expect(form().getAttribute('data-purpose-mode')).toBe('turn_only');
    expect(capsule(view.container)!.textContent).toContain('「仅本轮 · 不入记忆」');
    expect(view.container.querySelector('[aria-label="选要带给同伴的学习项"]')).toBeNull();
    await clickElement(view.container.querySelector('button[type="submit"]')!); await flushMicrotasks(12);
    expect(posted).toHaveLength(1); const upload = fetchLog.find(call => call.url.endsWith('/api/intake'))?.init?.body as FormData;
    expect(upload.get('purposePreset')).toBe('turn_only'); expect(await (upload.get('file') as File).text()).toBe('这道题我卡在哪一步？');
    expect(posted[0]).toMatchObject({
      caseId: 'companion', question: '这道题我卡在哪一步？', mcpGrants: [],
      attachment: { id: MATERIAL, mode: 'ask', text: '这道题我卡在哪一步？' },
    });
    expect(posted[0]!.allowBackgroundUnderstanding).toBeUndefined(); expect(form().getAttribute('data-purpose-mode')).toBe('turn_only');
  });

  it('MAN-493 超限核对两栏，取消不写，失败保留末行，边界内直接收藏', async () => {
    const notes = '记录\n'.repeat(399) + '甲😀', question = '问'.repeat(238) + '😀', review = vi.fn();
    const curiosity = <SaveCuriosity text={notes + '乙\n' + question} onReviewChange={review} />;
    await using view = scoped(await mountComponent(curiosity));
    const open = () => clickElement(view.container.querySelector('button')!);
    const confirm = () => view.container.querySelector<HTMLButtonElement>('footer .m3-btn--filled')!;
    const fields = () => [...view.container.querySelectorAll('textarea')];
    const posted = () => fetchLog.map(c => JSON.parse(String(c.init?.body)));
    await open(); expect(fields().map(e => e.value)).toEqual([question, notes + '乙']);
    expect(confirm().disabled).toBe(true);
    await clickElement(view.container.querySelector('footer .m3-btn--text')!); expect(posted()).toEqual([]);
    await open(); await setInputValue(fields()[1]!, notes); await setInputValue(fields()[0]!, question + '？');
    expect(confirm().disabled).toBe(true); await setInputValue(fields()[0]!, question); await clickElement(confirm());
    expect(fields().map(e => e.value)).toEqual([question, notes]);
    reply = () => json({}, 201); await clickElement(confirm()); expect(fields()).toHaveLength(0);
    const expected = { action: 'add', question, notes, purpose: 'curiosity' };
    const calls = posted();
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject(expected);
    expect(calls[1]).toEqual(calls[0]);
    expect(typeof calls[0].requestId).toBe('string');
    expect(review.mock.calls).toEqual([[true], [false], [true], [false]]);
    await view.rerender(<SaveCuriosity text={question + notes} />); await open();
    expect(posted().at(-1)).toMatchObject(expected);
    expect(posted().at(-1).requestId).not.toBe(calls[0].requestId);
    await view.rerender(<SaveCuriosity text={'甲'.repeat(239) + '😀' + '乙'.repeat(1199)} />); await open();
    expect(fields().map(e => e.value.length)).toEqual([239, 1201]); expect(posted()).toHaveLength(3);
  });

  it('MAN-494 交接失败保留原稿，接收后仅本轮发送并保留普通草稿', async () => {
    const chats = { data: [], error: false, reload: vi.fn() };
    const go = vi.fn().mockReturnValue(1).mockImplementationOnce(() => { throw new Error(); });
    function Route() {
      const [seq, move] = useState(0), route = seq ? '/companion' : '/studio-critique';
      const handoff = useCuriosityHandoff(route, seq, href => move(go(href)), settings, chats);
      return <>{handoff.render(null)}<CompanionLensSlot open={!seq} route={route} pageLabel="A" settings={settings}
        chats={chats} onOpenCompanion={go} onOpenSettings={vi.fn()} onOpenExploration={handoff.open} /></>;
    }
    localStorage.setItem('mangekyo:free-chat:companion', 'other'); intakeReplies();
    await using view = scoped(await mountComponent(<Route />));
    await act(() => exploreCuriosity({ topic: 'metro' }, 'Zine'));
    const input = () => view.container.querySelector<HTMLTextAreaElement>('form[data-purpose-mode=turn_only] textarea')!;
    const open = () => clickElement(view.container.querySelector('.desk-lens-toolbar-actions button')!);
    await setInputValue(input(), 'elevator'); await open();
    await act(async () => { await vi.dynamicImportSettled(); }); expect(input().value).toBe('elevator'); await open();
    expect(go.mock.calls).toEqual([['/companion'], ['/companion']]);
    expect(view.container.querySelector('.chat-composer .companion-quote-chip')?.textContent).toContain('Zine');
    expect(input().value).toBe('elevator'); expect(fetchLog.some(c => c.init?.method === 'POST')).toBe(false);
    await setInputValue(input(), 'lift'); await clickElement(input().form!.querySelector('button[type=submit]')!);
    const upload = fetchLog.find(c => c.url.endsWith('/api/intake'))!.init!.body as FormData;
    expect(upload.get('purposePreset')).toBe('turn_only'); expect(await (upload.get('file') as File).text()).toMatch(/Zine.*metro.*lift/s);
    expect(localStorage.getItem('mangekyo:free-chat:companion')).toBe('other');
  });

  it('MAN-439 跨作品探索只发所选灵感和补充，回声题名可选且不沿用', async () => {
    const note = { id: 'metro', topic: '环线', excerpt: '首班车' }; const projects = ['Zine-A', 'Script-B'].map(title => ({
      id: title, title, stage: 'brief', brief: { goal: 'private-goal' }, summaryMarkdown: 'private-body', drafts: [],
    }));
    intakeReplies(); const intake = reply;
    reply = (url, init) => {
      if (url.endsWith('/studio-critique/projects')) return json({ projects });
      if (url.includes('/curiosity/wilderness?')) return json({ notes: [note],
        echo: { ...note, noteId: note.id, purpose: ['curiosity'], prompt: note.topic, sourceKind: 'open_question' } });
      if (url.endsWith('/api/sessions')) return sessionReceipt();
      return intake(url, init);
    };
    await using view = scoped(await mountComponent(<StudioCritiqueSurface />));
    const tab = (i: number) => clickElement(view.container.querySelectorAll('.sc-tabs [role=tab]')[i]!);
    const explore = () => clickElement(view.container.querySelector('.sc-note button')!);
    const preview = () => document.querySelector('.companion-quote-chip > span')?.textContent;
    await tab(1); await explore();
    await view.rerender(<><StudioCritiqueSurface /><CompanionLensSlot open route="/studio-critique" pageLabel="工坊"
      settings={settings} chats={{ data: [], error: false, reload: vi.fn() }} onOpenCompanion={vi.fn()}
      onOpenSettings={vi.fn()} /></>);
    expect(preview()).toBe('环线\n首班车');
    await tab(0); await clickElement(view.container.querySelectorAll('[aria-label="选择开放作品"] button')[1]!);
    await tab(1); await explore(); expect(preview()).toBe('环线\n首班车');
    await setInputValue(view.container.querySelector('.companion-drawer-composer textarea')!, '刻度');
    await clickElement(view.container.querySelector('.companion-drawer-composer button[type=submit]')!);
    const upload = fetchLog.find(c => c.url.endsWith('/api/intake'))!.init!.body as FormData;
    expect(upload.get('purposePreset')).toBe('turn_only'); expect(await (upload.get('file') as File).text()).toBe('环线\n首班车\n\n刻度');
    const post = fetchLog.find(c => c.url.endsWith('/api/sessions'))!.init!.body as string;
    expect(JSON.parse(post).question).toBe('环线\n首班车\n\n刻度'); expect(post).not.toMatch(/Zine-A|Script-B|private-|currentObject/);
    const echo = () => clickElement(view.container.querySelector('.curiosity-echo button')!);
    await clickElement(view.container.querySelector('.curiosity-echo input')!); await echo();
    expect(preview()).toContain('Script-B'); await echo(); expect(preview()).toBe('环线\n首班车');
  });

  it('MAN-399 探索首轮发出引用，后续独立提问不再带入', async () => {
    intakeReplies(); const intake = reply;
    reply = (url, init) => url.endsWith('/api/sessions') ? sessionReceipt() : intake(url, init);
    await using view = scoped(await mountComponent(<CompanionCorePane mode="lens" settings={settings} curiosity quote="alpha" />));
    const submit = () => clickElement(view.container.querySelector('button[type=submit]')!);
    await submit(); await setInputValue(view.container.querySelector('textarea')!, 'beta');
    expect(localStorage.getItem(`mangekyo:draft:session:${MATERIAL}`)).toBeNull(); await submit();
    const posts = fetchLog.filter(c => c.url.endsWith('/api/sessions'));
    expect(posts.map(c => JSON.parse(String(c.init!.body)).question)).toEqual(['alpha', 'beta']);
  });

  it('同伴：仅本轮材料回执用途不符时不启动会话，重试沿用原交入标识', async () => {
    intakeReplies(); const intake = reply;
    reply = (url, init) => url.endsWith('/api/intake')
      ? json({ id: MATERIAL, purposePreset: 'learning' }, 201, { 'X-Deletion-Watermark': '0' })
      : intake(url, init);
    await using view = scoped(await mountComponent(createElement(CompanionCorePane, { mode: 'lens', settings })));
    await choose(view.container, '只聊这一轮');
    const field = view.container.querySelector('textarea')!, submit = view.container.querySelector('button[type="submit"]')!;
    await setInputValue(field, '只讨论这一步'); await clickElement(submit); await flushMicrotasks(12);
    expect(field.value).toBe('只讨论这一步'); expect(view.container.textContent).toContain('还不能确认这次交入是否成功');
    await clickElement(submit); await flushMicrotasks(12);
    const uploads = fetchLog.filter(call => call.url.endsWith('/api/intake')); expect(uploads).toHaveLength(2);
    expect(new Set(uploads.map(call => (call.init!.body as FormData).get('requestId'))).size).toBe(1);
    expect(fetchLog.some(call => call.url.includes('/sessions'))).toBe(false);
  });

  it('MAN-467 自填问题复核选段，不转发题名或 MCP 授权', async () => {
    const sourceAsk = { id: MATERIAL, quote: 'Selected467', start: 5, materialRev: 3 };
    const inquiry = { scope: 'selection-only', start: 5, materialRev: 3 }; const focus = { label: 'Title467', sourceAsk };
    const attachment = { id: MATERIAL, mode: 'ask', title: focus.label, text: sourceAsk.quote, inquiry };
    reply = url => url.endsWith('/interrogate') ? json({ kind: 'premise', attachment }) : json({}, 409);
    await using view = scoped(await mountComponent(
      <CompanionCorePane mode="lens" settings={settings} activeFocus={focus} />));
    await setInputValue(view.container.querySelector('textarea')!, 'Q467');
    await clickElement(view.container.querySelector('button[type=submit]')!);
    const post = String(fetchLog.find(c => c.url.endsWith('/api/sessions'))?.init?.body);
    expect(JSON.parse(post)).toMatchObject({ question: 'Q467', mcpGrants: [], attachment: { inquiry } });
    expect(post).not.toContain(focus.label);
  });

  it('同伴：带「仅本轮」材料附件时锁定为 turn_only，胶囊只读呈现', async () => {
    const attachment: StudyAttachment = { id: MATERIAL, title: '私密卷', text: '某段原文',
      mode: 'ask', selection: { materialRev: 1, intakeRev: 1, once: true } };
    const pane = createElement(CompanionCorePane, { mode: 'page', settings, attachment, onClearQuote() {} });
    await using view = scoped(await mountComponent(pane));
    expect(view.container.querySelector('form')!.getAttribute('data-purpose-mode')).toBe('turn_only');
    expect(trigger(view.container)!.textContent).toContain('只聊这一轮'); expect(view.container.textContent).toContain('仅本轮隐私模式');
    expect(trigger(view.container)!.disabled).toBe(true);
  });
});

async function openConfirmation(revision: number) {
  const confirmed = vi.fn();
  const view = await mountComponent(createElement(EraseOriginal, { id: MATERIAL, revision, onConfirmed: confirmed }));
  await clickElement(view.container.querySelector('.erasure-trigger')!); const dialog = view.container.querySelector('dialog')!;
  return { view, confirmed, dialog, btn: dialog.querySelector<HTMLButtonElement>('.erasure-hold-button')! };
}
const pointer = (el: Element, type: string) => act(async () => {
  el.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0 })); });
const key = (el: Element, type: 'keydown' | 'keyup', k: string) =>
  act(async () => { el.dispatchEvent(new KeyboardEvent(type, { key: k, bubbles: true, cancelable: true })); });

describe('MAN-116 永久删除「3 行直白后果 + 三步实态回执」', () => {
  it('确认卡：零 "DELETE" 输入框、零 <input>，仅 3 行直白后果；轻点不删除', async () => {
    const { view, confirmed, dialog, btn } = await openConfirmation(3);
    const lines = [...dialog.querySelectorAll('.erasure-consequences li')].map(li => li.textContent); expect(lines).toEqual([
      '删除原件、历史版本和相关错因，从搜索结果中移除，并防止从备份恢复。',
      '不影响无关记录。已发给外部模型的请求无法撤回。',
      '确认后不可撤销。',
    ]);
    expect(dialog.querySelector('input')).toBeNull(); expect(dialog.textContent).not.toMatch(/DELETE|输入.*删除/);
    expect(confirmed).not.toHaveBeenCalled(); await clickElement(btn);
    expect(confirmed).not.toHaveBeenCalled();
    expect(localStorage.getItem('mangekyo:erase-original:' + MATERIAL)).toBeNull(); await view.unmount();
  });

  function holdClock() { vi.useFakeTimers(); return { [Symbol.dispose]: () => vi.useRealTimers() }; }
  it('长按满 1.5s 才落删除意图并切换到回执；提前松手一律取消', async () => {
    using clock = holdClock(); const { view, confirmed, btn } = await openConfirmation(2);
    await pointer(btn, 'pointerdown'); expect(btn.hasAttribute('data-armed')).toBe(true); expect(btn.textContent).toContain('继续按住');
    vi.advanceTimersByTime(1000); await pointer(btn, 'pointerup'); vi.advanceTimersByTime(2000);
    expect(confirmed).not.toHaveBeenCalled(); expect(btn.hasAttribute('data-armed')).toBe(false);
    await pointer(btn, 'pointerdown'); vi.advanceTimersByTime(1499); expect(confirmed).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(1); }); expect(confirmed).toHaveBeenCalledTimes(1);
    const intent = JSON.parse(localStorage.getItem('mangekyo:erase-original:' + MATERIAL)!) as { expectedRev: number; requestId: string };
    expect(intent.expectedRev).toBe(2); expect(typeof intent.requestId).toBe('string'); await view.unmount();
  });

  it('键盘可达：按住空格满 1.5s 确认，Escape 取消，松键不重复触发', async () => {
    using clock = holdClock(); const { view, confirmed, btn } = await openConfirmation(1);
    await key(btn, 'keydown', ' '); await key(btn, 'keydown', ' '); await key(btn, 'keydown', 'Escape');
    vi.advanceTimersByTime(3000); expect(confirmed).not.toHaveBeenCalled();
    await key(btn, 'keydown', ' '); await act(async () => { vi.advanceTimersByTime(1500); });
    await key(btn, 'keyup', ' '); expect(confirmed).toHaveBeenCalledTimes(1); await view.unmount();
  });

  it('删除：非主键、指针取消、失焦及卸载都不会留下计时器', async () => {
    using clock = holdClock(); const { view, confirmed, btn } = await openConfirmation(1);
    await act(async () => { btn.dispatchEvent(new PointerEvent('pointerdown', { button: 2, bubbles: true })); });
    vi.advanceTimersByTime(1500); await pointer(btn, 'pointerdown'); await pointer(btn, 'pointercancel');
    vi.advanceTimersByTime(1500); btn.focus(); await key(btn, 'keydown', 'Enter');
    await act(async () => btn.blur()); vi.advanceTimersByTime(1500); await key(btn, 'keydown', 'Enter');
    await view.unmount(); vi.advanceTimersByTime(1500);
    expect(confirmed).not.toHaveBeenCalled(); expect(localStorage.getItem('mangekyo:erase-original:' + MATERIAL)).toBeNull();
  });

  const receiptDone = { id: MATERIAL, generation: '7', blocked: true, original: 'removed',
    copies: 'unverified', backups: 'unverified', devices: 'unverified',
    stage: 'offline_backup_notice', stages: { accessBlocked: true, onlinePurged: true, offlineBackupsUnverified: true } };
  const receiptPending = { ...receiptDone, original: 'pending', stage: 'blocked',
    stages: { accessBlocked: true, onlinePurged: false, offlineBackupsUnverified: true } };
  const steps = (root: ParentNode) => [...root.querySelectorAll('.erasure-receipt li')].map(li =>
    [li.getAttribute('data-state'), li.textContent?.replace(/^[✓…○]\s*/, '')]); const intent = { requestId: 'erase-1', expectedRev: 1 };
  const mountReceipt = () => mountComponent(createElement(ErasureProgress, {
    id: MATERIAL, initial: intent, start: true, onReset() {} }));

  it('回执：确认后先如实显示等待，绝不伪造完成', async () => {
    reply = () => new Promise<Response>(() => {});
    await using view = scoped(await mountReceipt()); expect(steps(view.container)).toEqual([
      ['waiting', '等待确认：停止访问原件'], ['waiting', '等待确认：清理原件和相关记录'], ['waiting', '等待确认：防止原件从备份恢复'],
    ]);
    expect(view.container.textContent).not.toContain('✓');
  });

  it('回执：服务端回执 original=pending 时 ② 保持待核对并给出「继续核对删除进度」', async () => {
    reply = () => json(receiptPending);
    await using view = scoped(await mountReceipt()); await flushMicrotasks(12);
    expect(steps(view.container)).toEqual([
      ['done', '已停止访问原件'], ['pending', '待重试：清理原件和相关记录'], ['done', '已设置为不从备份恢复'],
    ]);
    expect(view.container.textContent).toContain('继续核对删除进度');
  });

  it('回执：阶段与原件状态冲突时不标完成，可以沿用同一请求重试', async () => {
    reply = () => json({ ...receiptDone, stages: receiptPending.stages });
    await using view = scoped(await mountReceipt()); await flushMicrotasks(12);
    expect(view.container.querySelector('[data-state="done"]')).toBeNull(); expect(view.container.querySelector('[role="alert"]')).toBeTruthy();
    reply = () => json(receiptDone); await clickElement(view.container.querySelector('button')!); await flushMicrotasks(12);
    const posts = fetchLog.filter(call => call.url.endsWith('/erasure'));
    expect(posts.map(post => JSON.parse(String(post.init?.body)).requestId)).toEqual(['erase-1', 'erase-1']);
    expect(view.container.querySelectorAll('[data-state="done"]')).toHaveLength(3);
  });

  it('回执：服务端确认 onlinePurged 后三步全部实态完成，并如实保留离线副本未核实声明', async () => {
    reply = (url, init) => {
      if (url.endsWith('/erasure')) {
        expect(JSON.parse(String(init?.body))).toMatchObject({ requestId: 'erase-1',
          expectedRev: 1, confirmation: 'permanently-delete-original' });
        return json(receiptDone);
      }
      return json({ watermark: '7', tombstones: [] }, 200, { 'Content-Type': 'application/json', 'X-Deletion-Watermark': '7' });
    };
    await using view = scoped(await mountReceipt()); await flushMicrotasks(12);
    expect(steps(view.container)).toEqual([
      ['done', '已停止访问原件'], ['done', '已清理原件和相关记录'], ['done', '已设置为不从备份恢复'],
    ]);
    expect(view.container.textContent).not.toContain('继续核对删除进度'); expect(view.container.textContent).toContain('离线备份、其他设备与外部副本无法远端核实');
    const saved = JSON.parse(localStorage.getItem('mangekyo:erase-original:' + MATERIAL)!) as { receipt: typeof receiptDone };
    expect(saved.receipt).toMatchObject({ generation: '7', original: 'removed' });
  });
});

it('MAN-455 只读预览，确认一次，重开后可找回阅读态隐藏的草稿', async ({ onTestFinished }) => {
  const old = { rev: 1, title: 'a', markdown: '<img src="/a">', source: { id: 'm', title: 'ref' } };
  const versions = [old, { rev: 2, title: 'b', markdown: 'body', source: null }];
  const posts = () => fetchLog.filter(r => r.init?.method === 'POST');
  const bodies = () => posts().map(r => JSON.parse(String(r.init?.body))); reply = (_, init) => {
    if (init?.method !== 'POST') return json({ notes: [{ id: MATERIAL, ...versions.at(-1), versions }] });
    versions.push({ ...old, rev: 3 }); return json({ id: MATERIAL, rev: 3 });
  };
  onTestFinished(() => history.replaceState(null, '', '/'));
  onTestFinished(() => sessionStorage.removeItem('mangekyo:note-draft:' + MATERIAL));
  history.replaceState(null, '', '/notes?material=m');
  const view = await mountComponent(<Organizer materials={[]} />);
  const field = () => document.querySelector('.organizer-editor textarea') as HTMLTextAreaElement;
  onTestFinished(view.unmount); expect(field()).toBeNull();
  await view.rerender(<Organizer materials={[{ id: 'm', title: 'ref', text: '' }]} />); expect(field().disabled).toBe(false);
  await click('.organizer-note-list a'); await click('.organizer-note-reading .text-button');
  await setInputValue(field(), 'local'); await click('.organizer-editor-heading button');
  await click('.settings-disclosure-button'); await click('.organizer-version-list button');
  expect(document.querySelector('dialog .organizer-plain')?.textContent).toBe(old.markdown);
  await click('dialog footer .text-button'); await click('.organizer-version-list button'); expect(posts()).toHaveLength(0);
  const confirm = document.querySelector<HTMLButtonElement>('dialog footer .primary-button')!;
  await act(async () => { confirm.click(); confirm.click(); });
  await view.rerender(<Organizer key="reopen" materials={[]} />); await click('.organizer-kept button');
  expect(field().value).toBe('local'); expect(bodies()).toMatchObject([{ id: MATERIAL, expectedRev: 2, restoreRev: 1 }]);
});

it.each([
  ['same-code-diff-text', 409, { code: 'source_teaching_required', error: '任意不同提示' }, true],
  ['same-text-diff-code', 409, { code: 'question_revision_conflict', error: '题目来源未授权教学用途' }, false],
  ['unknown-no-code', 409, { error: '题目来源未授权教学用途' }, false],
] as const)('MAN-622 题库授权确认只认稳定错误码 (%s)', async (_name, status, payload, expectsConfirm) => {
  const puts: Record<string, unknown>[] = [];
  const item = {
    id: MATERIAL, rev: 2, title: '例题1', prompt: '求x', status: 'draft', teachingAuthorized: false,
  };
  reply = (url, init) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      puts.push(body);
      return body.includeSourceMaterial ? json({ id: item.id, rev: 3 }) : json(payload, status);
    }
    if (url.includes('/iqdb/questions')) {
      return json({ questions: [item], archetypeFolding: { clusters: [], unclusteredQuestionIds: [item.id] } });
    }
    return json(url.includes('/review') ? [] : { materials: [], watermark: '0', tombstones: [] });
  };
  await using view = scoped(await mountComponent(<QuestionBankTab />));
  await flushMicrotasks();
  const byText = (t: string) => [...view.container.querySelectorAll('button')].find(b => b.textContent?.includes(t));
  await clickElement(byText('允许用于出题与练习')!);
  await flushMicrotasks();
  const confirm = byText('确认同时开放来源原件');
  expect(Boolean(confirm)).toBe(expectsConfirm);
  if (confirm) await clickElement(confirm);
  await flushMicrotasks();
  expect(puts).toHaveLength(expectsConfirm ? 2 : 1);
  if (expectsConfirm) expect(puts[1]).toMatchObject({ includeSourceMaterial: true });
});

it('MAN-622 考前易错只按结构化 callout 归类，不按正文措辞猜测', async () => {
  await using minefield = scoped(await mountComponent(<ExamMinefieldPanel page={{
    id: 'p2', rev: 1, title: '函数', minefield: {}, blocks: [
      { id: 'b1', parentId: null, body: { kind: 'text', text: '这里不是易错点，请注意观察定义域' } },
      { id: 'b2', parentId: null, body: { kind: 'text', text: '> [!pitfall] 分母不能为零' } },
    ],
  }} />));
  const lists = [...minefield.container.querySelectorAll('ul')].map(ul => ul.textContent);
  expect(lists).toEqual([expect.stringContaining('这里不是易错点'), expect.stringContaining('分母不能为零')]);
});

it('MAN-393/442/496/497 纸卡时区传递、同稿无变更、旧页归档收敛与灵感保存幂等隔离', async () => {
  // MAN-393: reconcilePocketCard preserves sheet timeZone and falls back safely when missing.
  reply = url => url.includes('deletion')
    ? json({ deletionWatermark: '0' })
    : json({ stabilizedCount: 1, flaggedCount: 0, notesCreated: [] }, 200, { 'X-Deletion-Watermark': '0' });
  await reconcilePocketCard({
    version: 'v1', generatedDate: '2027-01-03', timeZone: 'Asia/Tokyo', title: '卡', totalItems: 1, panels: [],
  }, [{ code: 'PK-01', topic: '电磁感应', mark: 'checked' }], 'req-tz-1');
  const tzPost = fetchLog.find(c => c.url.endsWith('/today/pocket-cheatsheet/reconcile'));
  expect(JSON.parse(String(tzPost?.init?.body)).timeZone).toBe('Asia/Tokyo');
  await reconcilePocketCard({
    version: 'v1', generatedDate: '2027-01-03', timeZone: '', title: '卡', totalItems: 1, panels: [],
  }, [{ code: 'PK-01', topic: '电磁感应', mark: 'checked' }], 'req-tz-2');
  const fallbackPost = fetchLog.filter(c => c.url.endsWith('/today/pocket-cheatsheet/reconcile')).at(-1);
  expect(JSON.parse(String(fallbackPost?.init?.body)).timeZone).toBeTruthy();

  // MAN-496: CuriosityEcho handles already_archived, revision_conflict (no auto-retry) & 500 retry.
  const archived = vi.fn(), refreshed = vi.fn();
  const baseEcho = {
    sourceKind: 'open_question' as const, purpose: ['curiosity'] as const,
    noteId: MATERIAL, rev: 1, topic: '地铁环线', prompt: '旧日回声',
  };
  reply = () => json({ error: 'archived', code: 'open_question_already_archived' }, 409);
  await using echoDone = scoped(await mountComponent(
    <CuriosityEcho echo={baseEcho} context="物理" onArchive={archived} onRefresh={refreshed} />,
  ));
  await clickElement(echoDone.container.querySelector('.curiosity-echo button')!);
  await clickElement(echoDone.container.querySelector('footer button')!);
  expect(archived).toHaveBeenCalledWith(MATERIAL, 'already_archived');
  expect(echoDone.container.querySelector('.curiosity-echo')).toBeNull();

  fetchLog.length = 0;
  reply = () => json({ error: 'conflict', code: 'revision_conflict' }, 409);
  await using echoConf = scoped(await mountComponent(
    <CuriosityEcho echo={baseEcho} context="物理" onArchive={archived} onRefresh={refreshed} />,
  ));
  await clickElement(echoConf.container.querySelector('.curiosity-echo button')!);
  await clickElement(echoConf.container.querySelector('footer button')!);
  expect(fetchLog.filter(c => c.url.endsWith('/me/open-questions'))).toHaveLength(1);
  expect(echoConf.container.querySelector('footer button')?.textContent).not.toContain('想通了');
  // Same noteId with newer rev resets transient conflict state and allows archiving the new rev.
  reply = () => json({ commandId: 'c-arch', state: 'done', wrote: [{ id: MATERIAL, rev: 3 }] }, 201);
  await echoConf.rerender(
    <CuriosityEcho echo={{ ...baseEcho, rev: 2 }} context="物理" onArchive={archived} onRefresh={refreshed} />,
  );
  expect(echoConf.container.querySelector('[role="alert"]')).toBeNull();
  await clickElement(echoConf.container.querySelector('footer button')!);
  expect(JSON.parse(String(fetchLog.at(-1)?.init?.body))).toMatchObject({
    action: 'archive', id: MATERIAL, expectedRev: 2,
  });
  expect(echoConf.container.querySelector('.curiosity-echo')).toBeNull();

  // MAN-442 & MAN-497: StudioCritiqueSurface unchanged draft + curiosity 503/network/in-flight/refresh.
  fetchLog.length = 0;
  const proj = {
    rev: 4, id: 'p1', title: '作品一', kind: 'essay' as const, stage: 'draft' as const,
    brief: { goal: 'g' }, spine: { thesisOrGoal: 't', structureNodes: ['a', 'b'] },
    drafts: [{ version: 0, body: '第一稿', annotations: [] }],
    activeLens: null, summaryMarkdown: '摘要', latestDiff: null,
  };
  let qPostMode: '503' | 'network' | 'ok' = '503';
  let qGetOk = true;
  let currentEcho: typeof baseEcho | null = null;
  let pendingPost: Promise<Response> | null = null;
  reply = (url, init) => {
    if (url.endsWith('/studio-critique/projects')) return json({ projects: [proj] });
    if (url.includes('/curiosity/wilderness?')) return qGetOk ? json({ notes: [], echo: currentEcho }) : json({}, 503);
    if (url.endsWith('/me/open-questions') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { action?: string };
      if (body.action === 'archive') return json({ error: 'conflict', code: 'revision_conflict' }, 409);
      if (pendingPost) {
        const current = pendingPost;
        pendingPost = null;
        return current;
      }
      if (qPostMode === '503') return json({ error: 'busy' }, 503);
      if (qPostMode === 'network') return Promise.reject(new TypeError('Failed to fetch'));
      return json({ commandId: 'c1', state: 'done', wrote: [{ id: MATERIAL, rev: 1 }] }, 201);
    }
    return json({});
  };
  await using studio = scoped(await mountComponent(<StudioCritiqueSurface />));
  const editor = studio.container.querySelector<HTMLTextAreaElement>('#studio-editor')!;
  const submitDraft = () => [...studio.container.querySelectorAll('button')]
    .find(b => b.textContent?.includes('提交新稿'))!;
  expect(submitDraft().disabled).toBe(true);
  await setInputValue(editor, '第一稿改');
  expect(submitDraft().disabled).toBe(false);
  await setInputValue(editor, '第一稿');
  expect(submitDraft().disabled).toBe(true);

  await clickElement(studio.container.querySelectorAll('.sc-tabs [role=tab]')[1]!);
  const input = () => studio.container.querySelector<HTMLInputElement>('input[aria-label="随手灵感"]')!;
  const saveBtn = () => [...studio.container.querySelectorAll<HTMLButtonElement>('.sc-panel button')]
    .find(b => b.textContent === '记下来' || b.textContent === '重试确认' || b.textContent === '重新保存')!;
  const qPosts = () => fetchLog
    .filter(c => c.url.endsWith('/me/open-questions') && c.init?.method === 'POST')
    .map(c => JSON.parse(String(c.init?.body)));

  await setInputValue(input(), '动摩擦为什么近似恒定');
  await clickElement(saveBtn());
  expect(input().value).toBe('动摩擦为什么近似恒定');
  expect(studio.container.textContent).not.toContain('作品主干');
  qPostMode = 'network';
  await clickElement(saveBtn());
  expect(input().value).toBe('动摩擦为什么近似恒定');
  expect(qPosts()[0].requestId).toBe(qPosts()[1].requestId);

  // Modifying input must rotate requestId; POST ok + GET fail only reads on refresh.
  await setInputValue(input(), '换一个新问题');
  qPostMode = 'ok';
  qGetOk = false;
  await clickElement(saveBtn());
  expect(qPosts()[2].requestId).not.toBe(qPosts()[1].requestId);
  expect(input().value).toBe('');
  const savedRefreshAlert = studio.container.querySelector('.sc-panel > .sc-row[role="alert"]')?.textContent ?? '';
  const refreshBtn = () => [...studio.container.querySelectorAll('.sc-panel > .sc-row button')]
    .find(b => b.textContent === '刷新列表')!;
  const beforeRefreshPosts = qPosts().length;
  currentEcho = baseEcho;
  qGetOk = true;
  await clickElement(refreshBtn());
  expect(qPosts()).toHaveLength(beforeRefreshPosts);

  // Pure read-only refresh failure after echo conflict must not report saved state.
  qGetOk = false;
  await clickElement(studio.container.querySelector('.curiosity-echo button')!);
  await clickElement(studio.container.querySelector('.curiosity-echo footer button')!);
  await clickElement(studio.container.querySelector('.curiosity-echo footer button')!);
  const pureRefreshAlert = studio.container.querySelector('.sc-panel > .sc-row[role="alert"]')?.textContent ?? '';
  expect(pureRefreshAlert).toBeTruthy();
  expect(pureRefreshAlert).not.toBe(savedRefreshAlert);
  expect(pureRefreshAlert).not.toContain('已保存');
  const postsAfterConflict = qPosts().length;
  qGetOk = true;
  await clickElement(refreshBtn());
  expect(qPosts()).toHaveLength(postsAfterConflict);

  // Editing input while POST is in-flight must re-enable the save button on settle (success & failure).
  const inflightOk = Promise.withResolvers<Response>();
  pendingPost = inflightOk.promise;
  await setInputValue(input(), '进行中草稿甲');
  await clickElement(saveBtn());
  expect(saveBtn().disabled).toBe(true);
  await setInputValue(input(), '进行中改写乙');
  await act(async () => {
    inflightOk.resolve(json({ commandId: 'c2', state: 'done', wrote: [{ id: MATERIAL, rev: 1 }] }, 201));
  });
  await flushMicrotasks(8);
  expect(input().value).toBe('进行中改写乙');
  expect(saveBtn().disabled).toBe(false);

  const inflightErr = Promise.withResolvers<Response>();
  pendingPost = inflightErr.promise;
  await clickElement(saveBtn());
  expect(saveBtn().disabled).toBe(true);
  await setInputValue(input(), '失败中改写丙');
  await act(async () => { inflightErr.resolve(json({ error: 'busy' }, 503)); });
  await flushMicrotasks(8);
  expect(input().value).toBe('失败中改写丙');
  expect(saveBtn().disabled).toBe(false);
  await clickElement(saveBtn());
  expect(qPosts().at(-1)).toMatchObject({ action: 'add', question: '失败中改写丙' });
  expect(input().value).toBe('');
});
