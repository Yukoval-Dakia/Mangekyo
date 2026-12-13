import { describe, expect, it } from 'vitest';
import {
  projectQuietMasteryMirror, projectThresholdAnthology, type AnthologyPastWitness, type AnthologyPresentWitness,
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

describe('projectThresholdAnthology（MAN-136 门槛跃迁实证录）', () => {
  const DAY = 86_400_000;
  const iso = (daysAgo: number, now = Date.parse('2026-12-01T00:00:00.000Z')) => new Date(now - daysAgo * DAY).toISOString();
  const anthPast = (overrides: Partial<AnthologyPastWitness> = {}): AnthologyPastWitness =>
    ({ ...past(), occurredAt: iso(80), ...overrides });
  const anthNow = (overrides: Partial<AnthologyPresentWitness> = {}): AnthologyPresentWitness =>
    ({ ...present(), occurredAt: iso(10), ...overrides });
  const withoutBreakthrough = (): AnthologyPresentWitness => anthNow({ unprompted: false });
  const project = (o: Partial<Parameters<typeof projectThresholdAnthology>[0]> = {}) =>
    projectThresholdAnthology({ pastWitnesses: [anthPast()], presentWitnesses: [anthNow()], nowIso: '2026-12-01T00:00:00.000Z', ...o });

  it('只收录间隔 ≥21 天的真实跨越，并按最新季度优先、每季 ≤5 条', () => {
    expect(project({ presentWitnesses: [anthNow({ occurredAt: iso(60) })] }).totalEntries).toBe(0);
    expect(project({ presentWitnesses: [anthNow({ occurredAt: iso(59) })] }).totalEntries).toBe(1);

    const many = Array.from({ length: 9 }, (_, i) => anthNow({ workRefId: `n-${i}`, conceptId: `kc-${i}`, occurredAt: iso(5 + i) }));
    const all = Array.from({ length: 9 }, (_, i) => anthPast({ workRefId: `p-${i}`, conceptId: `kc-${i}`, occurredAt: iso(70 + i) }));
    const res = project({ pastWitnesses: all, presentWitnesses: many });
    expect(res.totalEntries).toBe(5);
    expect(res.quarters).toHaveLength(1);
    expect(res.quarters[0]!.entries.map(e => e.present.workRefId)).toEqual(['n-0', 'n-1', 'n-2', 'n-3', 'n-4']);
    expect(new Set(res.quarters[0]!.entries.map(e => e.quarterKey)).size).toBe(1);
  });

  it('跨季按 90 天窗口分组且最新季度排在最前', () => {
    const res = project({
      pastWitnesses: [anthPast({ conceptId: 'a', workRefId: 'pa' }), anthPast({ conceptId: 'b', workRefId: 'pb', occurredAt: iso(400) })],
      presentWitnesses: [anthNow({ conceptId: 'a', workRefId: 'na' }), anthNow({ conceptId: 'b', workRefId: 'nb', occurredAt: iso(320) })],
    });
    expect(res.quarters.map(q => q.key)).toEqual([...res.quarters.map(q => q.key)].sort((x, y) => Number(y) - Number(x)));
    expect(res.quarters[0]!.label).toContain('年');
    expect(res.quarters[0]!.entries[0]!.present.monthLabel).toMatch(/^\d+ 月$/);
  });

  it('不足 1 对时返回空，UI 据此整体隐藏', () => {
    expect(project({ presentWitnesses: [] })).toEqual({ asOf: '2026-12-01T00:00:00.000Z', quarters: [], totalEntries: 0 });
    expect(project({ pastWitnesses: [] }).totalEntries).toBe(0);
    expect(project({ presentWitnesses: [anthNow({ unprompted: false })] }).totalEntries).toBe(0);
    expect(project({ nowIso: 'not-a-date' })).toEqual({ asOf: 'not-a-date', quarters: [], totalEntries: 0 });
  });

  it('HYPE_RE 强制净化：零感叹号、零鸡汤、零庆祝表情', () => {
    const res = project({
      pastWitnesses: [anthPast({ conceptTitle: '🎉太棒了!!!', stuckExcerpt: '加油!这里漏了定义域🔥' })],
      presentWitnesses: [anthNow({ independentStepExcerpt: 'Congrats! Awesome! 独立完成🎉!!' })],
      pins: [{ conceptId: 'kc-deriv', text: '真厉害!记住了' }],
      notes: [{ entryId: project().quarters[0]!.entries[0]!.id, text: '你真棒!', recordedAt: iso(1) }],
    });
    const entry = res.quarters[0]!.entries[0]!;
    expect(entry.conceptTitle).toBe('kc-deriv');
    expect(entry.past.stuckExcerpt).toBe('这里漏了定义域');
    expect(entry.present.excerpt).toBe('独立完成。');
    expect(entry.pin?.text).toBe('记住了');
    expect(entry.note).toBeNull();
    expect(JSON.stringify(res)).not.toMatch(/[!！🎉🔥]/);
  });

  it('D06 隐私隔离：save_only / turn_only / ephemeral_24h 见证整条排除', () => {
    for (const privacyScope of ['save_only', 'turn_only', 'ephemeral_24h'] as const) {
      expect(project({ pastWitnesses: [anthPast({ privacyScope })] }).totalEntries).toBe(0);
      expect(project({ presentWitnesses: [anthNow({ privacyScope })] }).totalEntries).toBe(0);
    }
    expect(project({ pastWitnesses: [anthPast({ teachingAllowed: false })] }).totalEntries).toBe(0);
    expect(project({ presentWitnesses: [anthNow({ teachingAllowed: false })] }).totalEntries).toBe(0);
  });

  it('modelCompetitionState=relapse_state inhibited_under_load 可作为跃迁见证', () => {
    const pass = anthNow({ unprompted: false, breakthrough: 'inhibited_under_load', occurredAt: iso(78) });
    expect(project({ presentWitnesses: [pass] }).quarters[0]!.entries[0]!.present.kind).toBe('inhibited_under_load');
    expect(project({ presentWitnesses: [{ ...pass, occurredAt: iso(80) }] }).totalEntries).toBe(0);
    expect(project({ presentWitnesses: [withoutBreakthrough()] }).totalEntries).toBe(0);
  });

  it('支持 dismissedIds 过滤与本人感悟注脚、已验证 Playbook 附件', () => {
    const pb = { conceptId: 'kc-deriv', id: 'pb-1', strategyId: 'PB', verified: true };
    const full = project({
      pins: [{ conceptId: 'kc-deriv', text: '先问定义域', href: '/textbook/x' }], playbooks: [pb],
    });
    const entry = full.quarters[0]!.entries[0]!;
    expect(entry.pin).toEqual({ text: '先问定义域', href: '/textbook/x' });
    expect(entry.playbook).toEqual({ id: 'pb-1', strategyId: 'PB' });
    expect(project({ dismissedIds: [entry.id] }).totalEntries).toBe(0);
    const noted = project({
      playbooks: [{ ...pb, verified: false }],
      pins: [{ conceptId: 'kc-deriv', text: '撤回', teachingAllowed: false }],
      notes: [
        { entryId: entry.id, text: '旧', recordedAt: iso(9) },
        { entryId: entry.id, text: '原来要先看定义域', recordedAt: iso(2) },
        { entryId: 'another', text: '另一条', recordedAt: iso(1) },
      ],
    });
    expect(noted.quarters[0]!.entries[0]).toMatchObject({ note: '原来要先看定义域', playbook: null, pin: null });
  });
});
