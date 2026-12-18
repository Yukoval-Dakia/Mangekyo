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
    expect(sheet.panels[1].items.map(i => i.id)).toEqual(['w', 's', 'u']);
    expect(renderPocketCheatSheetHtml(sheet)).toContain('私人提醒');
    expect(audio.segments.flatMap(s => s.conceptId ?? [])).toEqual(['w', 's', 'u']);
    expect(audio.segments.map(s => s.spokenText).join('')).not.toMatch(/私人提醒|已拒绝提醒/);
    const empty = { day, reviewTopics: projectOfflineTopics(unclassified, [], {}) };
    expect(buildCommuteAudioBriefing(empty).segments.every(s => !s.retrievalCue && !s.conceptId)).toBe(true);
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
      for (const hint of ['先看', '再取']) expect(texts.join('').split(hint)).toHaveLength(2);
      expect(texts.join('')).not.toMatch(/[$\\^_{}]/u);
    }
    const spoken = segments.map(s => s.spokenText + (s.retrievalCue?.narrationText ?? '')).join('');
    expect(spoken).not.toMatch(/[$\\^_{}]/u);
    for (const hint of ['先看', '再取', 'F=ma', '2 分之 1']) expect(spoken).not.toContain(hint);
  });
  it('串讲按正文去重，口袋卡同时排除同名概念，各取前三条', () => {
    const mistakeCrystals = [
      { factId: 'untitled', rule: '  ' + rule + ' ! ' },
      { factId: 'a', rule, conceptTitle },
      { factId: 'b', rule, conceptTitle: '动量定理' },
      { factId: 'd', rule: '检查外力', conceptTitle: ' 动量守恒。 ' },
      { factId: 'e', rule: '注意弹性碰撞', conceptTitle: '机械能守恒' },
      { factId: 'f', rule: '检查方向', conceptTitle: '速度' },
    ];
    const audio = buildCommuteAudioBriefing({ day, mistakeCrystals });
    expect(audio.segments.flatMap(s => s.sourceFactId ?? [])).toEqual(['a', 'd', 'e']);
    const sheet = buildPocketCheatSheetData({ day, mistakeCrystals });
    expect(sheet.panels[0].items.map(i => i.id)).toEqual(['a', 'e', 'f']);
  });
});
