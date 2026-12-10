import { describe, expect, it } from 'vitest';
import {
  projectQuietMasteryMirror,
  type MirrorPastWitness,
  type MirrorPresentWitness,
} from './views/mastery-mirror.ts';

const past = (overrides: Partial<MirrorPastWitness> = {}): MirrorPastWitness => ({
  workRefId: 'past-1',
  conceptId: 'kc-deriv',
  conceptTitle: '导数几何意义',
  occurredAt: '2026-10-01T08:00:00.000Z',
  stuckExcerpt: '切线斜率与割线极限混淆，未区分自变量增量。',
  href: '/papers/paper-old',
  ...overrides,
});

const present = (overrides: Partial<MirrorPresentWitness> = {}): MirrorPresentWitness => ({
  workRefId: 'now-1',
  conceptId: 'kc-deriv',
  occurredAt: '2026-10-22T09:00:00.000Z',
  independentStepExcerpt: '独立写出 Δy/Δx 极限并准确求出切线方程。',
  unprompted: true,
  href: '/papers/paper-new',
  ...overrides,
});

describe('projectQuietMasteryMirror', () => {
  it('projects a calm tone-verified mirror card with zero badges when >= 14 days elapse', () => {
    const result = projectQuietMasteryMirror({
      pastWitnesses: [past()],
      presentWitnesses: [present()],
      nowIso: '2026-10-23T00:00:00.000Z',
    });
    expect(result.status).toBe('ready');
    if (result.status !== 'ready') return;
    expect(result.card).toMatchObject({
      id: 'mirror:kc-deriv:past-1:now-1',
      conceptId: 'kc-deriv',
      conceptTitle: '导数几何意义',
      weeksAgo: 3,
      badges: [],
      toneVerified: true,
      past: {
        workRefId: 'past-1',
        weeksAgoLabel: '3 周前卡壳原迹',
        stuckExcerpt: '切线斜率与割线极限混淆，未区分自变量增量。',
        href: '/papers/paper-old',
      },
      present: {
        workRefId: 'now-1',
        independentStepExcerpt: '独立写出 Δy/Δx 极限并准确求出切线方程。',
        href: '/papers/paper-new',
      },
    });
  });

  it('strips hype words, exclamation marks, and celebration emojis cleanly', () => {
    const result = projectQuietMasteryMirror({
      pastWitnesses: [
        past({
          conceptTitle: '🎉太棒了!!!',
          stuckExcerpt: '加油!这里漏了定义域约束🔥',
        }),
      ],
      presentWitnesses: [
        present({
          independentStepExcerpt: 'Congrats! Awesome! 独立完成完整讨论🎉!!',
        }),
      ],
      nowIso: '2026-10-23T00:00:00.000Z',
    });
    expect(result.status).toBe('ready');
    if (result.status !== 'ready') return;
    expect(result.card.conceptTitle).toBe('kc-deriv');
    expect(result.card.past.stuckExcerpt).toBe('这里漏了定义域约束');
    expect(result.card.present.independentStepExcerpt).toBe('独立完成完整讨论。');
    expect(result.card.badges).toEqual([]);
    expect(result.card.toneVerified).toBe(true);
  });

  it('enforces cooldown window clamped to 14-28 days', () => {
    const resDefault = projectQuietMasteryMirror({
      pastWitnesses: [past()],
      presentWitnesses: [present()],
      lastShownAt: '2026-10-10T00:00:00.000Z',
      nowIso: '2026-10-23T00:00:00.000Z',
    });
    expect(resDefault).toMatchObject({ status: 'cooldown', remainingDays: 8 });

    const resClampedLow = projectQuietMasteryMirror({
      pastWitnesses: [past()],
      presentWitnesses: [present()],
      lastShownAt: '2026-10-15T00:00:00.000Z',
      nowIso: '2026-10-23T00:00:00.000Z',
      cooldownDays: 3,
    });
    expect(resClampedLow).toMatchObject({ status: 'cooldown', remainingDays: 6 });

    const resAfter = projectQuietMasteryMirror({
      pastWitnesses: [past()],
      presentWitnesses: [present()],
      lastShownAt: '2026-10-01T00:00:00.000Z',
      nowIso: '2026-10-23T00:00:00.000Z',
      cooldownDays: 21,
    });
    expect(resAfter.status).toBe('ready');
  });

  it('returns honest no_eligible_pair reasons for missing, prompted, or short-gap witnesses', () => {
    expect(
      projectQuietMasteryMirror({ pastWitnesses: [], presentWitnesses: [present()], nowIso: '2026-10-23T00:00:00.000Z' }),
    ).toEqual({ status: 'no_eligible_pair', reason: 'missing_witness' });

    expect(
      projectQuietMasteryMirror({
        pastWitnesses: [past()],
        presentWitnesses: [present({ unprompted: false })],
        nowIso: '2026-10-23T00:00:00.000Z',
      }),
    ).toEqual({ status: 'no_eligible_pair', reason: 'not_unprompted' });

    expect(
      projectQuietMasteryMirror({
        pastWitnesses: [past({ occurredAt: '2026-10-15T00:00:00.000Z' })],
        presentWitnesses: [present({ occurredAt: '2026-10-22T00:00:00.000Z' })],
        nowIso: '2026-10-23T00:00:00.000Z',
      }),
    ).toEqual({ status: 'no_eligible_pair', reason: 'gap_too_short' });

    expect(
      projectQuietMasteryMirror({
        pastWitnesses: [past()],
        presentWitnesses: [present({ occurredAt: '2026-10-30T00:00:00.000Z' })],
        nowIso: '2026-10-23T00:00:00.000Z',
      }),
    ).toEqual({ status: 'no_eligible_pair', reason: 'gap_too_short' });
  });

  it('selects earliest past witness per concept and latest present witness deterministically', () => {
    const result = projectQuietMasteryMirror({
      pastWitnesses: [
        past({ workRefId: 'p-later', occurredAt: '2026-10-05T00:00:00.000Z', stuckExcerpt: '第二次卡壳' }),
        past({ workRefId: 'p-early', occurredAt: '2026-09-20T00:00:00.000Z', stuckExcerpt: '最早卡壳原迹' }),
      ],
      presentWitnesses: [
        present({ workRefId: 'n-older', occurredAt: '2026-10-20T00:00:00.000Z', independentStepExcerpt: '较早走通' }),
        present({ workRefId: 'n-newest', occurredAt: '2026-10-22T00:00:00.000Z', independentStepExcerpt: '最新独立走通' }),
      ],
      nowIso: '2026-10-23T00:00:00.000Z',
    });
    expect(result.status).toBe('ready');
    if (result.status !== 'ready') return;
    expect(result.card.past.workRefId).toBe('p-early');
    expect(result.card.present.workRefId).toBe('n-newest');
    expect(result.card.weeksAgo).toBe(5);
  });
});
