import { describe, expect, it } from 'vitest';
import type { Overview } from './api';
import { summarizeTodayMemorize } from './session-model';

const deck = {
  id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', title: 'TOEFL 高频', lang: 'en' as const, entryCount: 500, mediaCount: 0,
  enabled: true, learned: 40, hasAudio: false, hasExamples: false, deckKind: 'vocab' as const, dueCount: 96,
};
const backlogOverview = { day: '2026-12-09', personal: [], decks: [deck], backlog: { active: true, sweetZoneCount: 41 } };

describe('MAN-122 反雪崩：今日卡片入口与零窒息数字', () => {
  it('积压态四段文案全部不含原始逾期总数或「逾期」字样', () => {
    const summary = summarizeTodayMemorize(backlogOverview as Overview)!;
    for (const text of [summary.focusTitle, summary.focusWhy, summary.rowTitle, summary.rowWhy]) {
      expect(text).not.toContain('96');
      expect(text).not.toMatch(/逾期|欠\s*\d+/);
    }
    expect(summary.count).toBeLessThanOrEqual(8);
    expect(summary.minutes).toBe(5);
    expect(summary.focusTitle).toContain('5 分钟轻回温');
    expect(summary.focusWhy).toContain('没有欠债');
  });

  it('积压态入口与无积压态一致：唯一词书直达，多词书走今日编排，个人词句走个人本', () => {
    expect(summarizeTodayMemorize(backlogOverview as Overview)?.href).toBe(`/memorize/session?deck=${deck.id}&from=/today`);
    const multi = { ...backlogOverview, decks: [deck, { ...deck, id: 'other' }] };
    expect(summarizeTodayMemorize(multi as Overview)?.href).toBe('/memorize/session?plan=today&from=/today');
    const personal = {
      day: '2026-12-09',
      personal: [{ kind: 'personal', key: 'a', language: 'en', head: 'a', title: 'a', occurrences: [] }],
      backlog: { active: true, sweetZoneCount: 3 },
    };
    expect(summarizeTodayMemorize(personal as Overview)?.href).toBe('/memorize/session?deck=personal&from=/today');
  });

  it('非积压态保持原有到期数字文案，不被静默改写', () => {
    const calm = summarizeTodayMemorize({ day: '2026-12-09', personal: [], decks: [deck] } as Overview)!;
    expect(calm.focusTitle).toContain('96');
    expect(calm.focusTitle).not.toContain('轻回温');
  });
});
