import { describe, expect, it } from 'vitest';
import { projectOfflineTopics } from './organizer-slice.ts';
import { buildCommuteAudioBriefing, buildPocketCheatSheetData, renderPocketCheatSheetHtml } from './offline-deliverables.ts';

describe('MAN-338 考前错因按正文去重，口袋卡和通勤串讲保留知识点', () => {
  const day = '2026-12-14';
  const rule = '先用自己的话写出核心关系式并核对适用条件，再代入数值。';
  const conceptTitle = '动量守恒';
  it('MAN-388 纸卡与串讲只分组已判定的测评，未知可保留本人的口诀', () => {
    const unclassified = [
      { conceptId: 'u', title: '未测', state: 'unknown' }, { conceptId: 'p', title: '先验', state: 'prior_belief', condition: 'shaky' },
      { conceptId: 'i', title: '证据不足', state: 'observed' },
    ] as const;
    const ownWordsByConcept = { u: '私人提醒', r: '已拒绝提醒' };
    const reviewTopics = projectOfflineTopics([...unclassified,
      { conceptId: 'w', title: '速度', state: 'observed', condition: 'shaky' },
      { conceptId: 's', title: '加速度', state: 'observed', condition: 'steady' },
      { conceptId: 'r', title: '位移', state: 'observed', condition: 'shaky' },
    ], ['位移'], ownWordsByConcept);
    const input = { day, reviewTopics, ownWordsByConcept };
    const sheet = buildPocketCheatSheetData(input), audio = buildCommuteAudioBriefing(input);
    expect(sheet.panels[1].heading).not.toContain('薄弱');
    expect(sheet.panels[1].items.map(i => [i.id, i.tag])).toEqual([['w', '薄弱概念'], ['s', '已稳要点'], ['u', '自留口诀']]);
    expect(renderPocketCheatSheetHtml(sheet)).toContain('私人提醒');
    expect(audio.segments.flatMap(s => s.conceptId ?? [])).toEqual(['w', 's', 'u']);
    expect(audio.segments.map(s => s.spokenText).join('')).not.toMatch(/私人提醒|已拒绝提醒/);
    const empty = { day, reviewTopics: projectOfflineTopics(unclassified, [], {}) };
    expect(renderPocketCheatSheetHtml(buildPocketCheatSheetData(empty))).not.toMatch(/薄弱概念|已稳要点/);
    expect(buildCommuteAudioBriefing(empty).segments.every(s => !s.retrievalCue && !s.conceptId)).toBe(true);
  });

  it('MAN-388 串讲先保留第三折防雷主题，同名概念仍绑定原编号和本人口诀', () => {
    const reviewTopics = ['方向', '距离', '时间'].map((title, i) => ({ id: String(i), title, tag: '薄弱概念' as const }));
    const input = { day, reviewTopics, ownWordsByConcept: { '0': '先画箭头' }, examTaperTopics: { pocketTopics: ['甲卷', '乙卷', '方向'] } };
    const pocket = buildPocketCheatSheetData(input).panels[2].items.map(i => i.title);
    for (const mistakeCrystals of [[], ['甲', '乙', '丙'].map(rule => ({ factId: rule, rule }))]) {
      const topics = buildCommuteAudioBriefing({ ...input, mistakeCrystals }).segments.filter(s => s.conceptId);
      expect(topics.slice(0, 3).map(s => s.title.split(' · ')[1])).toEqual(pocket);
      expect(topics[2]?.conceptId).toBe('0');
      expect(topics[2]?.retrievalCue?.revealText).toContain('先画箭头');
    }
  });

  it('MAN-350 卡片和揭晓每概念只回响一次，口诀不进入朗读稿', () => {
    const reviewTopics = [{ id: 'a', title: conceptTitle, tag: '薄弱概念' }, { id: 'b', title: '比例', tag: '薄弱概念' }] as const;
    const input = {
      day, reviewTopics, ownWordsByConcept: { a: '先看 $F=ma$。', b: '再取 \\frac{1}{2}！' },
      mistakeCrystals: [{ factId: 'x', conceptId: 'a', rule: rule.repeat(8) }],
    };
    const [first, second] = buildPocketCheatSheetData(input).panels;
    const { segments } = buildCommuteAudioBriefing(input);
    // MAN-410 离线标记从段 ID 还原播出日和同类段次。
    expect(segments.map(s => s.segmentId.split(':'))).toEqual(
      ['intro', 'crystal-1', 'topic-1', 'topic-2', 'closing'].map(part => [day, expect.stringMatching(/^[a-z0-9]+$/), 'seg-' + part]),
    );
    for (const texts of [
      [...first.items, ...second.items].map(i => i.detail),
      segments.flatMap(s => s.retrievalCue?.revealText ?? []),
    ]) {
      expect(texts[0]).toContain('先看 F=ma');
      expect(texts[2]).toContain('再取 2 分之 1');
      for (const hint of ['先看', '再取']) expect(texts.join('').split(hint)).toHaveLength(2);
      expect(texts.join('')).not.toMatch(/[$\\^_{}]/u);
    }
    const spoken = segments.map(s => s.spokenText + (s.retrievalCue?.narrationText ?? '')).join('');
    expect(spoken).not.toMatch(/[$\\^_{}]/u);
    for (const hint of ['先看', '再取', 'F=ma', '2 分之 1']) expect(spoken).not.toContain(hint);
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
      ...input, reviewTopics: [{ tag: '薄弱概念', id: 'weak', title: '速度方向', summary: '先规定正方向. 再判断正负。！？' }],
    });
    const mistakes = audio.segments.filter(s => s.sourceFactId);
    expect(mistakes).toHaveLength(1);
    const segment = mistakes[0]!;
    expect(segment.title).toContain(conceptTitle);
    expect(segment.spokenText).toContain(conceptTitle);
    expect(segment.spokenText).toContain(rule);
    expect(segment.retrievalCue?.promptText).toContain(conceptTitle);
    expect(segment.retrievalCue?.revealText).toBe(rule);
    expect(audio.segments[2]?.spokenText).toContain('再判断正负');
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
      reviewTopics: [
        { tag: '薄弱概念', id: 'c1', title: '电磁感应' },
        { tag: '薄弱概念', id: 'c2', title: '动量守恒' },
        { tag: '薄弱概念', id: 'c3', title: '机械能守恒' },
      ],
    });
    expect(sheet.panels[1].items.map(i => i.title)).toEqual(['电磁感应', '动量守恒', '机械能守恒']);
  });
});
