// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import type { Turn, TurnWorkspaceWitness } from '../api';
import { clickElement, mountComponent } from '../__tests__/dom-harness';
import { TurnFootnote } from './AgentThinkingSteps';
import { resolveTurnCitations, transformCitationsToMarkdown } from './inline-citations';

const materialId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const intakeId = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const otherId = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const title = '浙江物理笔记：不等距双杆导轨与广义守恒';
const href = `/materials/saved/${materialId}`;
const material = { id: materialId, type: 'activity.textMaterial', rev: 1, epoch: '0', title };
const intake = { id: intakeId, type: 'activity.intakeDocument', rev: 2, epoch: '0', title };
const turn = (workspaceBasis: TurnWorkspaceWitness[], message = ''): Turn => ({
  action: 'companion_reply', model: 'test', rationale: '', reads: [], evidenceIds: [], workspaceBasis, message,
});

describe('MAN-313 同伴回复依据', () => {
  it.each(['activity.intakeDocument', 'capture.intakeDocument'])('%s 与原件共用标题、链接和引用编号', type => {
    const doc = { ...intake, type, title: ` ${title} ` };
    for (const basis of [[material, doc], [doc, material]]) {
      const message = `先看[[cite:${intakeId}]]，再看[[cite:${materialId}]]。`;
      const resolved = resolveTurnCitations({
        ...turn(basis, message), reads: [{ id: intakeId, title, text: '' }, { id: materialId, title, text: '' }],
      });
      expect(resolved.all).toEqual([expect.objectContaining({ badge: '原件', label: title, href })]);
      expect(resolved.cited).toHaveLength(1);
      expect(resolved.background).toEqual([]);
      expect(resolved.byId.get(intakeId)).toBe(resolved.byId.get(materialId));
      expect(transformCitationsToMarkdown(message, resolved.byId)).toBe(
        `先看[1](#mk-cite-${intakeId})，再看[1](#mk-cite-${materialId})。`,
      );
    }
    const standalone = resolveTurnCitations(turn([{ ...doc, materialId }], `[[cite:${materialId}]]`));
    expect(standalone.all[0]).toMatchObject({ badge: '原件', label: title, href });
    expect(standalone.cited).toHaveLength(0);
  });

  it('优先匹配原件标识，保留不同标识的同名笔记和其他同名记录', () => {
    const basis = [
      { ...intake, title: '旧标题', materialId }, material, { ...material, id: otherId },
      { ...material, id: 'note', type: 'activity.organizerNote' },
    ];
    expect(resolveTurnCitations(turn(basis)).all.map(chip => [chip.badge, chip.label, chip.href])).toEqual([
      ['原件', title, href], ['原件', title, `/materials/saved/${otherId}`], ['笔记', title, null],
    ]);
    expect(resolveTurnCitations(turn([material, { ...material, id: otherId }, intake])).all).toHaveLength(3);
  });

  it('未知类型使用中文兜底，学习者自己的英文标题仍原样保留', () => {
    const future = { id: otherId, type: 'capture.someFutureType', rev: 1, epoch: '0' };
    const { all } = resolveTurnCitations(turn([future, { ...future, id: 'unlinked', title: 'Physics notes' }]));
    expect(all[0]).toMatchObject({ badge: '学习资料', label: '学习资料' });
    expect(all[1]).toMatchObject({ badge: '学习资料', label: 'Physics notes', href: null });
  });

  it('预览、总数和详情都只算一次，打开原件跳到已存材料', async () => {
    const onNavigate = vi.fn();
    const basis = [
      intake, { ...intake, type: 'capture.intakeDocument', id: otherId }, material,
      { ...material, id: 'concept', type: 'content.asset', kind: 'concept', title: '机械能' },
      { ...material, id: 'goal', type: 'activity.studyGoal', title: '复习守恒定律' },
    ];
    const view = await mountComponent(<TurnFootnote turn={turn(basis)} onNavigate={onNavigate} />);
    try {
      const line = view.container.querySelector('.companion-footnote-line')!;
      expect(line.textContent).toContain(`原件·${title} · 概念·机械能等 3 项`);
      expect(line.textContent).not.toContain('intakeDocument');
      await clickElement(line.querySelector('button')!);
      expect(view.container.querySelectorAll('.companion-footnote-tabs button')).toHaveLength(3);
      const link = view.container.querySelector('a.companion-footnote-jump')!;
      expect(link.getAttribute('href')).toBe(href);
      await clickElement(link);
      expect(onNavigate).toHaveBeenCalledWith(href);
    } finally {
      await view.unmount();
    }
  });

  it('未解析出原件标识的旧交入依据保留记录详情链接，合并到原件后保留交入读取摘录', async () => {
    const legacy = resolveTurnCitations(turn([intake]));
    expect(legacy.all[0]).toMatchObject({ badge: '原件', id: intakeId, href: `/materials/records/${intakeId}` });

    const externalSource = { id: otherId, type: 'capture.source', kind: 'external', rev: 1, epoch: '0', title: '网页摘录' };
    const voiceSource = { id: intakeId, type: 'capture.source', kind: 'voice', rev: 1, epoch: '0', title: '口述复盘' };
    expect(resolveTurnCitations(turn([externalSource, voiceSource])).all.map(chip => chip.href)).toEqual([
      `/materials/records/${otherId}`, `/materials/saved/${intakeId}`,
    ]);

    const excerpt = '两杆满足 L1*v1 = L2*v2 时回路感应电动势为零。';
    const mergedTurn: Turn = {
      ...turn([material, intake]),
      reads: [{ id: intakeId, title, text: excerpt }],
    };
    const view = await mountComponent(<TurnFootnote turn={mergedTurn} />);
    try {
      await clickElement(view.container.querySelector('.companion-footnote-line button')!);
      expect(view.container.textContent).toContain(excerpt);
      expect(view.container.querySelector('a.companion-footnote-jump')?.getAttribute('href')).toBe(href);
    } finally {
      await view.unmount();
    }
  });
});
