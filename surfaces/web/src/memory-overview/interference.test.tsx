// @vitest-environment happy-dom
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { clickElement, mountComponent, scoped } from '../__tests__/dom-harness.ts';
import { ConceptDetailPanel } from '../knowledge-graph/ConceptDetailPanel.tsx';
import { normalizeKnowledgeGraphResponse } from '../knowledge-graph/normalize.ts';
import { CarePauseContext } from '../shell/care-pause.ts';
import { MemoryOverviewPanel } from './MemoryOverviewPanel.tsx';
import { normalizeOverview, summarizeCalibrationScorecard } from './memory-overview-data.ts';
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
  using fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null, { status: 404 }));
  await using view = scoped(await mountComponent(<>
    <ThreadCardsSection threads={[thread]} conceptProfiles={overview.conceptProfiles} examDecay={overview.examDecay}
      hypothesisActions={new Map()} onToggleHold={vi.fn()} onCorrect={vi.fn()} onForget={vi.fn()} />
    <ConceptDetailPanel node={nodes[0]!} nodes={nodes} edges={[]} pending={[]} showTitle onSelectNode={vi.fn()} />
  </>));
  for (const panel of ['.mn-thread', '.kg-detail-body']) {
    const tags = view.container.querySelector(panel)!.querySelectorAll('[data-interference-kind]');
    expect(Array.from(tags, tag => [tag.getAttribute('data-interference-kind'), tag.textContent]))
      .toEqual(label ? [[interferenceKind, label]] : []);
  }
});

it('MAN-418 场景预览逐条核对版本，切换、暂缓和读取失败时隔离全局偏好', async () => {
  const late = Promise.withResolvers<Response>();
  using fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async path => {
    const surface = new URL(String(path), location.href).searchParams.get('surface');
    if (!surface) return new Response(null, { status: 404 });
    if (surface === 'textbook') return late.promise;
    const item = (factId: string, rev: number, text: string) => ({ factId, rev, text, sourceLabel: '偏好', surfacesVisible: [surface] });
    const items = surface === 'today' ? [item('a', 2, '选中正文'), item('b', 1, '失效正文')] : [];
    const causes = surface === 'faculty_orchestrator' ? ['purpose_denied', 'save_only'] : ['budget'];
    return Response.json({ surface, totalEstimatedTokens: items.length, blocks: items.length ? [{ id: 'B2', items, renderedText: '预览' }] : [],
      omissions: causes.map(cause => ({ blockId: 'B2', cause, count: 1, reason: '未选正文' })) });
  });
  const panel = (rev: number, heldIds: string[] = []) => {
    const keypoints = ['a', 'b'].map(id => ({ factRef: { id, rev }, lane: 'hard', topic: 'preference', text: '全局正文' }));
    const directives = { items: [{ id: 'b', kind: 'preference', text: '全局正文' }] };
    const fetchJson = async () => normalizeOverview({ memoryNetwork: { heldIds, keypoints, directives } });
    return <MemoryOverviewPanel fetchJson={fetchJson} initialComparisons={null} />;
  };
  await using view = scoped(await mountComponent(panel(2)));
  const card = view.container.querySelector('.mn-preview')!;
  const select = (i: number) => clickElement(card.querySelectorAll('[role=radio]')[i]!);
  const rows = () => Array.from(card.querySelectorAll('.mn-keypoint-text'), el => el.textContent);
  expect(rows()).toEqual([]);
  await select(4);
  await clickElement(card.querySelector('.mn-collapse-toggle')!);
  expect(card.querySelectorAll('.mn-omission-ledger li')).toHaveLength(2);
  expect(card.textContent).not.toMatch(/全局正文|未选正文/);
  await select(2);
  await select(3);
  await act(async () => late.resolve(Response.json({ surface: 'textbook', blocks: [], omissions: [], totalEstimatedTokens: 0 })));
  expect(rows()).toEqual(['选中正文']);
  await view.rerender(panel(2, ['a']));
  expect(rows()).toEqual([]);
  await view.rerender(panel(2, ['b']));
  expect(rows()).toEqual(['选中正文']);
  await view.rerender(panel(3, ['b']));
  expect(card.textContent).toContain('我的偏好');
  expect(rows()).toEqual([]);
  fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await select(1);
  expect(card.querySelector('[role=alert]')).toBeTruthy();
  expect(view.container.querySelector('.mn-directive')?.textContent).toContain('全局正文');
  const retry = () => clickElement(card.querySelector('.mn-surface-meta button')!);
  for (const invalid of [{ totalEstimatedTokens: null }, { blocks: [{ id: 'B2', items: [] }] },
    { omissions: [{ blockId: 'B2', cause: 'budget', count: -1 }] }]) {
    fetch.mockResolvedValueOnce(Response.json({ surface: 'classroom', blocks: [], omissions: [], totalEstimatedTokens: 0, ...invalid }));
    await retry();
    expect(card.querySelector('[role=alert]')).toBeTruthy();
  }
  await retry();
  expect(card.querySelector('.mn-surface-matrix')).toBeTruthy();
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
  using fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 404 }));
  await using view = scoped(await mountComponent(panel({})));
  const checks = () => Array.from(view.container.querySelectorAll('.mn-growth-check'), el => el.textContent);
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
});

