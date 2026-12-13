import { describe, expect, it } from 'vitest';
import {
  buildCommuteAudioBriefing, buildPocketCheatSheetData, parsePocketCardMarks, reconcilePocketCardMarks, renderPocketCheatSheetHtml,
} from './offline-deliverables.ts';

describe('MAN-59: unified pocket cheat-sheet, [✓]/[?] reconciliation & commute exam-taper', () => {
  it('merges examTaperTopics as single source of truth with deterministic PK codes and optical [✓]/[?] HTML', () => {
    const sheet = buildPocketCheatSheetData({
      day: '2026-12-08',
      goalText: '物理期末考',
      mistakeCrystals: [{ factId: 'c1', rule: '闭合回路先判断磁通量变化方向' }],
      weakConcepts: [{ id: 'w1', title: '楞次定律' }],
      playbookTips: ['读完题先圈单位'],
      examTaperTopics: { pocketTopics: ['电磁感应', '动量守恒'], stableTopics: ['牛顿第二定律'] },
    });
    expect(sheet.panels).toHaveLength(3);
    expect(sheet.totalItems).toBeLessThanOrEqual(9);
    const allItems = sheet.panels.flatMap(p => p.items);
    expect(allItems.map(i => i.code)).toEqual(['PK-01', 'PK-02', 'PK-03', 'PK-04', 'PK-05', 'PK-06']);
    expect(sheet.panels[1].items.some(i => i.title === '牛顿第二定律' && i.tag === '已稳要点')).toBe(true);
    expect(sheet.panels[2].items.some(i => i.title === '电磁感应' && i.tag === '考前防雷')).toBe(true);

    const html = renderPocketCheatSheetHtml(sheet);
    expect(html).toContain('data-alignment="pocket-v2"');
    expect(html).toContain('fiducial tl');
    expect(html).toContain('fiducial br');
    expect(html).toContain('PK-01');
    expect(html).toContain('PK-06');
    expect(html).toContain('[✓] 稳了');
    expect(html).toContain('[?] 待复盘');
    expect(html).not.toContain('<script');

    const audio = buildCommuteAudioBriefing({
      day: '2026-12-08',
      goalText: '物理期末考',
      examTaperTopics: { pocketTopics: ['电磁感应 $E = \\frac{\\Delta \\Phi}{\\Delta t}$'] },
    });
    expect(audio.segments.some(s => s.spokenText.includes('电磁感应'))).toBe(true);
    expect(audio.segments.every(s => !/[$\\^{}]/.test(s.spokenText))).toBe(true);
  });

  it('reconciles pocket card [✓]/[?] marks cleanly and validates inputs', () => {
    const res = reconcilePocketCardMarks([
      { code: 'pk-01', topic: '楞次定律', mark: 'checked' },
      { code: 'PK-01', topic: '楞次定律', mark: 'flagged' },
      { code: 'pk-02', topic: '牛顿第二定律', mark: 'checked' },
    ]);
    expect(res.stabilizedTopics).toEqual([{ code: 'PK-02', topic: '牛顿第二定律' }]);
    expect(res.flaggedFollowUps).toHaveLength(1);
    expect(res.flaggedFollowUps[0]).toMatchObject({ code: 'PK-01', topic: '楞次定律', noteTitle: '口袋卡待复盘 · PK-01 楞次定律' });
    expect(res.ackMarkdown).toContain('PK-02 牛顿第二定律');
    expect(res.summary).toContain('已确认 1 项已稳要点');
    expect(res.summary).toContain('1 项待复盘');

    expect(() => parsePocketCardMarks([])).toThrow(/至少提供/);
    expect(() => parsePocketCardMarks([{ code: 'PK-01', topic: '电磁', mark: 'invalid' }])).toThrow(/格式无效/);
  });
});

describe('MAN-331 通勤串讲的口语回想', () => {
  it('错因、考前主题、薄弱点和课前预热都有一问一答，开场与收尾仍直读', () => {
    const day = '2026-12-14';
    const mixed = buildCommuteAudioBriefing({
      day,
      mistakeCrystals: [{ factId: 'm', rule: '开根号时，先确认 $x^2 \\geq 0$。再看别的条件。' }],
      examTaperTopics: { pocketTopics: ['动能 $E=\\frac{1}{2}mv^2$'] },
      weakTopics: [{ id: 'w', title: '对数 $\\log x$', summary: '真数 $x>0$。底数也有要求。' }],
    });
    const warmup = buildCommuteAudioBriefing({ day, activeTopic: '二次函数 $y=x^2$' });
    const segments = [...mixed.segments, ...warmup.segments];
    expect(segments.filter(s => s.kind === 'crystal_walkthrough')).toHaveLength(4);
    for (const { kind, retrievalCue, spokenText } of segments) {
      expect(spokenText).not.toMatch(/[$\\^{}]/);
      if (kind !== 'crystal_walkthrough') {
        expect(retrievalCue).toBeUndefined();
        continue;
      }
      expect(retrievalCue?.pauseSec).toBe(4);
      expect(retrievalCue?.promptText).toMatch(/^[^。？！]+？$/);
      expect(retrievalCue?.revealText).toMatch(/^[^。？！]+。$/);
      expect(retrievalCue?.promptText).not.toMatch(/[$\\^{}=<>]/);
      expect(retrievalCue?.revealText).not.toMatch(/[$\\^{}=<>]/);
    }
    expect(mixed.segments[1]?.retrievalCue?.promptText).toContain('开根号');
    expect(mixed.segments[1]?.retrievalCue?.revealText).toContain('的平方');
    expect(mixed.segments[3]?.retrievalCue?.revealText).toBe('真数 x大于0。');
    expect(mixed.segments[3]?.spokenText).toContain('底数也有要求');
    expect(warmup.segments[1]?.retrievalCue?.promptText).toContain('二次函数');
  });
});
