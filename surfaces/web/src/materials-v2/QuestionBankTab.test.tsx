// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, setInputValue } from '../__tests__/dom-harness';
import * as transport from '../api';
import * as lifecycle from '../deletion-watermark';
import { MaterialsPage } from '../materials-page';

afterEach(() => {
  vi.restoreAllMocks();
  history.replaceState(null, '', '/materials');
});

it.each([
  ['auto', { mode: 'concept_gap' }],
  ['concept:concept-a', { mode: 'concept_gap', conceptId: 'concept-a' }],
  ['subject:物理', { mode: 'concept_gap', subject: '物理' }],
  ['mistake:paper-a:q1', { mode: 'mistake_variant', attemptId: 'attempt-a', mistakeItemId: 'q1', sourceQuestionId: 'source-a' }],
  ['mistake:paper-b:q2', { mode: 'concept_gap', attemptId: 'attempt-b', mistakeItemId: 'q2' }],
])('submits exactly the selected authoring direction %s from Materials', async (selection, expected) => {
  history.replaceState(null, '', '/materials?tab=papers');
  vi.spyOn(lifecycle, 'synchronizeDeletion').mockResolvedValue('0');
  vi.spyOn(transport, 'api').mockImplementation(async path => {
    if (path === '/knowledge/graph?purpose=teaching') return { nodes: [{ id: 'concept-a', title: '动量', discipline: '物理' }] };
    if (path === '/iqdb/questions') return { questions: [] };
    if (path === '/review') return [
      { paperId: 'paper-a', questionId: 'q1', prompt: '动量计算错题', attemptId: 'attempt-a', sourceRef: { id: 'source-a', rev: 1 } },
      { paperId: 'paper-b', questionId: 'q2', prompt: '运动分析错题', attemptId: 'attempt-b' },
    ];
    return [];
  });
  vi.spyOn(transport, 'listDurableJobs').mockResolvedValue([]);
  const submit = vi.spyOn(transport, 'authorIqdbQuestions').mockResolvedValue({
    source: 'ai_authored',
    questions: [{
      id: 'new-a', prompt: '复习动量', href: '/materials/records/new-a', verificationStatus: 'unverified_ai',
      verification: { status: 'unverified', method: 'none', summary: '独立盲解完成 1/2 路。待人工核验。' },
    }],
  });
  const view = await mountComponent(<MaterialsPage materials={[]} onNavigate={vi.fn()} onCaptureMaterial={vi.fn()} />);
  const button = (label: string) => [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === label)!;
  try {
    await clickElement(button('AI 补题'));
    const target = document.querySelector<HTMLSelectElement>('.mv2-author-field select')!;
    expect(target.value).toBe('auto');
    expect(target.selectedOptions[0]?.textContent).toBe('自动按当前缺口补题');
    if (selection !== 'auto') await setInputValue(target, selection);
    await clickElement(button('立即补题'));
    expect(submit).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledWith({
      requestId: expect.any(String), count: 2, issuePaper: false, format: expect.any(String), ...expected,
    });
    expect(document.body.textContent).toContain('独立盲解完成 1/2 路。待人工核验。');
  } finally {
    await view.unmount();
  }
});