function comparison(low: number, high: number, hits: [number, number], eligible = low + high) {
  const scored = low + high;
  return {
    verdict: eligible === scored ? 'keep_active' : 'insufficient_sample',
    recorded: { eligible, scored, brier: 0.189, calibrationError: 0.048, probabilityCoverage: 0.75 },
    shadow: { eligible, scored, brier: 0.9, calibrationError: 0.8 },
    calibrationCurve: [2, 8].map((binIndex, i) => {
      const recordedCount = i ? high : low;
      return {
        binIndex, from: binIndex / 10, through: (binIndex + 1) / 10, label: i ? '80%–90%' : '20%–30%',
        recordedCount, recordedMeanPredicted: i ? 0.802 : 0.206, recordedObservedRate: hits[i]! / recordedCount,
        shadowCount: i ? low : high, shadowMeanPredicted: i ? 0.89 : 0.21, shadowObservedRate: i ? 0 : 1,
      };
    }),
  };
}

it('MAN-386 以报告内原预测计分数为分母，按作答加权后才舍入', () => {
  const paired = comparison(10, 10, [3, 8]);
  expect(summarizeCalibrationScorecard(paired)).toMatchObject({
    state: 'ready', sampleCount: 20, meanPredictedPct: 50, observedRatePct: 55, ecePct: 4.8, brier: 0.189,
    bars: [{ count: 10, predicted: 0.206 }, { count: 10, predicted: 0.802 }],
  });
  expect(summarizeCalibrationScorecard(comparison(2, 21, [1, 6], 30))).toMatchObject({
    state: 'ready', sampleCount: 23, meanPredictedPct: 75, observedRatePct: 30,
  });
  paired.calibrationCurve.pop();
  expect(summarizeCalibrationScorecard(paired).state).toBe('empty');
});

it('MAN-386 仅充分样本展示可展开分档，影子或失败只回退到有效核对次数', async () => {
  const small = comparison(1, 1, [0, 1]);
  small.calibrationCurve.forEach(bin => { bin.recordedMeanPredicted = bin.from; });
  expect(summarizeCalibrationScorecard(small)).toEqual({ state: 'counts', sampleCount: 2, correct: 1 });
  const shadow = comparison(10, 10, [3, 8]);
  shadow.recorded.scored = 0;
  shadow.calibrationCurve.forEach(bin => { bin.recordedCount = 0; });
  expect(summarizeCalibrationScorecard(shadow).state).toBe('empty');
  const counts = { status: 'available', totalReconciliations: 9, confirmed: 3, missed: 1 };
  const panel = (key: string, calibration?: object) =>
    <MemoryOverviewPanel key={key} initialOverview={normalizeOverview({ calibration })} />;
  let report: ReturnType<typeof comparison> | null = small;
  using fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async url =>
    String(url).includes('/retention/comparisons') && report ? Response.json(report) : new Response(null, { status: 503 }));
  await using view = scoped(await mountComponent(panel('small')));
  const card = () => view.container.querySelector('.mn-cal-card');
  const numbers = () => card()?.querySelector('.mn-sub')?.textContent?.match(/\d+%?/g);
  expect(numbers()).toEqual(['2', '1']);
  expect(card()?.querySelector('details')).toBeNull();
  report = comparison(10, 10, [3, 8]);
  await view.rerender(panel('paired'));
  expect(numbers()).toEqual(['20', '50%', '55%']);
  const details = card()!.querySelector('details')!;
  expect(details.open).toBe(false);
  expect(details.querySelectorAll('li')).toHaveLength(2);
  await clickElement(details.querySelector('summary')!);
  expect(details.open).toBe(true);
  report = shadow;
  await view.rerender(panel('shadow', counts));
  expect(numbers()).toEqual(['3', '1']);
  expect(card()?.querySelector('details')).toBeNull();
  await view.rerender(panel('missing', { ...counts, missed: undefined }));
  expect(card()).toBeNull();
  report = { ...shadow, calibrationCurve: [] };
  await view.rerender(panel('empty'));
  expect(card()).toBeNull();
  report = null;
  await view.rerender(panel('failed', counts));
  expect(numbers()).toEqual(['3', '1']);
  await view.rerender(panel('unavailable'));
  expect(card()).toBeNull();
});

