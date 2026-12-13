import { describe, expect, it } from 'vitest';
import {
  assessMemorizeBacklog, assessScheduleBacklog, BACKLOG_DUE_THRESHOLD, BACKLOG_RESCUE_CAP,
  composeMemorizeSession, ICEBOX_REFLUX_CAP, projectVocabDeckPractice,
  type BacklogProbe, type EnrichedSessionRow, type SessionSchedule,
} from './vocab-deck-practice.ts';

const row = (key: string, extra: Partial<EnrichedSessionRow> = {}): EnrichedSessionRow => ({
  key, head: key, lang: 'en', gloss: `gloss:${key}`, origin: 'imported', ...extra,
});
const dueSchedule = (rLong: number, extra: Partial<SessionSchedule> = {}): SessionSchedule => ({
  level: 1, dueDay: '2026-12-01', rLong, rMrr: 0.9, updatedAt: '2026-12-08T00:00:00Z', ...extra,
});
const DAY = '2026-12-09';

/** N 张甜区可救卡 + icebox 张深遗忘卡 + fresh 张从未复习的新卡。 */
function fixture(sweetCount: number, iceboxCount: number, freshCount: number, extraDue: {
  readonly keys: readonly string[]; readonly r: number; readonly lapseStreak?: number;
}[] = []) {
  const rows: EnrichedSessionRow[] = [];
  const schedules = new Map<string, SessionSchedule>();
  const sweetKeys: string[] = [];
  for (let i = 0; i < sweetCount; i += 1) {
    // 甜区内降序分布：0.88 → 0.46。
    const r = Math.max(0.46, 0.88 - i * 0.02);
    const key = `sweet${i}`;
    rows.push(row(key));
    schedules.set(key, dueSchedule(r));
    sweetKeys.push(key);
  }
  const iceboxKeys: string[] = [];
  for (let i = 0; i < iceboxCount; i += 1) {
    const key = `ice${i}`;
    rows.push(row(key));
    schedules.set(key, dueSchedule(0.1));
    iceboxKeys.push(key);
  }
  for (const extra of extraDue) {
    for (const key of extra.keys) {
      rows.push(row(key));
      schedules.set(key, dueSchedule(extra.r, extra.lapseStreak === undefined ? {} : { lapseStreak: extra.lapseStreak }));
    }
  }
  const freshKeys: string[] = [];
  for (let i = 0; i < freshCount; i += 1) {
    const key = `fresh${i}`;
    rows.push(row(key));
    freshKeys.push(key);
  }
  const words = rows.map(item => (schedules.has(item.key) ? { ...item, schedule: schedules.get(item.key)! } : item));
  return { rows, schedules, words, sweetKeys, iceboxKeys, freshKeys };
}

