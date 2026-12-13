import { describe, expect, it } from 'vitest';
import { projectReadingMicroPatches } from './reading-preflight.ts';

const velocity = {
  prereqId: 'velocity', label: '速度', aliases: ['v'], purpose: ['teaching'],
  state: 'observed', status: 'weak', relation: 1,
  evidence: { id: 'attempt', rev: 1, itemId: 'q' },
  explanations: [{ quote: '## 速度\n速度是位移对时间的变化率。第二句不展示。', href: '/textbooks/page#textbook=old' }],
  boundary: '上次在规范表达与作答上失分，核对单位。',
} as const;
const blocks = [
  { id: 'meta', text: '[pin:速度] <!-- 速度 --> [起点](/速度) value' },
  { id: 'first', text: '先看方向。' },
  { id: 'second', text: '$s = v t$' },
  { id: 'repeat', text: '代入速度、时间和方向。' },
];

describe('MAN-137 只在第一次明确引用处投影前置', () => {
  it('uses the existing page limit and priority, then reports in reading order without exposing the answer', () => {
    const direction = {
      ...velocity, prereqId: 'direction', label: '方向', status: 'shaky', aliases: [], boundary: undefined,
      explanations: [{ quote: '方向是矢量的一个要素。' }],
    } as const;
    const time = { ...direction, prereqId: 'time', label: '时间', relation: 0.1 };
    const candidates = [time, direction, velocity, velocity];
    const expected = {
      hasPreReadingQuiz: false, neverWritesMastery: true,
      prereqMicroPatches: [
        { blockId: 'first', prereqId: 'direction', label: '方向', definition: '方向是矢量的一个要素。' },
        {
          blockId: 'second', prereqId: 'velocity', label: '速度', definition: '速度是位移对时间的变化率。',
          boundary: velocity.boundary, href: velocity.explanations[0].href,
        },
      ],
    };
    expect(projectReadingMicroPatches(blocks, candidates)).toStrictEqual(expected);
    expect(projectReadingMicroPatches(blocks, candidates.toReversed())).toStrictEqual(expected);
  });

  it('fails closed without independent evidence, observed weakness or one unambiguous explanation', () => {
    const candidates = [
      { ...velocity, evidence: undefined }, { ...velocity, state: 'prior_belief' }, { ...velocity, state: 'unknown' },
      { ...velocity, status: 'steady' }, { ...velocity, explanations: [] },
      { ...velocity, explanations: [...velocity.explanations, { quote: '另一个出处' }] },
    ] as const;
    expect(projectReadingMicroPatches(blocks, candidates).prereqMicroPatches).toEqual([]);
  });

  it.each(['save_only', 'turn_only', 'turn-only', 'ephemeral_24h'])('excludes %s and missing teaching grants', tier => {
    expect(projectReadingMicroPatches(blocks, [
      { ...velocity, purpose: ['storage'] }, { ...velocity, purposePreset: tier }, { ...velocity, purpose: ['all', tier] },
    ]).prereqMicroPatches).toEqual([]);
  });

  it('filters out unreferenced or unrenderable candidates before applying the two-patch cap', () => {
    const accel = { ...velocity, prereqId: 'accel', label: '加速度', aliases: [], relation: 5 };
    const force = { ...velocity, prereqId: 'force', label: '力', aliases: [], relation: 4 };
    const broken = { ...velocity, prereqId: 'broken', label: '方向', aliases: [], relation: 3, explanations: [{ quote: '{"raw":1}' }] };
    const speed = { ...velocity, prereqId: 'velocity', label: '速度', status: 'shaky' as const, relation: 1 };
    const res = projectReadingMicroPatches([{ id: 'b1', text: '这里使用速度与方向求解。' }], [accel, force, broken, speed]);
    expect(res.prereqMicroPatches).toEqual([{
      blockId: 'b1', prereqId: 'velocity', label: '速度',
      definition: '速度是位移对时间的变化率。', boundary: velocity.boundary, href: velocity.explanations[0].href,
    }]);
  });

  it('does not match metadata, substrings, hidden checks or raw source data', () => {
    const hidden = [...blocks.slice(0, 1), { id: 'check', text: '> [!check] 试一试\n> 答案：速度' }];
    expect(projectReadingMicroPatches(hidden, [velocity]).prereqMicroPatches).toEqual([]);
    for (const quote of ['{"text":"速度"}', 'blockId: b', '[pin:私密]', '## 标题', 'a'.repeat(141)]) {
      const row = { ...velocity, explanations: [{ quote }] };
      expect(projectReadingMicroPatches(blocks, [row]).prereqMicroPatches).toEqual([]);
    }
  });
});
