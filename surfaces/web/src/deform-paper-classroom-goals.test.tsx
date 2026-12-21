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
let onCite: (e: Event) => void;
let onLens: (e: Event) => void;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  clearPendingCompanionDraft();
  cites = [];
  lensOpens = [];
  onCite = e => cites.push((e as CustomEvent<CompanionCitationPayload>).detail);
  onLens = e => lensOpens.push((e as CustomEvent<OpenDeskLensDetail>).detail);
  window.addEventListener(CITE_TO_COMPANION_EVENT, onCite);
  window.addEventListener(OPEN_DESK_LENS_EVENT, onLens);
  history.replaceState(null, '', '/papers/new');
});

afterEach(() => {
  window.removeEventListener(CITE_TO_COMPANION_EVENT, onCite);
  window.removeEventListener(OPEN_DESK_LENS_EVENT, onLens);
  clearPendingCompanionDraft();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Wave 2 去表单化交互：出卷 / 开课 / 目标与同伴风格', () => {
  it('PaperAuthorPage 默认展示意图入口并呼出 Copilot，手动编排折叠可展开保存且已有草稿自动展开', async () => {
    const posted: Record<string, unknown>[] = [];
    const onNavigate = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith('/api/papers') && init?.method === 'POST') {
        posted.push(JSON.parse(String(init.body)));
        return json({ id: PAPER_ID }, 201);
      }
      return json({});
    });
    history.replaceState(null, '', `/papers/new?material=${MATERIAL_ID}`);
    const materials = [{ id: MATERIAL_ID, title: '牛顿运动定律笔记', text: 'F=ma' }];

    await using view = scoped(await mountComponent(
      <PaperAuthorPage materials={materials} onNavigate={onNavigate} />,
    ));
    const details = view.container.querySelector<HTMLDetailsElement>('.wbv2-manual-editor')!;
    expect(details.open).toBe(false);

    const firstChip = view.container.querySelector<HTMLButtonElement>('.wbv2-author-chips button')!;
    await clickElement(firstChip);
    const pendingDraft = consumePendingCompanionDraft();
    expect(lensOpens.at(-1)?.slot).toBe('companion');
    expect(cites.at(-1)).toMatchObject({ topic: '牛顿运动定律笔记' });
    expect(pendingDraft?.topic).toBe('牛顿运动定律笔记');
    expect(pendingDraft?.draft).toContain('牛顿运动定律笔记');

    await clickElement(details.querySelector('summary')!);
    expect(details.open).toBe(true);
    const addNumeric = view.container.querySelector<HTMLButtonElement>('.workbook-add-row button')!;
    await clickElement(addNumeric);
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
    vi.stubGlobal('EventSource', class {
      addEventListener() {} removeEventListener() {} close() {}
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith('/api/classrooms') && init?.method === 'POST') {
        writes.push(JSON.parse(String(init.body)));
        return json({ id: ROOM_ID, topic: '受力分析错因' }, 201);
      }
      if (url.endsWith('/review')) {
        return json([{ id: 'r1', concept: '受力分析错因', prompt: '斜面上静摩擦力方向如何判断？' }]);
      }
      return json({ items: [], templates: [{ templateId: 'predict_counterexample_check', version: 2 }] });
    });

    function Harness() {
      const preparations = useClassroomPreparations();
      const submission = useState<ClassroomSubmission>();
      return (
        <ClassroomStart
          search="" settings={settings} onNavigate={onNavigate}
          preparations={preparations} submission={submission}
        />
      );
    }

    await using view = scoped(await mountComponent(<Harness />));
    await flushMicrotasks(8);
    const chip = view.container.querySelector<HTMLButtonElement>('.classroom-quick-entry .m3-chip')!;
    const quickInput = view.container.querySelector<HTMLInputElement>('.classroom-quick-input')!;
    await clickElement(chip);
    expect(quickInput.value).toBe('受力分析错因');

    const copilotBtn = view.container.querySelector<HTMLButtonElement>('.classroom-quick-head button')!;
    await clickElement(copilotBtn);
    const draft = consumePendingCompanionDraft();
    expect(lensOpens.at(-1)?.slot).toBe('companion');
    expect(cites.at(-1)?.topic).toBe('受力分析错因');
    expect(draft?.draft).toContain('受力分析错因');

    const detailsBtn = [...view.container.querySelectorAll<HTMLButtonElement>('.classroom-quick-form button')].at(-1)!;
    await clickElement(detailsBtn);
    const modalDetails = document.querySelector<HTMLDetailsElement>('.classroom-modal-details')!;
    expect(modalDetails.open).toBe(false);
    await clickElement(modalDetails.querySelector('summary')!);
    expect(modalDetails.open).toBe(true);

    await act(async () => { document.querySelector<HTMLFormElement>('.classroom-modal-form')!.requestSubmit(); });
    await flushMicrotasks(6);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ topic: '受力分析错因', studyMethodTemplateId: 'predict_counterexample_check' });
    expect(onNavigate).toHaveBeenCalledWith(`/classroom/${ROOM_ID}`);
  });

  it('EditDialog 首屏展示意图芯片与 Copilot 入口，手动改写折叠后可展开并沿用 POST /goal', async () => {
    const posted: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith('/api/goal') && init?.method === 'POST') {
        posted.push(JSON.parse(String(init.body)));
        return json({ ok: true });
      }
      return json({});
    });

    const close = vi.fn();
    const saved = vi.fn();
    await using view = scoped(await mountComponent(
      <EditDialog currentGoal="掌握特征值与对角化" close={close} saved={saved} />,
    ));
    expect(document.querySelector('#goal-edit-form')).toBeNull();
    const chip = document.querySelector<HTMLButtonElement>('.goal-dialog-intents .m3-chip')!;
    await clickElement(chip);
    expect(lensOpens.at(-1)?.slot).toBe('companion');
    expect(cites.at(-1)?.text).toContain('掌握特征值与对角化');
    expect(consumePendingCompanionDraft()?.topic).toBe('当前学习目标');
    expect(close).toHaveBeenCalledTimes(1);

    await using manualView = scoped(await mountComponent(
      <EditDialog currentGoal="掌握特征值与对角化" close={vi.fn()} saved={saved} />,
    ));
    const disclosureBtn = manualView.container.querySelector<HTMLButtonElement>('.m3e-disclosure-trigger')!;
    await clickElement(disclosureBtn);
    const textarea = manualView.container.querySelector<HTMLTextAreaElement>('#goal-edit-form textarea')!;
    await setInputValue(textarea, '两周内拿下特征值应用题');
    const saveBtn = manualView.container.querySelector<HTMLButtonElement>('button[form="goal-edit-form"]')!;
    await clickElement(saveBtn);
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
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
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
      if (url.endsWith('/api/me/persona')) return json({ persona: currentPersona });
      return json({});
    });

    await using view = scoped(await mountComponent(<CompanionPersonaCard />));
    await flushMicrotasks(6);
    expect(view.container.querySelector('.me-v2-persona-custom')).toBeNull();

    const chips = [...view.container.querySelectorAll<HTMLButtonElement>('.me-v2-persona-chips .m3-chip')];
    expect(chips).toHaveLength(4);
    await clickElement(chips[0]!);
    await flushMicrotasks(6);
    expect(puts[0]).toEqual({
      persona: { addressAs: '你', tone: 'direct', strictness: 'rigorous', hintPacing: 'direct' },
    });
    expect(chips[0]!.getAttribute('aria-pressed')).toBe('true');

    const copilotBtn = view.container.querySelector<HTMLButtonElement>('.me-v2-card-head button')!;
    await clickElement(copilotBtn);
    expect(lensOpens.at(-1)?.slot).toBe('companion');
    expect(consumePendingCompanionDraft()?.topic).toBe('同伴表达风格');

    await clickElement(view.container.querySelector<HTMLButtonElement>('.m3e-disclosure-trigger')!);
    const noteBox = view.container.querySelector<HTMLTextAreaElement>('.me-v2-persona-custom textarea')!;
    await setInputValue(noteBox, '遇到几何题先帮我画辅助线直觉');
    const saveCustom = view.container.querySelector<HTMLButtonElement>('.me-v2-persona-custom button')!;
    await clickElement(saveCustom);
    await flushMicrotasks(6);
    expect(puts[1]).toEqual({
      persona: {
        addressAs: '你', tone: 'direct', strictness: 'rigorous', hintPacing: 'direct',
        note: '遇到几何题先帮我画辅助线直觉',
      },
    });
  });

  it('GoalsPrefsSection 支持一键呼出 Copilot 带当前目标/偏好上下文，同时保留手动新增偏好', async () => {
    const prefPosts: Record<string, unknown>[] = [];
    const onChanged = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/memory/preferences') && init?.method === 'POST') {
        prefPosts.push(JSON.parse(String(init.body)));
        return json({ ok: true });
      }
      return json({});
    });

    await using view = scoped(await mountComponent(
      <GoalsPrefsSection
        directives={{
          goal: { text: '期末稳过微积分', witnessId: 'g1' },
          items: [{
            id: 'p1', rev: 1, accessEpoch: '0', kind: 'preference', text: '先给提示不直接给答案', held: false,
          }],
        }}
        onCorrect={vi.fn(async () => {})}
        onForget={vi.fn(async () => {})}
        onChanged={onChanged}
        onToggleHold={vi.fn(async () => {})}
      />,
    ));

    const copilotBtn = view.container.querySelector<HTMLButtonElement>('.mn-section-head button')!;
    await clickElement(copilotBtn);
    expect(lensOpens.at(-1)?.slot).toBe('companion');
    expect(cites.at(-1)?.text).toContain('期末稳过微积分');
    expect(cites.at(-1)?.text).toContain('先给提示不直接给答案');
    expect(consumePendingCompanionDraft()?.topic).toBe('我的目标与偏好');

    const addBtn = view.container.querySelector<HTMLButtonElement>('.mn-goal-cell:nth-child(2) button.m3-btn--tonal')!;
    await clickElement(addBtn);
    const prefInput = view.container.querySelector<HTMLInputElement>('.mn-inline-edit input')!;
    await setInputValue(prefInput, '讲解时多举反例');
    await act(async () => { prefInput.form!.requestSubmit(); });
    await flushMicrotasks(6);
    expect(prefPosts).toHaveLength(1);
    expect(prefPosts[0]).toMatchObject({ text: '讲解时多举反例' });
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('GoalsPrefsSection 呼出 Copilot 时严禁泄漏 held 偏好与 refusal 条目', async () => {
    const heldPref = 'SENTINEL_HELD_PREF_NEVER_SEND';
    const refusalText = 'SENTINEL_REFUSAL_NEVER_SEND';
    const heldRefusal = 'SENTINEL_HELD_REFUSAL_NEVER_SEND';
    const activePref = 'SENTINEL_ACTIVE_PREF_ONLY';
    const goalText = 'SENTINEL_GOAL_ONLY';
    const items = [
      ...Array.from({ length: 5 }, (_, idx) => ({
        id: `hp${idx}`, rev: 1, accessEpoch: '0', kind: 'preference' as const,
        text: `${heldPref}_${idx}`, held: true,
      })),
      { id: 'r1', rev: 1, accessEpoch: '0', kind: 'refusal' as const, text: refusalText, held: false },
      { id: 'r2', rev: 1, accessEpoch: '0', kind: 'refusal' as const, text: heldRefusal, held: true },
      { id: 'p1', rev: 1, accessEpoch: '0', kind: 'preference' as const, text: activePref, held: false },
    ];

    await using view = scoped(await mountComponent(
      <GoalsPrefsSection
        directives={{ goal: { text: goalText, witnessId: 'g2' }, items }}
        onCorrect={vi.fn(async () => {})}
        onForget={vi.fn(async () => {})}
        onChanged={vi.fn()}
        onToggleHold={vi.fn(async () => {})}
      />,
    ));

    const copilotBtn = view.container.querySelector<HTMLButtonElement>('.mn-section-head button')!;
    await clickElement(copilotBtn);
    const citeText = cites.at(-1)?.text ?? '';
    const draft = consumePendingCompanionDraft();
    const serializedCites = JSON.stringify(cites);
    const serializedDraft = JSON.stringify(draft);

    expect(cites).toHaveLength(1);
    expect(draft).not.toBeNull();
    expect(citeText).toContain(goalText);
    expect(citeText).toContain(activePref);
    for (const secret of [heldPref, refusalText, heldRefusal]) {
      expect(serializedCites).not.toContain(secret);
      expect(serializedDraft).not.toContain(secret);
    }
  });
});
