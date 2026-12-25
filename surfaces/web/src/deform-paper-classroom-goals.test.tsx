// @vitest-environment happy-dom
import { act, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, scoped, setInputValue } from './__tests__/dom-harness';
import type { Settings } from './api';
import { useClassroomPreparations } from './classroom-preparations';
import { ClassroomStart, type ClassroomSubmission } from './classroom-start';
import { CompanionPersonaCard } from './me-v2/CompanionPersonaCard';
import { GoalsPrefsSection } from './memory-overview/GoalsPrefsSection';
import { CITE_TO_COMPANION_EVENT, type CompanionCitationPayload } from './shell/AppShell';
import {
  clearPendingCompanionDraft, consumePendingCompanionDraft, OPEN_DESK_LENS_EVENT, type OpenDeskLensDetail,
} from './shell/desk-lens-events';
import { PaperAuthorPage } from './workbook-v2/PaperAuthorPage';
import { EditDialog } from './workspace';

const MATERIAL_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const PAPER_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const ROOM_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const settings = {
  activeProviderId: 'p1', accountRevision: '00000000-0000-4000-8000-000000000001',
  protocol: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', model: 'm', reasoningEffort: 'low',
  providers: [{
    id: 'p1', label: '本机模型', protocol: 'openai', baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'm', reasoningEffort: 'low', hasKey: true, accountRevision: '00000000-0000-4000-8000-000000000001',
  }],
  mcpServers: [], hasExaKey: false, allowSearch: false,
} as unknown as Settings;

let cites: CompanionCitationPayload[] = [];
let lensOpens: OpenDeskLensDetail[] = [];
const onCite = (e: Event) => cites.push((e as CustomEvent<CompanionCitationPayload>).detail);
const onLens = (e: Event) => lensOpens.push((e as CustomEvent<OpenDeskLensDetail>).detail);
const mockFetch = (fn: (url: string, init: RequestInit | undefined) => Response) =>
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) =>
    fn(String(input instanceof Request ? input.url : input), init));

beforeEach(() => {
  localStorage.clear(); sessionStorage.clear(); clearPendingCompanionDraft();
  cites = []; lensOpens = [];
  window.addEventListener(CITE_TO_COMPANION_EVENT, onCite);
  window.addEventListener(OPEN_DESK_LENS_EVENT, onLens);
  history.replaceState(null, '', '/papers/new');
});

