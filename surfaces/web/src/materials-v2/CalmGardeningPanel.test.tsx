// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent } from '../__tests__/dom-harness.ts';
import {
  CalmGardeningPanel,
  GARDENING_PROPOSAL_TTL_MS,
  gardenProposalAges,
  isGardeningCalmSilent,
  type CalmGardeningYellowProposal,
} from './CalmGardeningPanel.tsx';

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function makeProposal(id: string, title: string, extra: Partial<CalmGardeningYellowProposal> = {}): CalmGardeningYellowProposal {
  return {
    proposalId: id,
    tier: 'yellow',
    proposalKind: 'merge_duplicate_concepts',
    title,
    summary: `建议整理：${title}`,
    suggestedCommand: 'content.evolveGraph',
    targetIds: ['a', 'b'],
    ...extra,
  };
}

function stubGardeningApi(proposals: readonly CalmGardeningYellowProposal[]) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/care/support')) return jsonResponse({ pause: { active: false } });
    if (url.includes('/api/kb/gardening')) return jsonResponse({ yellow: proposals, green: [] });
    return jsonResponse({});
  }));
}

describe('MAN-113 CalmGardeningPanel attention budget', () => {
  beforeEach(() => {
    localStorage.clear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('ages proposals from first seen timestamps and expires after 14 days, honoring explicit createdAtMs', () => {
    const now = Date.parse('2026-12-09T12:00:00Z');
    const { ages, nextLedger } = gardenProposalAges([makeProposal('p-1', '一')], now, {});
    expect(ages.get('p-1')).toBe(0);
    expect(nextLedger['p-1']).toBe(now);
    const later = gardenProposalAges([makeProposal('p-1', '一')], now + 86_400_000, nextLedger);
    expect(later.ages.get('p-1')).toBe(86_400_000);
    const explicit = gardenProposalAges(
      [makeProposal('p-2', '二', { createdAtMs: now - 20 * 86_400_000 })], now, {},
    );
    expect(explicit.ages.get('p-2')).toBeGreaterThan(GARDENING_PROPOSAL_TTL_MS);
    expect(explicit.nextLedger['p-2']).toBeUndefined();
  });

  it('stays silent only for shield phase, carePaused or suppressDiffs', () => {
    expect(isGardeningCalmSilent({ campaignPhase: 'shield' })).toBe(true);
    expect(isGardeningCalmSilent({ carePaused: true })).toBe(true);
    expect(isGardeningCalmSilent({ suppressDiffs: true })).toBe(true);
    expect(isGardeningCalmSilent({ campaignPhase: 'converge' })).toBe(false);
    expect(isGardeningCalmSilent({})).toBe(false);
    expect(isGardeningCalmSilent(undefined)).toBe(false);
  });

  it('renders exactly one expanded proposal with faint dots, no checkboxes, no TriageFlow queue', async () => {
    stubGardeningApi([makeProposal('p-1', '重复概念甲'), makeProposal('p-2', '重复概念乙')]);
    const view = await mountComponent(<CalmGardeningPanel />);
    await flushMicrotasks(8);

    expect(view.container.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
    expect(view.container.querySelectorAll('.calm-gardening-item-expanded')).toHaveLength(1);
    expect(view.container.querySelectorAll('.calm-gardening-dot')).toHaveLength(2);
    expect(view.container.querySelectorAll('.dw-triage')).toHaveLength(0);
    const text = view.container.textContent ?? '';
    expect(text).toContain('重复概念甲');
    expect(text).not.toContain('重复概念乙');
    expect(text).toContain('采纳这一处');
    expect(text).toContain('保留我的原样');
    expect(text).not.toContain('确认整理');
    expect(text).not.toContain('暂不处理');

    await clickElement(view.container.querySelectorAll('.calm-gardening-dot')[1]!);
    await flushMicrotasks(4);
    expect(view.container.querySelectorAll('.calm-gardening-item-expanded')).toHaveLength(1);
    expect(view.container.textContent).toContain('重复概念乙');
    expect(view.container.textContent).not.toContain('重复概念甲');
    await view.unmount();
  });

  it('expires proposals first seen over 14 days ago instead of showing an approval backlog', async () => {
    const now = Date.now();
    localStorage.setItem('mangekyo:gardening:first-seen:v1', JSON.stringify({ 'p-stale': now - 20 * 86_400_000, 'p-fresh': now - 60_000 }));
    stubGardeningApi([makeProposal('p-stale', '过期建议'), makeProposal('p-fresh', '新鲜建议')]);
    const view = await mountComponent(<CalmGardeningPanel />);
    await flushMicrotasks(8);
    expect(view.container.textContent).not.toContain('过期建议');
    expect(view.container.textContent).toContain('新鲜建议');
    expect(view.container.querySelectorAll('.calm-gardening-item-expanded')).toHaveLength(1);
    expect(view.container.querySelectorAll('.calm-gardening-dot')).toHaveLength(0);
    await view.unmount();
  });

  it('hides the whole panel during shield, carePaused or explicit suppressDiffs without touching the server plan', async () => {
    stubGardeningApi([makeProposal('p-1', '重复概念甲')]);
    for (const guard of [{ campaignPhase: 'shield' }, { carePaused: true }, { suppressDiffs: true }] as const) {
      const view = await mountComponent(<CalmGardeningPanel guard={guard} />);
      await flushMicrotasks(8);
      expect(view.container.querySelector('.calm-gardening-panel')).toBeNull();
      expect(view.container.textContent?.trim() ?? '').toBe('');
      await view.unmount();
    }
  });

  it('stays hidden when the care support endpoint reports an active pause', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/care/support')) return jsonResponse({ pause: { active: true } });
      if (url.includes('/api/kb/gardening')) return jsonResponse({ yellow: [makeProposal('p-1', '重复概念甲')], green: [] });
      return jsonResponse({});
    }));
    const view = await mountComponent(<CalmGardeningPanel />);
    await flushMicrotasks(8);
    expect(view.container.querySelector('.calm-gardening-panel')).toBeNull();
    await view.unmount();
  });
});
