// @vitest-environment happy-dom
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { clickElement, mountComponent, setInputValue } from '../__tests__/dom-harness.ts';
import * as transport from '../api.ts';
import type { Settings } from '../api.ts';
import { CompanionCorePane } from './DeskLens.tsx';

const stubSettings: Settings = {
  activeProviderId: 'p1', accountRevision: '00000000-0000-4000-8000-000000000001',
  baseUrl: 'http://127.0.0.1/v1',
  model: 'gpt-4o',
  protocol: 'openai',
  reasoningEffort: 'low',
  hasKey: true,
  hasExaKey: false,
  allowSearch: false,
  mcpServers: [],
  providers: [{
    id: 'p1', label: 'Local Test', protocol: 'openai', baseUrl: 'http://127.0.0.1/v1',
    model: 'gpt-4o', reasoningEffort: 'low', hasKey: true, accountRevision: '00000000-0000-4000-8000-000000000001',
  }],
};

it('MAN-214 先看原答与新值，取消不写，确认后核对服务端修订再告知已保存', async () => {
  const edit = { expectedRev: 2, text: 'B', draftId: 'draft-q-1', requestId: 'confirm-1', companionBasis: { materialEpoch: '0', intakeEpoch: '0' } };
  const proposal = { materialId: 'paper', title: '期末练习', number: '3', original: 'D', edit };
  const send = vi.spyOn(transport, 'api').mockImplementation(async path => {
    if (path === '/care/support') return { pause: { active: false } };
    if (path === '/strategic/alignment') return { campaignArc: { phase: 'steady' } };
    if (path === '/sessions') return { kind: 'intake-correction', proposal };
    if (path === '/materials/paper/correction') return {
      id: 'paper', revision: 3, questionCards: [{ draftId: edit.draftId, studentAnswer: { text: 'B', learnerCorrected: true } }],
    };
    throw new Error(path);
  });
  const view = await mountComponent(<CompanionCorePane mode="page" settings={stubSettings} />);
  const form = view.container.querySelector<HTMLFormElement>('form.chat-composer')!;
  const input = form.querySelector('textarea')!;
  const submit = () => act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  const prompt = () => view.container.querySelector('[aria-label="核对原答"]');
  const button = (text: string) => Array.from(prompt()!.querySelectorAll('button')).find(b => b.textContent === text)!;
  try {
    await setInputValue(input, '第 3 题原答应是 B');
    await submit();
    expect(prompt()?.textContent).toContain('《期末练习》第 3 题');
    expect(prompt()?.textContent).toContain('原答为 D，要更正为 B');
    await clickElement(button('取消'));
    expect(prompt()).toBeNull();
    expect(input.value).toBe('第 3 题原答应是 B');
    expect(send.mock.calls.map(([path]) => path)).toEqual(['/care/support', '/strategic/alignment', '/sessions']);
    await submit();
    await clickElement(button('确认更正原答'));
    expect(send).toHaveBeenLastCalledWith('/materials/paper/correction', { method: 'POST', body: edit });
    expect(view.container.textContent).toContain('第 3 题原答已更正为 B');
    expect(input.value).toBe('');
    expect(prompt()).toBeNull();
  } finally {
    await view.unmount();
    send.mockRestore();
  }
});
