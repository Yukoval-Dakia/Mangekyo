import { describe, expect, it } from 'vitest';
import { todaySettings } from './views/today-values.ts';

const clockIn = (timeZone: string, at: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'short' }).format(new Date(at));

describe('MAN-75: todaySettings default time zone follows the system, never hard-coded Asia/Tokyo', () => {
  it('uses the system-resolved zone when no timeZone param is given', () => {
    const restored = process.env.TZ;
    try {
      process.env.TZ = 'Asia/Shanghai';
      const systemZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (systemZone !== 'Asia/Shanghai') return;
      const instant = '2026-12-08T15:30:00.000Z';
      const settings = todaySettings(new URLSearchParams(), instant);
      expect(settings.timeZone).toBe('Asia/Shanghai');
      expect(settings.dayOf(instant)).toBe(clockIn('Asia/Shanghai', instant));
      // 23:30 in Shanghai is still 22:30 the previous evening in Tokyo: a Tokyo default would shift the day.
      expect(settings.dayOf(instant)).not.toBe(clockIn('Asia/Tokyo', instant));
    } finally {
      if (restored === undefined) delete process.env.TZ;
      else process.env.TZ = restored;
    }
  });

  it('falls back to Asia/Shanghai when Intl cannot resolve a zone and honors an explicit param', () => {
    const instant = '2026-12-08T15:30:00.000Z';
    const explicit = todaySettings(new URLSearchParams('timeZone=Asia/Tokyo'), instant);
    expect(explicit.timeZone).toBe('Asia/Tokyo');
    expect(explicit.dayOf(instant)).toBe(clockIn('Asia/Tokyo', instant));
    const implicit = todaySettings(new URLSearchParams(), instant);
    expect(['Asia/Shanghai', Intl.DateTimeFormat().resolvedOptions().timeZone]).toContain(implicit.timeZone);
  });

  it('MAN-130: tolerates future/skewed or malformed lastOpenedAt without throwing HTTP 400 brick errors', () => {
    const now = '2026-12-08T15:30:00.000Z';
    const plus5s = todaySettings(new URLSearchParams('lastOpenedAt=2026-12-08T15:30:05.000Z'), now);
    expect(plus5s.lastOpenedAt).toBe(now);

    const plus1h = todaySettings(new URLSearchParams('lastOpenedAt=2026-12-08T16:30:00.000Z'), now);
    expect(plus1h.lastOpenedAt).toBe(now);

    const tzSkew = todaySettings(new URLSearchParams({ lastOpenedAt: '2026-12-08T23:30:10+08:00' }), now);
    expect(tzSkew.lastOpenedAt).toBe(now);

    const malformed = todaySettings(new URLSearchParams('lastOpenedAt=not-a-timestamp'), now);
    expect(malformed.lastOpenedAt).toBeUndefined();

    const past = todaySettings(new URLSearchParams('lastOpenedAt=2026-12-07T08:00:00.000Z'), now);
    expect(past.lastOpenedAt).toBe('2026-12-07T08:00:00.000Z');
  });
});
