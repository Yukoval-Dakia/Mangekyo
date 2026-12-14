import { describe, expect, it } from 'vitest';
import { buildCommuteAudioBriefing, buildPocketCheatSheetData } from './offline-deliverables.ts';

describe('MAN-338 考前错因按正文去重，口袋卡和通勤串讲保留知识点', () => {
  const day = '2026-12-14';
  const rule = '先用自己的话写出核心关系式并核对适用条件，再代入数值。';
  const conceptTitle = '动量守恒';
  it('MAN-350 卡片和揭晓每概念只回响一次，口诀不进入朗读稿', () => {
    const weakTopics = [{ id: 'a', title: conceptTitle }, { id: 'b', title: '比例' }];
    const input = {
      day, weakTopics, weakConcepts: weakTopics, ownWordsByConcept: { a: '先看 $F=ma$。', b: '再取 \\frac{1}{2}！' },
      mistakeCrystals: [{ factId: 'x', conceptId: 'a', rule: rule.repeat(8) }],
    };
    const [first, second] = buildPocketCheatSheetData(input).panels;
    const { segments } = buildCommuteAudioBriefing(input);
    for (const texts of [
      [...first.items, ...second.items].map(i => i.detail),
      segments.flatMap(s => s.retrievalCue?.revealText ?? []),
    ]) {
      expect(texts[0]).toMatch(/你上次自己记了一句：先看 F=ma。$/u);
      expect(texts[1]).not.toContain('自己记了一句');
      expect(texts[2]).toMatch(/你上次自己记了一句：再取 2 分之 1。$/u);
      expect(texts.join('')).not.toMatch(/[$\\^_{}]/u);
    }
    expect(segments.map(s => s.spokenText + (s.retrievalCue?.narrationText ?? '')).join('')).not.toMatch(/自己记了一句|[$\\^_{}]/u);
  });
  const duplicates = [
    { factId: 'a', rule, conceptTitle },
    { factId: 'b', rule, conceptTitle: '动量定理' },
    { factId: 'c', rule, conceptTitle },
  ];

  it('同题多概念只显示并朗读一次，提示和揭晓都不叠加结束标点', () => {
    const input = { day, mistakeCrystals: duplicates };
    const sheet = buildPocketCheatSheetData(input);
    expect(sheet.panels[0].items).toMatchObject([{ id: 'a', title: conceptTitle, detail: rule }]);
    const audio = buildCommuteAudioBriefing({
      ...input, weakTopics: [{ id: 'weak', title: '速度方向', summary: '先规定正方向. 再判断正负。！？' }],
    });
    const mistakes = audio.segments.filter(s => s.sourceFactId);
    expect(mistakes).toHaveLength(1);
    const segment = mistakes[0]!;
    expect(segment.title).toContain(conceptTitle);
    expect(segment.spokenText).toContain(conceptTitle);
    expect(segment.spokenText).toContain(rule);
    expect(segment.retrievalCue?.promptText).toBe('说到「动量守恒」，哪一步最容易漏掉？');
    expect(segment.retrievalCue?.revealText).toBe(rule);
    expect(audio.segments[2]?.spokenText).toContain('再判断正负。不用');
    for (const { spokenText, retrievalCue } of audio.segments) {
      for (const text of [spokenText, retrievalCue?.promptText, retrievalCue?.revealText]) {
        expect(text ?? '').not.toMatch(/[。！？.!?；;]\s*[。！？.!?；;]/u);
      }
    }
  });

  it('忽略空白与尾标点后再取前三条，无标题时保留句首的「先」和连续编号', () => {
    const mistakeCrystals = [
      { factId: 'untitled', rule: '  ' + rule + ' ! ' },
      ...duplicates,
      { factId: 'd', rule: '先画受力图，再列方程.', conceptTitle: '  ' },
      { factId: 'e', rule: '核对单位；', conceptTitle: '量纲'.repeat(30) },
      { factId: 'f', rule: '检查斜率' },
    ];
    const sheet = buildPocketCheatSheetData({ day, mistakeCrystals });
    expect(sheet.panels[0].items.map(i => i.title)).toEqual([conceptTitle, '错因 #2', '量纲'.repeat(24)]);
    const audio = buildCommuteAudioBriefing({ day, mistakeCrystals });
    expect(audio.segments.flatMap(s => s.sourceFactId ?? [])).toEqual(['a', 'd', 'e']);
    expect(audio.segments[2]?.retrievalCue?.promptText).toContain('先画受力图');
    expect(audio.segments[2]?.retrievalCue?.revealText).toBe('先画受力图，再列方程。');
    expect(audio.segments[3]?.retrievalCue?.revealText).toBe('核对单位。');
  });

  it('口袋卡按规范化标题去重后用后续不同概念补足三个位置', () => {
    const mistakeCrystals = [
      ...duplicates,
      { factId: 'd', rule: '检查外力', conceptTitle: ' 动量守恒。 ' },
      { factId: 'e', rule: '注意弹性碰撞', conceptTitle: '机械能守恒' },
      { factId: 'f', rule: '检查方向', conceptTitle: '速度' },
    ];
    const sheet = buildPocketCheatSheetData({ day, mistakeCrystals });
    expect(sheet.panels[0].items.map(i => i.id)).toEqual(['a', 'e', 'f']);
  });

  it('第二折保留多个无备注薄弱概念，不因默认提示相同被误去重', () => {
    const sheet = buildPocketCheatSheetData({
      day,
      weakConcepts: [
        { id: 'c1', title: '电磁感应' },
        { id: 'c2', title: '动量守恒' },
        { id: 'c3', title: '机械能守恒' },
      ],
    });
    expect(sheet.panels[1].items.map(i => i.title)).toEqual(['电磁感应', '动量守恒', '机械能守恒']);
  });
});
