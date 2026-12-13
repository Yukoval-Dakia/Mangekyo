// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mountComponent } from '../__tests__/dom-harness';
import { MemoryOverviewPanel } from './MemoryOverviewPanel';
import { normalizeOverview } from './memory-overview-data';

beforeEach(() => {
  vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }));
});
afterEach(() => vi.unstubAllGlobals());

const concept = { conceptId: '01J00000000000000000000001', title: '链式求导' };
const long = '（按通用水平估的，做够 8 题后会按你的情况修正）';
const short = '（按通用水平估的）';

function mountThread(profile: Record<string, unknown>, flags: Record<string, unknown> = {}) {
  const initialOverview = normalizeOverview({
    memoryNetwork: { threads: [{ ...concept, status: 'steady' }] },
    conceptProfiles: [{ ...concept, beliefState: 'observed', ...profile }],
    ...flags,
  });
  return mountComponent(<MemoryOverviewPanel initialOverview={initialOverview} initialComparisons={null} />);
}

async function readStrip(profile: Record<string, unknown>, flags: Record<string, unknown> = {}) {
  const view = await mountThread(profile, flags);
  try {
    const strip = view.container.querySelector('.mn-meta-strip')!;
    expect(strip.querySelector('button, a, svg, [role], progress, [class*="badge"]')).toBeNull();
    expect(strip.textContent).not.toMatch(/nEff|N=|样本量|可信度/);
    return Array.from(strip.children, child => child.textContent);
  } finally {
    await view.unmount();
  }
}

it.each([
  ['observed', true, true],
  ['observed', false, false],
  ['observed', 'true', false],
  ['prior_belief', true, false],
  ['unknown', true, false],
] as const)('MAN-330 我页按实测状态显示中性间隔提示 (%s, %s)', async (beliefState, crammingRisk, visible) => {
  const view = await mountThread({ beliefState, crammingRisk });
  try {
    const strip = view.container.querySelector('.mn-meta-strip')!;
    expect(strip).not.toBeNull();
    expect(view.container.querySelectorAll('[data-cramming-risk]')).toHaveLength(visible ? 1 : 0);
    if (visible) {
      const label = strip.querySelector('[data-cramming-risk="true"]')!;
      expect(label.textContent).toBe('刚集中练完手感热 · 隔 1–2 天再看一次才算真稳');
      expect(label.className).toBe('mn-tag');
    }
  } finally {
    await view.unmount();
  }
});

it('将完整限定词放在首个估算后，同一条上其余数值只加短句', async () => {
  const both = { fitStatus: 'prior_locked', stabilityDays: 12.6, examProjectedRetrievability: 0.63 };
  expect(await readStrip(both)).toEqual([`记忆稳态约 13 天${long}`, `考前预计保持 63%${short}`]);
  expect(await readStrip({ ...both, stabilityDays: null })).toEqual([`考前预计保持 63%${long}`]);
  expect(await readStrip({ fitStatus: 'prior_locked', examWillCrossBeforeTarget: true }))
    .toEqual([`考前预计降至 60% 或以下${long}`]);
});

it.each(['intercept_adapted', 'regularized_map', 'individualized_map', 'unknown', undefined, 'prior_locked '])(
  '参数状态为 %s 时保留原文',
  async fitStatus => {
    expect(await readStrip({ fitStatus, stabilityDays: 5, examProjectedRetrievability: 0.5 }))
      .toEqual(['记忆稳态约 5 天', '考前预计保持 50%']);
  },
);

it.each([{ carePaused: true }, { calmShieldActive: true }, { examDecay: { calmShieldActive: true, nodes: [] } }])(
  '静默态 %j 下照常显示估算并省去限定词',
  async flags => {
    expect(await readStrip({ fitStatus: 'prior_locked', stabilityDays: 5, examProjectedRetrievability: 0.5 }, flags))
      .toEqual(['记忆稳态约 5 天', '考前预计保持 50%']);
  },
);

it('缺失真值时保留未知文案', async () => {
  expect(await readStrip({ fitStatus: 'prior_locked' })).toEqual(['考前保持率未知']);
});
