// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { mountComponent } from '../__tests__/dom-harness.ts';
import { ConceptDetailPanel } from '../knowledge-graph/ConceptDetailPanel.tsx';
import { normalizeKnowledgeGraphResponse } from '../knowledge-graph/normalize.ts';
import { normalizeOverview } from './memory-overview-data.ts';
import { ThreadCardsSection } from './ThreadCardsSection.tsx';

it.each([
  ['retrieval', 'observed', false, '易与相邻概念串台 · 下次放在一起对照辨析更稳'],
  ['encoding', 'observed', false, '刚混学相近概念易冲淡 · 隔天分开复习更稳'],
  [undefined, 'observed', false, null], ['retrieval', 'observed', true, null],
  ['encoding', 'prior_belief', false, null], ['retrieval', 'unknown', false, null],
] as const)('MAN-349 我与图谱只显示一条实测解释 (%s, %s, 保护 %s)', async (interferenceKind, beliefState, suppressedByCalmShield, label) => {
  const examDecay = { nodes: [{ id: 'a', suppressedByCalmShield }] };
  const mastery = { status: 'fragile', interferenceKind, beliefState };
  const thread = {
    conceptId: 'a', title: '移项', status: 'shaky' as const, statusText: '',
    attempts: [], misconceptions: [], neighbors: [], evidenceHrefs: [],
  };
  const overview = normalizeOverview({ examDecay, conceptProfiles: [{ ...thread, ...mastery }] });
  const { nodes } = normalizeKnowledgeGraphResponse({ examDecay, nodes: [{ id: 'a', mastery }] });
  if (!label) {
    expect(overview.conceptProfiles?.[0]).not.toHaveProperty('interferenceKind');
    expect(nodes[0]?.mastery).not.toHaveProperty('interferenceKind');
  }
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null, { status: 404 }));
  const view = await mountComponent(<>
    <ThreadCardsSection threads={[thread]} conceptProfiles={overview.conceptProfiles} examDecay={overview.examDecay}
      hypothesisActions={new Map()} onToggleHold={vi.fn()} onCorrect={vi.fn()} onForget={vi.fn()} />
    <ConceptDetailPanel node={nodes[0]!} nodes={nodes} edges={[]} pending={[]} showTitle onSelectNode={vi.fn()} />
  </>);
  try {
    for (const panel of ['.mn-thread', '.kg-detail-body']) {
      const tags = view.container.querySelector(panel)!.querySelectorAll('[data-interference-kind]');
      expect(Array.from(tags, tag => [tag.getAttribute('data-interference-kind'), tag.textContent]))
        .toEqual(label ? [[interferenceKind, label]] : []);
    }
  } finally { await view.unmount(); fetch.mockRestore(); }
});
