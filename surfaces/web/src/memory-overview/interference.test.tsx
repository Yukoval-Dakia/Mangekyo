// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { mountComponent } from '../__tests__/dom-harness.ts';
import { ConceptDetailPanel } from '../knowledge-graph/ConceptDetailPanel.tsx';
import { normalizeKnowledgeGraphResponse } from '../knowledge-graph/normalize.ts';
import { CarePauseContext } from '../shell/care-pause.ts';
import { MemoryOverviewPanel } from './MemoryOverviewPanel.tsx';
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

it('MAN-385 成长线逐字段接受最新快照，撤权、暂缓和静音后移除检查动作', async () => {
  const habit = {
    id: 'h', errorStage: 'reading', label: 'legacy', conceptIds: ['c'], confidenceNote: 'note', preStartHint: 'test-hint',
  };
  const alert = { id: 'a', conceptId: 'c', counterexampleTarget: 'internal-only', promptExcerpt: 'test-question' };
  const metacognitivePatterns = { metacognitiveHabits: [habit], masteryIllusionAlerts: [alert] };
  const snapshot = (patch: object) => normalizeOverview({ memoryNetwork: {}, metacognitivePatterns, ...patch });
  const empty = { metacognitiveHabits: [], masteryIllusionAlerts: [] };
  for (const invalid of [null, {}, false, [null]]) {
    expect(snapshot({ metacognitiveHabits: invalid, masteryIllusionAlerts: invalid }).metacognitivePatterns).toMatchObject(empty);
  }
  const panel = (patch: object) => <MemoryOverviewPanel fetchJson={async () => snapshot(patch)} initialComparisons={null} />;
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 404 }));
  const view = await mountComponent(panel({}));
  const checks = () => Array.from(view.container.querySelectorAll('.mn-growth-check'), el => el.textContent);
  try {
    expect(checks()).toEqual([expect.stringContaining(habit.preStartHint)]);
    let paused = false;
    const fetchJson = async () => snapshot({ carePaused: paused });
    const live = (active: boolean) => (
      <CarePauseContext.Provider value={{ active, apply: vi.fn(), refresh: vi.fn() }}>
        <MemoryOverviewPanel fetchJson={fetchJson} initialComparisons={null} />
      </CarePauseContext.Provider>
    );
    await view.rerender(live(false));
    expect(checks()).toHaveLength(1);
    await view.rerender(live(true));
    expect(checks()).toHaveLength(0);
    paused = true;
    await view.rerender(<></>);
    await view.rerender(live(true));
    expect(checks()).toHaveLength(0);
    paused = false;
    await view.rerender(live(false));
    expect(checks()).toHaveLength(1);
    await view.rerender(panel({ metacognitiveHabits: [] }));
    expect(checks()).toEqual([expect.stringContaining(alert.promptExcerpt)]);
    expect(view.container.textContent).not.toContain(alert.counterexampleTarget);
    const weaknessSummary = { status: 'ready', sampleCount: 3, topErrorStages: [{ stage: 'modeling', label: 'x', count: 3 }] };
    await view.rerender(panel({ weaknessSummary, memoryNetwork: { heldIds: ['other'] },
      metacognitiveHabits: [{ ...habit, conceptIds: [] }] }));
    expect(checks()).toEqual([expect.stringContaining(habit.preStartHint)]);
    expect(view.container.querySelector('.mn-digest .mn-tag')).toBeTruthy();
    for (const patch of [
      empty, { memoryNetwork: { heldIds: ['c'] } }, { weaknessSummary, carePaused: true }, { weaknessSummary, calmShieldActive: true },
      { weaknessSummary, examDecay: { nodes: [], calmShieldActive: true } },
      { metacognitiveHabits: [], masteryIllusionAlerts: [{ ...alert, promptExcerpt: ' ' }] },
    ]) {
      await view.rerender(panel(patch));
      expect(view.container.querySelector('.mn-digest')).toBeNull();
      await view.rerender(panel({ masteryIllusionAlerts: [] }));
      expect(checks()).toEqual([expect.stringContaining(habit.preStartHint)]);
    }
  } finally { await view.unmount(); fetch.mockRestore(); }
});