afterEach(() => {
  window.removeEventListener(CITE_TO_COMPANION_EVENT, onCite);
  window.removeEventListener(OPEN_DESK_LENS_EVENT, onLens);
  clearPendingCompanionDraft(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

describe('Wave 2 去表单化交互：出卷 / 开课 / 目标与同伴风格', () => {
  it('PaperAuthorPage 默认展示意图入口并呼出 Copilot，手动编排折叠可展开保存且已有草稿自动展开', async () => {
    const posted: Record<string, unknown>[] = [];
    const onNavigate = vi.fn();
    mockFetch((url, init) => {
      if (url.endsWith('/api/papers') && init?.method === 'POST') {
        posted.push(JSON.parse(String(init.body)));
        return json({ id: PAPER_ID }, 201);
      }
      return json({});
    });
    history.replaceState(null, '', `/papers/new?material=${MATERIAL_ID}`);
    const materials = [{ id: MATERIAL_ID, title: '牛顿运动定律笔记', text: 'F=ma' }];

    await using view = scoped(await mountComponent(<PaperAuthorPage materials={materials} onNavigate={onNavigate} />));
    const details = view.container.querySelector<HTMLDetailsElement>('.wbv2-manual-editor')!;
    expect(details.open).toBe(false);
    await clickElement(view.container.querySelector<HTMLButtonElement>('.wbv2-author-chips button')!);
    const pendingDraft = consumePendingCompanionDraft();
    expect(lensOpens.at(-1)?.slot).toBe('companion');
    expect(cites.at(-1)).toMatchObject({ topic: '牛顿运动定律笔记' });
    expect(pendingDraft?.topic).toBe('牛顿运动定律笔记');
    expect(pendingDraft?.draft).toContain('牛顿运动定律笔记');

    await clickElement(details.querySelector('summary')!);
    expect(details.open).toBe(true);
    await clickElement(view.container.querySelector<HTMLButtonElement>('.workbook-add-row button')!);
    await setInputValue(details.querySelector<HTMLInputElement>('input[maxlength="240"]')!, '力学微卷');
    await setInputValue(details.querySelector<HTMLTextAreaElement>('textarea[maxlength="4000"]')!, '求加速度');
    await setInputValue(details.querySelector<HTMLInputElement>('input[inputmode="decimal"]')!, '9.8');
    await act(async () => { details.querySelector('form')!.requestSubmit(); });
    await flushMicrotasks(6);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ title: '力学微卷', materialId: MATERIAL_ID });
    expect(onNavigate).toHaveBeenCalledWith(`/papers/${PAPER_ID}`);

    localStorage.setItem('mangekyo:paper-draft', JSON.stringify({
      requestId: 'req_existing_1234', title: '草稿卷', materialId: null,
      questions: [{ kind: 'rubric', prompt: '说明原因', rubric: '要点', explanation: '' }],
    }));
    await using restored = scoped(await mountComponent(<PaperAuthorPage materials={materials} />));
    expect(restored.container.querySelector<HTMLDetailsElement>('.wbv2-manual-editor')?.open).toBe(true);
  });

  it('ClassroomStart 快捷意图填充、呼出 Copilot 备课并保留既有开课提交与细节折叠', async () => {
    const writes: Record<string, unknown>[] = [];
    const onNavigate = vi.fn();
    vi.stubGlobal('EventSource', class { addEventListener() {} removeEventListener() {} close() {} });
    mockFetch((url, init) => {
      if (url.endsWith('/api/classrooms') && init?.method === 'POST') {
        writes.push(JSON.parse(String(init.body)));
        return json({ id: ROOM_ID, topic: '受力分析错因' }, 201);
      }
      if (url.endsWith('/classrooms?status=active')) return json({ items: [], firstLessonMinutes: 3 });
      if (url.endsWith('/review')) return json([{ id: 'r1', concept: '受力分析错因', prompt: '静摩擦力方向如何判断？' }]);
      return json({ items: [], templates: [{ templateId: 'predict_counterexample_check', version: 2 }] });
    });
    function Harness() {
      return (
        <ClassroomStart
          search="" settings={settings} onNavigate={onNavigate}
          preparations={useClassroomPreparations()} submission={useState<ClassroomSubmission>()}
        />
      );
    }

    await using view = scoped(await mountComponent(<Harness />));
    await flushMicrotasks(8);
    await clickElement(view.container.querySelector<HTMLButtonElement>('.classroom-quick-entry .m3-chip')!);
    expect(view.container.querySelector<HTMLInputElement>('.classroom-quick-input')!.value).toBe('受力分析错因');
    await clickElement(view.container.querySelector<HTMLButtonElement>('.classroom-quick-head button')!);
    const draft = consumePendingCompanionDraft();
    expect(lensOpens.at(-1)?.slot).toBe('companion');
    expect(cites.at(-1)?.topic).toBe('受力分析错因');
    expect(draft?.draft).toContain('受力分析错因');

    await clickElement([...view.container.querySelectorAll<HTMLButtonElement>('.classroom-quick-form button')].at(-1)!);
    const modalDetails = document.querySelector<HTMLDetailsElement>('.classroom-modal-details')!;
    expect(modalDetails.open).toBe(false);
    await clickElement(modalDetails.querySelector('summary')!);
    expect(modalDetails.open).toBe(true);
    await act(async () => { document.querySelector<HTMLFormElement>('.classroom-modal-form')!.requestSubmit(); });
    await flushMicrotasks(6);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      topic: '受力分析错因', minutes: 3, studyMethodTemplateId: 'predict_counterexample_check',
    });
    expect(onNavigate).toHaveBeenCalledWith(`/classroom/${ROOM_ID}`);
  });

  it('EditDialog 首屏展示意图芯片与 Copilot 入口，手动改写折叠后可展开并沿用 POST /goal', async () => {
    const posted: Record<string, unknown>[] = [];
    mockFetch((url, init) => {
      if (url.endsWith('/api/goal') && init?.method === 'POST') {
        posted.push(JSON.parse(String(init.body)));
        return json({ ok: true });
      }
      return json({});
    });
    const close = vi.fn(), saved = vi.fn();
    await using view = scoped(await mountComponent(<EditDialog currentGoal="掌握特征值与对角化" close={close} saved={saved} />));
    expect(document.querySelector('#goal-edit-form')).toBeNull();
    await clickElement(document.querySelector<HTMLButtonElement>('.goal-dialog-intents .m3-chip')!);
    expect(lensOpens.at(-1)?.slot).toBe('companion');
    expect(cites.at(-1)?.text).toContain('掌握特征值与对角化');
    expect(consumePendingCompanionDraft()?.topic).toBe('当前学习目标');
    expect(close).toHaveBeenCalledTimes(1);

    const manualEl = <EditDialog currentGoal="掌握特征值与对角化" close={vi.fn()} saved={saved} />;
    await using manual = scoped(await mountComponent(manualEl));
    await clickElement(manual.container.querySelector<HTMLButtonElement>('.m3e-disclosure-trigger')!);
    const goalBox = manual.container.querySelector<HTMLTextAreaElement>('#goal-edit-form textarea')!;
    await setInputValue(goalBox, '两周内拿下特征值应用题');
    await clickElement(manual.container.querySelector<HTMLButtonElement>('button[form="goal-edit-form"]')!);
    await flushMicrotasks(6);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ text: '两周内拿下特征值应用题' });
    expect(saved).toHaveBeenCalledTimes(1);
  });

  it('CompanionPersonaCard 点击预设芯片立即生效，个性化文本折叠保存并支持呼出 Copilot', async () => {
    const puts: Record<string, unknown>[] = [];
    let currentPersona: Record<string, unknown> = {
      addressAs: '你', temporaryFullSupportUntil: new Date(Date.now() + 3_600_000).toISOString(),
    };
    mockFetch((url, init) => {
      if (url.endsWith('/api/me/persona') && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        puts.push(body);
        if (body.persona && typeof body.persona === 'object') {
          currentPersona = {
            ...(body.persona as Record<string, unknown>),
            temporaryFullSupportUntil: currentPersona.temporaryFullSupportUntil,
          };
        }
        return json({ persona: currentPersona });
      }
      return json(url.endsWith('/api/me/persona') ? { persona: currentPersona } : {});
    });

    await using view = scoped(await mountComponent(<CompanionPersonaCard />));
    await flushMicrotasks(6);
    expect(view.container.querySelector('.me-v2-persona-custom')).toBeNull();
    const chips = [...view.container.querySelectorAll<HTMLButtonElement>('.me-v2-persona-chips .m3-chip')];
    expect(chips).toHaveLength(4);
    await clickElement(chips[0]!);
    await flushMicrotasks(6);
    const directPersona = { addressAs: '你', tone: 'direct', strictness: 'rigorous', hintPacing: 'direct' };
    expect(puts[0]).toEqual({ persona: directPersona });
    expect(chips[0]!.getAttribute('aria-pressed')).toBe('true');

    await clickElement(view.container.querySelector<HTMLButtonElement>('.me-v2-card-head button')!);
    expect(lensOpens.at(-1)?.slot).toBe('companion');
    expect(consumePendingCompanionDraft()?.topic).toBe('同伴表达风格');

    await clickElement(view.container.querySelector<HTMLButtonElement>('.m3e-disclosure-trigger')!);
    const noteBox = view.container.querySelector<HTMLTextAreaElement>('.me-v2-persona-custom textarea')!;
    await setInputValue(noteBox, '遇到几何题先帮我画辅助线直觉');
    await clickElement(view.container.querySelector<HTMLButtonElement>('.me-v2-persona-custom button')!);
    await flushMicrotasks(6);
    expect(puts[1]).toEqual({ persona: { ...directPersona, note: '遇到几何题先帮我画辅助线直觉' } });
  });

  it('GoalsPrefsSection 支持一键呼出 Copilot、保留新增偏好并严禁泄漏 held 与 refusal 条目', async () => {
    const prefPosts: Record<string, unknown>[] = [];
    const onChanged = vi.fn();
    mockFetch((url, init) => {
      if (url.includes('/memory/preferences') && init?.method === 'POST') {
        prefPosts.push(JSON.parse(String(init.body)));
        return json({ ok: true });
      }
      return json({});
    });
    const noopAsync = vi.fn(async () => {});
    const heldPref = 'SENTINEL_HELD_PREF_NEVER_SEND';
    const refusalText = 'SENTINEL_REFUSAL_NEVER_SEND';
    const heldRefusal = 'SENTINEL_HELD_REFUSAL_NEVER_SEND';
    const pref = { rev: 1, accessEpoch: '0', kind: 'preference', held: false, mayTeach: true } as const;
    const refusal = { ...pref, kind: 'refusal', origin: 'learner' } as const;
    const items = [
      ...Array.from({ length: 5 }, (_, i) => ({ ...pref, id: `hp${i}`, text: `${heldPref}_${i}`, held: true })),
      ...['甲', '乙'].map(title => ({ ...refusal, id: title, text: refusalText,
        feedback: { title, surface: 'today', at: 1000 } })),
      { ...refusal, id: 'r2', text: heldRefusal, held: true },
      { ...refusal, id: 'r3', text: '稍后', expired: true, reopenAt: new Date(10000).toISOString() },
      { ...pref, id: 'p1', text: '先给提示不直接给答案' },
      { ...pref, id: 'p2', text: '仅保存', mayTeach: false },
      { ...pref, id: 'p3', text: '建档推测', origin: 'onboarding' as const, mayTeach: false },
    ];
    await using view = scoped(await mountComponent(
      <GoalsPrefsSection
        directives={{ goal: { text: '期末稳过微积分', witnessId: 'g1' }, items }}
        onCorrect={noopAsync} onForget={noopAsync} onChanged={onChanged} onToggleHold={noopAsync}
      />,
    ));

    await clickElement(view.container.querySelector<HTMLButtonElement>('.mn-section-head button')!);
    const draft = consumePendingCompanionDraft();
    expect(lensOpens.at(-1)?.slot).toBe('companion');
    expect(cites.at(-1)?.text).toContain('期末稳过微积分');
    expect(cites.at(-1)?.text).toContain('先给提示不直接给答案');
    expect(draft?.topic).toBe('我的目标与偏好');
    const history = view.container.querySelector('details')!;
    for (const text of ['建档推测', '稍后']) expect(history.textContent).toContain(text);
    for (const title of ['甲', '乙']) expect(view.container.querySelector('.mn-goals-grid')!.textContent).toContain(title);
    for (const secret of [heldPref, refusalText, heldRefusal, '建档推测', '仅保存', '甲', '乙']) {
      expect(JSON.stringify(cites)).not.toContain(secret);
      expect(JSON.stringify(draft)).not.toContain(secret);
    }

    const addPrefBtn = view.container.querySelector<HTMLButtonElement>('.mn-goal-cell:nth-child(2) .m3-btn--tonal')!;
    await clickElement(addPrefBtn);
    const prefInput = view.container.querySelector<HTMLInputElement>('.mn-inline-edit input')!;
    await setInputValue(prefInput, '讲解时多举反例');
    await act(async () => { prefInput.form!.requestSubmit(); });
    await flushMicrotasks(6);
    expect(prefPosts).toHaveLength(1);
    expect(prefPosts[0]).toMatchObject({ text: '讲解时多举反例' });
    expect(onChanged).toHaveBeenCalledTimes(1);
  });
});
