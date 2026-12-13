// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness';
import * as transport from '../api';
import * as lifecycle from '../deletion-watermark';
import { MaterialsPage } from '../materials-page';

afterEach(() => {
  vi.restoreAllMocks();
  history.replaceState(null, '', '/materials');
});

const conceptId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
it.each([
  ['自动', '', { mode: 'concept_gap' }],
  ['概念', '动量', { mode: 'concept_gap', conceptId }],
  ['学科', '物理', { mode: 'concept_gap', subject: '物理' }],
  ['近期错题', '原卷错题 · 动量计算错题', {
    mode: 'mistake_variant', attemptId: 'attempt-a', mistakeItemId: 'q1', sourceQuestionId: 'source-a',
  }],
  ['近期错题', '原卷错题 · 运动分析错题', { mode: 'concept_gap', attemptId: 'attempt-b', mistakeItemId: 'q2' }],
] as const)('MAN-333 按%s补题，提交所选的「%s」', async (direction, choice, expected) => {
  history.replaceState(null, '', '/materials?tab=papers');
  vi.spyOn(lifecycle, 'synchronizeDeletion').mockResolvedValue('0');
  vi.spyOn(transport, 'api').mockImplementation(async path => {
    if (direction === '自动' && path === '/knowledge/graph?purpose=teaching') return { nodes: [] };
    if (direction === '自动' && path === '/review') return [];
    if (path === '/knowledge/graph?purpose=teaching') return { nodes: [
      ...['力', '速度', '加速度', '位移', '能量', '功'].map((title, i) => ({ id: 'concept-' + i, title })),
      { id: conceptId, title: '动量 ' + conceptId, discipline: '物理' },
    ] };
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
    const auto = button('按当前缺口自动补');
    const field = auto.closest('fieldset')!;
    expect(auto.getAttribute('aria-pressed')).toBe('true');
    if (!choice) {
      expect(field.querySelectorAll('button')).toHaveLength(1);
    } else {
      if (direction === '学科') {
        await clickElement(button('概念'));
        await clickElement(button('展开更多'));
        await clickElement(button('动量'));
        expect(button('立即补题').disabled).toBe(false);
      }
      await clickElement(button(direction));
      expect(button('立即补题').disabled).toBe(true);
      if (direction === '学科') {
        await clickElement(button('概念'));
        expect(field.textContent).not.toContain('动量');
        await clickElement(button(direction));
      }
      if (direction === '概念') {
        expect(field.querySelectorAll('.mv2-author-choices .m3-chip')).toHaveLength(6);
        expect(field.textContent).not.toContain(choice);
        await clickElement(button('展开更多'));
      }
      const chip = [...field.querySelectorAll('button')].find(b => b.textContent === choice)!;
      await clickElement(chip);
      expect(chip.getAttribute('aria-pressed')).toBe('true');
      expect(auto.getAttribute('aria-pressed')).toBe('false');
      expect(field.innerHTML).not.toMatch(/01ARZ3NDEKTSV4RRFFQ69G5FAV|concept-|paper-a|mistake:|subject:/);
    }
    await clickElement(button('立即补题'));
    expect(submit).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledWith({
      requestId: expect.any(String), count: 2, issuePaper: false, format: expect.any(String), ...expected,
    });
    expect(document.body.textContent).toContain('已完成 1/2 次答案核对。待人工核验。');
  } finally {
    await view.unmount();
  }
});

it('MAN-292 教学授权与上次提交的内容冲突时不再重复提示开放原件', async () => {
  history.replaceState(null, '', '/materials?tab=papers');
  vi.spyOn(lifecycle, 'synchronizeDeletion').mockResolvedValue('0');
  vi.spyOn(transport, 'listDurableJobs').mockResolvedValue([]);
  const id = '01KFS4AAA00000000000000003';
  const conflict = '教学授权和上次提交的不同，请刷新后重试。';
  vi.spyOn(transport, 'api').mockImplementation(async (path, init) => {
    if (path === '/iqdb/questions') return { questions: [
      { id, rev: 1, title: '单题', prompt: '求值', status: 'release_ready', teachingAuthorized: false,
        verificationSummary: '题干与评分要求仍需复核；Python 验算通过。待人工核验。' },
    ] };
    if (path === `/iqdb/questions/${id}/teaching`) {
      const body = init?.body as { includeSourceMaterial?: boolean };
      throw new transport.ApiError(409, body.includeSourceMaterial ? conflict : '题目来源未授权教学用途，请先开放对应来源材料的教学权限。');
    }
    return [];
  });
  const view = await mountComponent(<MaterialsPage materials={[]} onNavigate={vi.fn()} onCaptureMaterial={vi.fn()} />);
  const button = (label: string) => [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === label);
  try {
    expect(document.body.textContent).toContain('题干与评分要求仍需复核。待人工核验。');
    expect(document.body.textContent).toContain('查看来源');
    await clickElement(button('允许用于出题与练习')!);
    const confirm = '确认同时开放来源原件与本题';
    await clickElement(button(confirm)!);
    expect(document.body.textContent).toContain(conflict);
    expect(button(confirm)).toBeUndefined();
  } finally {
    await view.unmount();
  }
});