describe('MAN-122 FSRS 反雪崩：composeMemorizeSession 积压态', () => {
  it('规则 1+2+3：到期 ≥ 24 触发积压态，降序可提取度先救甜区，新卡严格 0%，深遗忘卡不入首轮', () => {
    const { rows, schedules, words, sweetKeys, iceboxKeys } = fixture(30, 10, 20);
    const cards = composeMemorizeSession(rows, schedules, DAY, 8);
    const keys = cards.map(c => c.key);
    expect(cards.length).toBe(BACKLOG_RESCUE_CAP);
    expect(keys).toEqual(sweetKeys.slice(0, 8));
    expect(keys.some(k => iceboxKeys.includes(k))).toBe(false);
    expect(keys.some(k => k.startsWith('fresh'))).toBe(false);

    const today = projectVocabDeckPractice({ words, contextHits: [], day: DAY });
    expect(today?.title).toBe('5 分钟轻回温（8 条将忘词句）');
    expect(today?.reason).toContain('没有欠债');
    expect(today?.evidence).toEqual(keys);
  });

  it('规则 2：只抢救 R(t) ∈ [0.45, 0.88] 甜区——0.95 与 0.30 都排在甜区之后', () => {
    const { rows, schedules, sweetKeys } = fixture(30, 0, 0, [
      { keys: ['overretained'], r: 0.95 },
      { keys: ['nearlydead'], r: 0.3 },
    ]);
    const keys = composeMemorizeSession(rows, schedules, DAY, 8).map(c => c.key);
    expect(keys).toEqual(sweetKeys.slice(0, 8));
    expect(keys).not.toContain('overretained');
    expect(keys).not.toContain('nearlydead');
  });

  it('规则 1：断档 ≥ 5 天即便到期数少也触发积压态（对照组：近期复习过则新卡照常注入）', () => {
    const { rows, schedules } = fixture(3, 0, 5);
    for (const item of schedules.values()) (item as { updatedAt: string }).updatedAt = '2026-12-01T00:00:00Z';
    expect(composeMemorizeSession(rows, schedules, DAY, 8).some(c => c.key.startsWith('fresh'))).toBe(false);
    for (const item of schedules.values()) (item as { updatedAt: string }).updatedAt = '2026-12-08T00:00:00Z';
    expect(composeMemorizeSession(rows, schedules, DAY, 8).some(c => c.key.startsWith('fresh'))).toBe(true);
  });

  it('规则 4：积压态下命中上下文的深遗忘卡可回流，未命中冰盒卡静默归池', () => {
    const { rows, schedules, iceboxKeys } = fixture(30, 3, 10);
    const hitIce = iceboxKeys[0]!;
    const keys = composeMemorizeSession(rows, schedules, DAY, 8, {
      plan: 'today', contextHits: [`we saw ${hitIce} clearly`],
    }).map(c => c.key);
    expect(keys).toContain(hitIce);
    expect(keys).not.toContain(iceboxKeys[1]);
  });

  it('规则 6：正常无积压态保持原有 60/40 混排，新卡可注入', () => {
    const { rows, schedules, sweetKeys } = fixture(4, 0, 10);
    const keys = composeMemorizeSession(rows, schedules, DAY, 8).map(c => c.key);
    expect(keys.slice(0, 4).sort()).toEqual([...sweetKeys].sort());
    expect(keys.some(k => k.startsWith('fresh'))).toBe(true);
  });

  it('规则 4：正常无积压态冰盒卡温柔回流每次 ≤ 2 条', () => {
    const { rows, schedules, iceboxKeys } = fixture(2, 5, 10);
    const refluxed = composeMemorizeSession(rows, schedules, DAY, 8).filter(c => iceboxKeys.includes(c.key));
    expect(refluxed.length).toBeGreaterThan(0);
    expect(refluxed.length).toBeLessThanOrEqual(ICEBOX_REFLUX_CAP);
  });

  it('规则 4：R(t) < 0.25 但近期答错（lapseStreak > 0）的卡保留在可救池，不被静默冰盒吞掉', () => {
    const { rows, schedules } = fixture(0, 2, 0, [{ keys: ['mistake'], r: 0.1, lapseStreak: 1 }]);
    const keys = composeMemorizeSession(rows, schedules, DAY, 3).map(c => c.key);
    expect(keys).toContain('mistake');
  });

  it('积压态卡数封顶 ≤ 8，且 sweetZoneCount 只统计甜区', () => {
    const { rows, schedules } = fixture(60, 20, 40);
    expect(composeMemorizeSession(rows, schedules, DAY, 8).length).toBeLessThanOrEqual(8);
    expect(assessScheduleBacklog(schedules, DAY)).toEqual({ active: true, sweetZoneCount: 60 });
  });

  it('仅剩冰盒卡时自然退出积压态，允许温柔回流与新卡继续学习而不死锁', () => {
    const { rows, schedules, iceboxKeys } = fixture(0, 30, 5);
    expect(assessScheduleBacklog(schedules, DAY)).toEqual({ active: false, sweetZoneCount: 0 });
    const cards = composeMemorizeSession(rows, schedules, DAY, 8);
    expect(cards.length).toBeGreaterThan(0);
    expect(cards.filter(c => iceboxKeys.includes(c.key)).length).toBeLessThanOrEqual(ICEBOX_REFLUX_CAP);
    expect(cards.some(c => c.key.startsWith('fresh'))).toBe(true);
  });

  it('积压态的上下文命中严格排除未排程新卡（0% 新卡节流），但保留已复习冰盒卡回流', () => {
    const { rows, schedules, iceboxKeys, freshKeys } = fixture(25, 2, 5);
    const hitFresh = freshKeys[0]!;
    const hitIce = iceboxKeys[0]!;
    const keys = composeMemorizeSession(rows, schedules, DAY, 8, {
      plan: 'today',
      contextHits: [`reading mentions ${hitFresh} and ${hitIce}`],
    }).map(c => c.key);
    expect(keys).not.toContain(hitFresh);
    expect(keys).toContain(hitIce);
    expect(keys.every(k => !k.startsWith('fresh'))).toBe(true);
  });

  it('排除已停用词书的排程后再判定积压，新词书不被旧词书逾期锁死', () => {
    const disabled = fixture(30, 0, 0);
    const activeRows = [row('activeFresh1'), row('activeFresh2'), row('activeFresh3')];
    const cards = composeMemorizeSession(activeRows, disabled.schedules, DAY, 8);
    expect(cards.map(c => c.key)).toEqual(['activeFresh1', 'activeFresh2', 'activeFresh3']);
    expect(assessScheduleBacklog(disabled.schedules, DAY, new Set(activeRows.map(r => r.key)))).toEqual({
      active: false, sweetZoneCount: 0,
    });
  });
});

describe('MAN-122 FSRS 反雪崩：积压阈值边界', () => {
  const recent = '2026-12-08T00:00:00Z';
  const probes = (count: number, lastReviewedAt = recent): BacklogProbe[] =>
    Array.from({ length: count }, () => ({ due: true, lastReviewedAt }));

  it('到期 24 张触发、23 张不触发', () => {
    expect(BACKLOG_DUE_THRESHOLD).toBe(24);
    expect(assessMemorizeBacklog(probes(24), DAY).active).toBe(true);
    expect(assessMemorizeBacklog(probes(23), DAY).active).toBe(false);
  });

  it('断档 5 天触发、4 天不触发', () => {
    expect(assessMemorizeBacklog(probes(3, '2026-12-04T00:00:00Z'), DAY).active).toBe(true);
    expect(assessMemorizeBacklog(probes(3, '2026-12-05T00:00:00Z'), DAY).active).toBe(false);
  });

  it('甜区计数只包含 R(t) ∈ [0.45, 0.88] 的到期卡', () => {
    const state = assessMemorizeBacklog([
      ...Array.from({ length: 20 }, () => ({ due: true, lastReviewedAt: recent })),
      { due: true, r: 0.45, lastReviewedAt: recent },
      { due: true, r: 0.88, lastReviewedAt: recent },
      { due: true, r: 0.44, lastReviewedAt: recent },
      { due: true, r: 0.89, lastReviewedAt: recent },
      { due: false, r: 0.6, lastReviewedAt: recent },
    ], DAY);
    expect(state).toEqual({ active: true, sweetZoneCount: 2 });
  });

  it('没有已复习卡时不误判积压（新导入词书不会被 0% 新卡节流锁死）', () => {
    expect(assessMemorizeBacklog([{ due: true }, { due: true }, { due: true }], DAY).active).toBe(false);
    expect(assessScheduleBacklog(new Map(), DAY).active).toBe(false);
  });
});