it('MAN-537 两类原迹分栏排版，残缺题干不吞掉本人作答，冷却时移除对照', async () => {
  using fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null, { status: 404 }));
  const text = '只需$5! 计算$ x $ and $y$。$5 和 $10。缺 }$ 后文，求 $v_0=-3$ (a) $x=1$。残片 $x_ 后文，$ then $m=2$ and $n=3$，$x · 我的作答：'
    + '$\\\\Delta v$。设$ a+b=c $，求$ c $。算$x_ ij, $ a=2 $xy$ and $z$。$5!x$ (a) $y$。$x_ ij $与$ c $和 $$z$$。$x_ ij $与$ c';
  const past = { stuckExcerpt: text, href: '/papers/past' };
  const present = { kind: 'independent', excerpt: text, independentStepExcerpt: text, href: '/papers/now' };
  const entry = { id: 'entry', toneVerified: true, past, present, playbook: { id: 'pb', strategyId: 'method。' } };
  const thresholdAnthology = { quarters: [{ key: 'q', entries: [entry] }] };
  const lanes = { playbooks: [{ id: 'pb', strategyId: 'method!', status: 'verified', steps: ['first'], counterexamples: [] }] };
  const data = normalizeOverview({ quietMasteryMirror: { status: 'ready', card: entry }, thresholdAnthology, lanes });
  await using view = scoped(await mountComponent(<MemoryOverviewPanel initialOverview={data} initialComparisons={null} />));
  const sides = view.container.querySelectorAll('.mn-mirror-side');
  expect(sides).toHaveLength(4);
  for (const side of sides) {
    const formulas = Array.from(side.querySelectorAll('math annotation'), node => node.textContent?.trim());
    expect(formulas).toEqual(['x', 'y', 'v_0=-3', 'x=1', 'x_ 后文，', 'm=2', 'n=3',
      '\\Delta v', 'a+b=c', 'c', 'x_ ij,', 'xy', 'z', '5!x', 'y', 'x_ ij', 'c', 'z', 'x_ ij']);
    expect(side.querySelector('math msub')).toBeTruthy();
    for (const fragment of ['$5 和 $10。缺 }$ 后文', ' then ']) expect(side.textContent).toContain(fragment);
    expect(side.querySelector('a')?.pathname).toMatch(/^\/papers\/(past|now)$/);
    expect(side.textContent).not.toContain(entry.playbook.strategyId);
  }
  expect(view.container.querySelector('.mn-anthology-entry')?.textContent).toContain(lanes.playbooks[0]!.steps[0]);
  const cool = normalizeOverview({ quietMasteryMirror: { status: 'cooldown', nextEligibleAt: '2027-01-01', remainingDays: 8 } });
  await view.rerender(<MemoryOverviewPanel key="cool" initialOverview={cool} initialComparisons={null} />);
  expect(view.container.querySelector('.mn-mirror-card')?.textContent).toContain('8');
  expect(view.container.querySelector('.mn-mirror-side')).toBeNull();
});
