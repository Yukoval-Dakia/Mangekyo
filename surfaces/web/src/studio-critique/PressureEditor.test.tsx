// @vitest-environment happy-dom
import { act, useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, setInputValue } from '../__tests__/dom-harness';
import * as transport from '../api';
import { AppShell } from '../shell/AppShell';
import { Fields } from '../textbook/blocks';
import type { Body } from '../textbook/contract';
import * as workbook from '../workbook-v2/api';
import { FocusedQuestionCard } from '../workbook-v2/FocusedQuestionCard';
import { StudioCritiqueSurface } from './StudioCritiqueSurface';

const sentence = '所有请求都会按发送顺序写入缓存';
const counterexampleQuestion = '如果第一条消息在途中重试，最后留下的会是哪一次写入？';
const askLabel = '压测这一句';
const button = (root: Element, label: string) => [...root.querySelectorAll('button')].find(el => el.textContent === label);

async function select(field: HTMLTextAreaElement, start = 0, end = field.value.length) {
  await act(async () => {
    field.focus();
    field.setSelectionRange(start, end);
    field.dispatchEvent(new Event('select', { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal('fetch', async () => Response.json({}));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('MAN-121 原稿选段按去空白后的字符数显示唯一动作，重复句原地修改后只钉第二句，可撤销', async () => {
  const api = vi.spyOn(transport, 'api').mockImplementation(async path => {
    if (path === '/studio-critique/projects') return { projects: [{
      id: 'work', title: '并发设计', kind: 'code', stage: 'spine', brief: { goal: '并发' }, spine: { thesisOrGoal: '次序' },
      summaryMarkdown: '草稿', drafts: [], allowedNextLayers: ['macro'],
    }] };
    return path === '/studio-critique/pressure-test' ? { counterexampleQuestion } : {};
  });
  const view = await mountComponent(<StudioCritiqueSurface />);
  try {
    const field = view.container.querySelector<HTMLTextAreaElement>('textarea')!;
    for (const n of [0, 9, 10, 240, 241]) {
      await setInputValue(field, '  ' + '𠮷'.repeat(n) + '  ');
      await select(field);
      const actions = view.container.querySelectorAll('[aria-label="划选追问"] button');
      expect(actions).toHaveLength(n === 10 || n === 240 ? 1 : 0);
      if (actions.length) expect(actions[0]?.textContent).toBe(askLabel);
    }
    const prefix = '第一稿：' + sentence + '。第二稿：';
    await setInputValue(field, prefix + sentence + '。');
    await select(field, prefix.length, prefix.length + sentence.length);
    expect(api.mock.calls.some(([path]) => path === '/studio-critique/pressure-test')).toBe(false);
    await clickElement(button(view.container, askLabel)!);
    expect(api).toHaveBeenCalledWith('/studio-critique/pressure-test', {
      method: 'POST', body: { projectKind: 'code', selectedSpan: sentence, draftBody: field.value },
    });
    expect(view.container.querySelectorAll('.pressure-note')).toHaveLength(1);
    expect(view.container.querySelector('.pressure-note')?.textContent).toContain(counterexampleQuestion);
    expect(field.value.slice(field.selectionStart, field.selectionEnd)).toBe(sentence);
    const revision = '我只在同一连接内保证顺序';
    await setInputValue(field, prefix + revision + '。');
    await clickElement(button(view.container, '钉住这句')!);
    expect(field.value).toBe(prefix + '[pin:' + revision + '] ' + revision + '。');
    await clickElement(button(view.container, '撤销图钉')!);
    expect(field.value).toBe(prefix + revision + '。');
    await clickElement(button(view.container, '收起追问')!);
    expect(view.container.querySelector('.pressure-note')).toBeNull();
  } finally {
    await view.unmount();
  }
});

function Workbook({ code = false }: { code?: boolean }) {
  const [answer, setAnswer] = useState(sentence);
  const [scratch, setScratch] = useState('原有草稿');
  const question = code
    ? { kind: 'bank' as const, codeSandbox: true, codeLanguage: 'python' as const }
    : { kind: 'rubric' as const, rubricVersion: 'v1' };
  return <FocusedQuestionCard paperId="paper" paperRev={3} index={0} total={1}
    question={{ ...question, id: 'q', prompt: '阐明你的假设' }} answer={answer}
    onAnswer={(_, next) => setAnswer(next)} scratch={scratch} onScratchChange={setScratch} submitted={false} />;
}

it.each([false, true])('MAN-121 主观题和代码题均按当前卷版、题项登记受助，图钉留在演草纸 code=%s', async code => {
  vi.spyOn(transport, 'api').mockResolvedValue({});
  const exposure = vi.spyOn(workbook, 'recordHintExposure').mockResolvedValue({
    recorded: true, id: 'help', itemId: 'q', paperRev: 3, level: 'hint_l1', counterexampleQuestion,
  });
  const view = await mountComponent(<Workbook code={code} />);
  try {
    const field = view.container.querySelector('textarea')!;
    await select(field);
    expect(exposure).not.toHaveBeenCalled();
    await clickElement(button(view.container, askLabel)!);
    expect(exposure).toHaveBeenCalledTimes(1);
    expect(exposure).toHaveBeenCalledWith('paper', {
      itemId: 'q', paperRev: 3, level: 'hint_l1', companionPrompt: true,
      pressureTest: { selectedSpan: sentence, draftBody: sentence, projectKind: code ? 'code' : 'essay' },
    });
    await clickElement(button(view.container, '钉到演草纸')!);
    expect(field.value).toBe(sentence);
    const scratchButton = [...view.container.querySelectorAll('button')].find(el => el.textContent?.startsWith('草稿纸'));
    await clickElement(scratchButton!);
    expect(view.container.querySelector<HTMLTextAreaElement>('[aria-label="本题演草纸"]')?.value)
      .toBe('原有草稿\n[pin:' + sentence + ']');
  } finally {
    await view.unmount();
  }
});

it('MAN-121 受助回执不属于本题时不展示追问', async () => {
  vi.spyOn(transport, 'api').mockResolvedValue({});
  vi.spyOn(workbook, 'recordHintExposure').mockResolvedValue({
    recorded: true, id: 'help', itemId: 'other', paperRev: 3, level: 'hint_l1', counterexampleQuestion,
  });
  const view = await mountComponent(<Workbook />);
  try {
    await select(view.container.querySelector('textarea')!);
    await clickElement(button(view.container, askLabel)!);
    expect(view.container.textContent).not.toContain(counterexampleQuestion);
    expect(view.container.textContent).toContain('重新划选');
  } finally {
    await view.unmount();
  }
});

function Paragraph() {
  const [body, setBody] = useState<Body>({ kind: 'text', text: sentence });
  return <Fields body={body} change={setBody} />;
}

it('MAN-121 窄屏经桌面透镜同伴槽展示同一张轻卡，教材原段落可钉', async () => {
  const media = window.matchMedia('(max-width: 1px)');
  vi.spyOn(window, 'matchMedia').mockReturnValue(media);
  vi.spyOn(transport, 'api').mockImplementation(async path => path === '/studio-critique/pressure-test'
    ? { counterexampleQuestion } : { pause: { active: false }, state: {}, turns: [] });
  const view = await mountComponent(
    <AppShell active="/materials" route="/materials" breadcrumb={['材料']} settings={undefined} materials={[]}
      onNavigate={vi.fn()} onSavedMaterial={vi.fn()} onOpenSettings={vi.fn()} running={false}
      chats={{ data: [], error: false, reload: vi.fn() }}><Paragraph /></AppShell>,
  );
  try {
    const field = view.container.querySelector('textarea')!;
    await select(field);
    await clickElement(button(view.container, askLabel)!);
    await act(async () => { await vi.dynamicImportSettled(); });
    const slot = document.querySelector('[role="tabpanel"][aria-label="同伴"]')!;
    expect(slot.querySelector('.pressure-note')?.textContent).toContain(counterexampleQuestion);
    expect(document.querySelectorAll('.pressure-note')).toHaveLength(1);
    await clickElement(button(slot, '钉住这句')!);
    expect(field.value).toBe('[pin:' + sentence + '] ' + sentence);
  } finally {
    await view.unmount();
  }
});
