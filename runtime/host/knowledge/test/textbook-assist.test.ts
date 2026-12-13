import { describe, expect, it } from 'vitest';
import {
  assistTextbookBlockWithModel,
  sanitizeTextbookSections,
  TextbookAssistSkill,
  TextbookAuthorSkill,
} from '../../../../executors/teaching/skills/textbook-author-skill.ts';
import { factId, stableId } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { buildAuthoredTextbookCommands } from '../authoring.ts';
import { parseTextbookPage } from '@mangekyo/module-content/views/asset-contract';
import { projectElasticTextbook } from '@mangekyo/module-content/views/textbook-elastic';
import { textbookShelfPage } from '@mangekyo/module-content/views/textbook-view';
import { mockProviderSettings } from '../../companion/test/fixtures/studio-config.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { studioLearner, studioModule } from '../../core/identity.ts';
import { openTextbook } from '../textbook.ts';

it.each(['full', 'cheatsheet'] as const)('教材 %s 提示词约束课程深度和公式写法', mode => {
  const [system] = TextbookAuthorSkill.buildPrompt({ mode, context: { topic: '高二生物实验设计' } });
  expect(system?.content).toContain('严格对齐学习者的目标学段、课程标准与考试范围');
  expect(system?.content).toContain('禁止为凑深度引入超纲的大学数学模型');
  expect(system?.content).toContain('不引入大学方差分析公式');
  expect(system?.content).toContain('用 $...$ 包裹');
});

const validLabV2 = {
  version: 2,
  id: 'lab-momentum',
  revision: 'r1',
  title: '弹性碰撞动量分配实验',
  fallback: '拖动质量比滑块观察碰撞后速度变化。',
  presets: [{ id: 'equal-mass', label: '等质量交换速度', values: { mRatio: 1 } }],
  sections: [
    {
      id: 'sec-sim',
      title: '参数推演',
      layout: 'stack',
      nodes: [
        {
          kind: 'plot',
          id: 'plot-v',
          label: '碰撞后速度曲线',
          axes: { x: { label: '质量比', min: 0.2, max: 5 }, y: { label: '末速度', min: -10, max: 10 } },
          sliders: [{ id: 'mRatio', label: '质量比 m1/m2', min: 0.2, max: 5, step: 0.2, initial: 1 }],
          series: [{ id: 'v1', label: 'v1′', expr: '(mRatio - 1) / (mRatio + 1)' }],
        },
        { kind: 'text', id: 'readout', text: '当前质量比 {{mRatio}} 时观察速度反向临界点。' },
      ],
    },
  ],
};

const unsafeLabAssessmentContract = {
  ...validLabV2,
  id: 'lab-leak',
  assessment_contract: { secret: 'must-reject' },
};

const unsafeLabCanvasCsp = {
  version: 2,
  id: 'lab-csp',
  revision: 'r1',
  title: '恶意脚本实验',
  fallback: 'fallback',
  sections: [
    {
      id: 's1',
      title: 'Canvas',
      layout: 'stack',
      nodes: [{ kind: 'micro_canvas', id: 'mc1', label: 'bad', markup: '<div>x</div>', script: 'fetch("https://evil.test")', fallback: 'f' }],
    },
  ],
};

const diagram = { source: '<Card>观察双杆速度</Card>', fallback: '两杆速度逐渐接近。', title: '双杆实验' };

it('prefers mkx, falls back to V2 and keeps independent formulas, checks, pinned questions and concept edges', async () => {
  const conceptIds = [stableId('man282-momentum'), stableId('man282-induction')];
  const questionId = stableId('man282-question');
  const witnesses = [
    ...conceptIds.map(id => ({ id, kind: 'concept', rev: 1 })),
    { id: questionId, kind: 'question', rev: 3 },
  ];
  const lab = { kind: 'interactive', body: '', heading: '双杆', interaction: validLabV2 };
  const broken = { ...diagram, source: '<Sim>fetch(url)</Sim>' };
  const assist = { pageTitle: '动量', targetText: '双杆', action: 'interactive_lab' } as const;
  expect(TextbookAssistSkill.parse({ ...lab, mkx: diagram }, '', assist)).toEqual({ kind: 'mkx', ...diagram });
  for (const legacy of [{ interaction: validLabV2 }, { view: validLabV2 }, validLabV2]) {
    expect(TextbookAssistSkill.parse({ ...legacy, mkx: broken }, '', assist))
      .toMatchObject({ kind: 'interaction', view: { id: validLabV2.id } });
  }
  const check = {
    heading: '微检验', kind: 'check', body: '末速度相等是否表示总动量为零？',
    options: [{ text: '是' }, { text: '否', correct: true }], questionId,
  };
  const candidateQuestions = [{ questionId, rev: 3, prompt: check.body, conceptIds }];
  const context = { topic: '动量', candidateQuestions, witnessFactIds: witnesses.map(w => w.id) };
  const draft = TextbookAuthorSkill.parse({
    title: '双杆', summary: '动量变化', sections: [
      { ...lab, mkx: diagram },
      { heading: '动量公式', kind: 'formula', body: '速度和质量决定动量。', latex: 'p=mv' },
      check, { ...lab, mkx: broken }, { ...check, questionId: conceptIds[0] },
    ],
  }, '', { mode: 'full', context });
  expect(draft.sections[2]?.questionId).toBe(questionId);
  expect(draft.sections[4]?.questionId).toBeUndefined();
  expect(draft.sections[0]?.interaction).toBeUndefined();
  expect(draft.sections[3]?.interaction).toMatchObject({ id: validLabV2.id });
  const result = await buildAuthoredTextbookCommands({
    requestId: 'man282-build', context: { learner: studioLearner, witnesses, conceptIds, candidateQuestions }, draft,
  });
  const page = parseTextbookPage(result.commands[0]!.input.page);
  expect(page.blocks.map(block => block.id)).toEqual([
    'summary', 'section-1-lab', 'section-2-heading', 'section-2-body', 'section-2-formula',
    'section-3-callout', 'section-3-question', 'section-4-lab', 'section-5-callout',
  ]);
  expect(page.blocks[1]).toEqual({ id: 'section-1-lab', parentId: null, body: { kind: 'mkx', ...diagram } });
  expect(page.blocks[4]?.body).toEqual({ kind: 'formula', latex: 'p=mv' });
  expect(page.blocks[5]?.body).toMatchObject({ text: expect.stringContaining('- [x] 否') });
  expect(page.blocks[6]?.body).toEqual({
    kind: 'reference', role: 'question', presentation: 'embed',
    target: { type: 'content.asset', fact: { learner: studioLearner, id: questionId, rev: 3 }, anchor: { kind: 'whole' } },
  });
  expect(page.blocks[7]?.body).toMatchObject({ kind: 'interaction', view: { id: validLabV2.id } });
  expect(textbookShelfPage({ ...page, blocks: page.blocks.slice(1) })).toMatchObject({ interactiveCount: 2, excerpt: diagram.fallback });
  for (const id of conceptIds) {
    expect(result.commands.map(c => c.input)).toContainEqual(expect.objectContaining({
      edge: expect.objectContaining({ kind: 'explains', to: expect.objectContaining({ sourceUse: expect.objectContaining({ id }) }) }),
    }));
  }
});

it('MAN-308 preserves bodyless contrast rows from model JSON through the page command', async () => {
  const concept = { id: stableId('man308-induction'), title: '电磁感应' };
  const context = { topic: concept.title, concept };
  const draft = TextbookAuthorSkill.parse({
    title: concept.title, summary: '安培力与电流的方向', sections: [
      { kind: 'overview', heading: '回路', body: '闭合纯电阻回路中的导体棒向右运动。' },
      {
        kind: 'pitfall', heading: '安培力的方向', trigger: '只反转磁场', misconception: '电流反向，力就反向',
        whyWrong: '忽略了磁场也在反向', criterion: ['确定电流方向', '结合磁场方向判断安培力'],
      },
    ],
  }, '', { mode: 'full', context });
  const result = await buildAuthoredTextbookCommands({ requestId: 'man308-build', context, draft });
  const page = parseTextbookPage(result.commands[0]!.input.page);
  expect(page.blocks.at(-1)).toMatchObject({
    id: 'section-2-callout', body: { kind: 'text', text: [
      '> [!pitfall] 安培力的方向', '> 触发：只反转磁场', '> 误区：电流反向，力就反向',
      '> 原因：忽略了磁场也在反向', '> 核对：确定电流方向', '> 核对：结合磁场方向判断安培力',
    ].join('\n') },
  });
});

describe('MAN-61 Living Textbook 2.0 authoring & sanitization', () => {
  it('sanitizes Living Textbook 2.0 sections, validates GenUI 3.0 interaction, and builds callout + native interaction blocks', async () => {
    const allowed = new Set(['01KFS4AAA00000000000000001', '01KFS4AAA00000000000000002']);
    const rawSections = [
      {
        heading: '为什么推购物车会后退？',
        kind: 'intuition',
        body: '光滑冰面上互推时，彼此给对方的力大小相等、方向相反。',
        sourceIds: ['01KFS4AAA00000000000000001', 'unlisted-id'],
      },
      {
        heading: '质量比互动实验室',
        kind: 'interactive',
        body: '',
        interaction: validLabV2,
      },
      {
        heading: '非法交互（含评分契约）应被剔除',
        kind: 'interactive',
        body: '',
        interaction: unsafeLabAssessmentContract,
      },
      {
        heading: '带非法 CSP 交互但正文够长则降级保留正文',
        kind: 'explanation',
        body: '动量守恒成立的前提是系统所受合外力为零，而不是内力为零。',
        interaction: unsafeLabCanvasCsp,
      },
      {
        heading: '典型例题：冰面弹开',
        kind: 'example',
        body: '质量 2kg 与 4kg 的两滑块静置于光滑水平面，弹簧弹开后轻滑块速度 6m/s，求重滑块速度。',
        steps: ['第一步：画出系统边界，确认水平方向合外力为零。', '第二步：列出 0 = 2×6 + 4×v2，解得 v2 = -3 m/s。'],
      },
      {
        heading: '本人高频错因陷阱',
        kind: 'pitfall',
        body: '触发：斜面或粗糙地面碰撞题',
        bullets: ['陷阱：漏看摩擦力直接套动量守恒', '核查：先画外力矢量和再列方程'],
      },
      {
        heading: '随读一键微检验',
        kind: 'check',
        body: '下列哪种情况系统动量一定守恒？',
        options: [
          { text: '系统所受合外力始终为零', correct: true },
          { text: '系统内力做功之和为零', correct: false },
        ],
        explanation: '内力成对抵消，是否守恒只看合外力。',
      },
    ];

    const sanitized = sanitizeTextbookSections(rawSections, allowed, { minBody: 8, cellMax: 500, sourceMax: 16, includeLatex: true });
    expect(sanitized).not.toBeNull();
    // Unsafe interactive-only section with empty body is dropped; explanation with unsafe interaction keeps text without interaction
    expect(sanitized!.map(s => s.kind)).toEqual(['intuition', 'interactive', 'explanation', 'example', 'pitfall', 'check']);
    expect(sanitized![0]?.sourceIds).toEqual(['01KFS4AAA00000000000000001']);
    expect(sanitized![1]?.interaction).toMatchObject({ version: 2, id: 'lab-momentum' });
    expect(sanitized![2]?.interaction).toBeUndefined();
    expect(sanitized![3]?.steps).toHaveLength(2);
    expect(sanitized![5]?.options).toEqual([
      { text: '系统所受合外力始终为零', correct: true },
      { text: '系统内力做功之和为零', correct: false },
    ]);

    const concept = { id: '01KFS4AAA00000000000000001', rev: 1, epoch: '0', type: 'content.asset', kind: 'concept', title: '动量守恒' };
    const built = await buildAuthoredTextbookCommands({
      requestId: 'man61-build-01',
      context: { concept },
      draft: { mode: 'full', title: '动量守恒 2.0', sections: sanitized! },
    });

    const page = (built.commands[0]!.input as { page: { blocks: { id: string; body: Record<string, unknown> }[] } }).page;
    const intuition = page.blocks.find(b => b.id === 'section-1-callout');
    expect(intuition?.body).toEqual({
      kind: 'text',
      text: '> [!intuition] 为什么推购物车会后退？\n> 光滑冰面上互推时，彼此给对方的力大小相等、方向相反。',
    });

    const lab = page.blocks.find(b => b.id === 'section-2-lab');
    expect(lab?.body).toMatchObject({ kind: 'interaction', view: { version: 2, id: 'lab-momentum' } });

    const example = page.blocks.find(b => b.id === 'section-4-callout');
    expect(example?.body).toEqual({
      kind: 'text',
      text: [
        '> [!example] 典型例题：冰面弹开',
        '> 质量 2kg 与 4kg 的两滑块静置于光滑水平面，弹簧弹开后轻滑块速度 6m/s，求重滑块速度。',
        '> ---step---',
        '> 第一步：画出系统边界，确认水平方向合外力为零。',
        '> ---step---',
        '> 第二步：列出 0 = 2×6 + 4×v2，解得 v2 = -3 m/s。',
      ].join('\n'),
    });

    const pitfall = page.blocks.find(b => b.id === 'section-5-callout');
    expect(pitfall?.body).toEqual({
      kind: 'text',
      text: [
        '> [!pitfall] 本人高频错因陷阱',
        '> 触发：斜面或粗糙地面碰撞题',
        '> 陷阱：漏看摩擦力直接套动量守恒',
        '> 核查：先画外力矢量和再列方程',
      ].join('\n'),
    });

    const check = page.blocks.find(b => b.id === 'section-6-callout');
    expect(check?.body).toEqual({
      kind: 'text',
      text: [
        '> [!check] 随读一键微检验',
        '> 下列哪种情况系统动量一定守恒？',
        '> - [x] 系统所受合外力始终为零',
        '> - [ ] 系统内力做功之和为零',
        '> 解析：内力成对抵消，是否守恒只看合外力。',
      ].join('\n'),
    });

    // Prompt uses neutral GenUI 3.5 capability reference + research-driven representationPlan / craftPlaybooks
    const promptMsgs = TextbookAuthorSkill.buildPrompt({
      context: {
        topic: '动量守恒',
        representationPlan: {
          cognitiveBottleneck: '分不清合外力为零与内力做功为零',
          informationHierarchy: ['L0 外力判据', 'L1 分方向守恒对照'],
          visualInteractiveDesign: '使用 sectionLayout:tabs + micro_canvas 受力与冲量同步演推',
          antiPatternsToAvoid: ['避免只抛纯公式列表'],
          appliedPlaybookIds: ['pb-craft-1'],
          hypothesisToTest: '后续迁移题外力判据错误下降',
        },
        craftPlaybooks: [
          {
            id: 'pb-craft-1',
            polarity: 'effective',
            verified: true,
            title: '先分方向对比再推导',
            triggerWhen: ['矢量守恒判据'],
            actionHow: ['双栏/多 Tab 对比水平与竖直方向受力'],
          },
        ],
      },
      mode: 'full',
    });
    expect(promptMsgs[0]?.content).toContain('intuition');
    expect(promptMsgs[0]?.content).toContain('InteractiveArtifactV2');
    expect(promptMsgs[0]?.content).toContain('steps');
    expect(promptMsgs[0]?.content).toContain('sectionLayout');
    expect(promptMsgs[0]?.content).toContain('data-tex');
    expect(promptMsgs[0]?.content).toContain('representationPlan');
    expect(promptMsgs[1]?.content).toContain('分不清合外力为零与内力做功为零');
    expect(promptMsgs[1]?.content).toContain('先分方向对比再推导');
  });

  it('TextbookAssistSkill formats analogy/micro_check callouts and validates/rejects interactive_lab artifacts', async () => {
    const analogy = TextbookAssistSkill.parse(
      { heading: '划船反冲', body: '向后划水时\n船体获得向前冲量。' },
      '',
      { pageTitle: '动量守恒', targetText: '系统动量守恒', action: 'analogy' },
    );
    expect(analogy).toEqual({
      kind: 'text',
      text: '> [!intuition] 直觉换例 · 划船反冲\n> 向后划水时\n> 船体获得向前冲量。',
    });

    const check = TextbookAssistSkill.parse(
      {
        heading: '外力判据',
        question: '若水平方向不受外力但竖直方向受重力，则：',
        options: [
          { text: '水平方向动量守恒', correct: true },
          { text: '任何方向都不守恒', correct: false },
        ],
        explanation: '动量守恒可在单个合外力为零的方向独立成立。',
      },
      '',
      { pageTitle: '动量守恒', targetText: '系统动量守恒', action: 'micro_check' },
    );
    expect(check).toEqual({
      kind: 'text',
      text: [
        '> [!check] 随读微检验 · 外力判据',
        '> 若水平方向不受外力但竖直方向受重力，则：',
        '> - [x] 水平方向动量守恒',
        '> - [ ] 任何方向都不守恒',
        '> 解析：动量守恒可在单个合外力为零的方向独立成立。',
      ].join('\n'),
    });

    const lab = TextbookAssistSkill.parse(
      { title: '动量实验室', view: validLabV2 },
      '',
      { pageTitle: '动量守恒', targetText: '系统动量守恒', action: 'interactive_lab' },
    );
    expect(lab).toMatchObject({ kind: 'interaction', view: { version: 2, id: 'lab-momentum' } });

    expect(() =>
      TextbookAssistSkill.parse(
        { title: '泄露契约', view: unsafeLabAssessmentContract },
        '',
        { pageTitle: '动量守恒', targetText: '系统动量守恒', action: 'interactive_lab' },
      ),
    ).toThrow(/没能通过安全或格式检查/);

    await expect(
      assistTextbookBlockWithModel({ pageTitle: '动量守恒', targetText: '   ', action: 'analogy' }),
    ).rejects.toMatchObject({ code: 'invalid_input', status: 400 });
  });

  it('textbookShelfPage computes blockCount, interactiveCount, clean excerpt, and elastic fallback removes jargon', () => {
    const shelf = textbookShelfPage({
      title: '动量守恒 2.0',
      tags: ['live-textbook', 'ai-authored'],
      blocks: [
        { id: 'b0', parentId: null, body: { kind: 'interaction', view: validLabV2 } },
        {
          id: 'b1',
          parentId: null,
          body: { kind: 'text', text: '[pin:先判外力] > [!intuition] **光滑冰面**互推为什么会向相反方向运动？\n> 第二行' },
        },
        { id: 'b2', parentId: null, body: { kind: 'interaction', view: validLabV2 } },
      ],
    });
    expect(shelf).toMatchObject({
      form: 'full',
      blockCount: 3,
      interactiveCount: 2,
      excerpt: '光滑冰面互推为什么会向相反方向运动？',
    });

    const elastic = projectElasticTextbook({
      page: {
        title: '空白清理页',
        blocks: [{ id: 'empty-meta', parentId: null, body: { kind: 'text', text: '[margin:简注]' } }],
      },
      asOf: '2026-12-08T00:00:00.000Z',
      masteryByBlock: { 'empty-meta': [{ conceptId: 'c1', state: 'steady' }] },
    });
    expect(elastic.blocks[0]?.collapsedInvariantLine).toBe('本节核心要点');
  });
});

describe('MAN-61 openTextbook(...).assist sticky-safe co-authoring endpoint', () => {
  it('inserts analogy, interactive_lab, and micro_check AFTER a thought-pinned block without mutating it, supports undo & replay, and rejects 400/404', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const content = await studioModule('content');
      const hooks = createStudioCommandHooks();
      let assistCalls = 0;

      const textbook = openTextbook(db, content, hooks, undefined, undefined, {
        loadProvider: async () => ({
          ...mockProviderSettings({ id: 'mock', baseUrl: 'http://127.0.0.1:3425/v1', model: 'mock-assist', reasoningEffort: 'low', apiKey: '' }),
          allowSearch: false,
        }),
        assistBlock: async input => {
          assistCalls += 1;
          if (input.action === 'analogy') {
            return {
              body: { kind: 'text', text: `> [!intuition] 直觉换例 · ${input.pageTitle}\n> 换个角度理解：${input.targetText}` },
              usage: { model: 'mock-assist', reportedModel: 'mock-assist', durationMs: 5 },
            };
          }
          if (input.action === 'interactive_lab' && input.note === '双杆') {
            return assistTextbookBlockWithModel(input, {
              provider: mockProviderSettings({ model: 'test', apiKey: '' }),
              transport: async () => ({ model: 'test', content: JSON.stringify({ mkx: diagram }) }),
            });
          }
          if (input.action === 'interactive_lab') {
            return {
              body: { kind: 'interaction', view: validLabV2 },
              usage: { model: 'mock-assist', reportedModel: 'mock-assist', durationMs: 8 },
            };
          }
          return {
            body: {
              kind: 'text',
              text: '> [!check] 随读微检验 · 守恒条件\n> 合外力为零时？\n> - [x] 动量守恒\n> - [ ] 动能必守恒\n> 解析：非弹性碰撞动能会损失。',
            },
            usage: { model: 'mock-assist', reportedModel: 'mock-assist', durationMs: 6 },
          };
        },
      });

      const pinnedText = '[pin:先判合外力为零] 我的手写核心口诀（绝不可被改写）';
      const created = await textbook.create({
        learner: studioLearner,
        requestId: 'create-assist-page-01',
        clientEditSeq: 1,
        purpose: ['storage', 'teaching'],
        page: {
          title: '动量守恒活教材',
          blocks: [
            { id: 'b-pin', parentId: null, body: { kind: 'text', text: pinnedText } },
            { id: 'b-tail', parentId: null, body: { kind: 'text', text: '后续推导内容' } },
          ],
        },
      });

      // 1. analogy inserts immediately after b-pin without touching b-pin
      const analogyRes = await textbook.assist({
        learner: studioLearner,
        id: created.id,
        requestId: 'assist-req-analogy',
        blockId: 'b-pin',
        action: 'analogy',
        note: '举个生活例子',
      });
      expect(analogyRes.action).toBe('analogy');
      expect(analogyRes.insertedBlockId).toMatch(/^assist-[a-z0-9]{16}$/);
      expect(analogyRes.undo_token).toBeTruthy();
      expect(analogyRes.page.kind).toBe('textbook');
      if (analogyRes.page.kind === 'textbook') {
        expect(analogyRes.page.blocks.map(b => b.id)).toEqual(['b-pin', analogyRes.insertedBlockId, 'b-tail']);
        expect(analogyRes.page.blocks[0]?.body).toEqual({ kind: 'text', text: pinnedText });
        expect(analogyRes.page.blocks[1]?.body).toMatchObject({ kind: 'text', text: expect.stringContaining('> [!intuition] 直觉换例') });
      }

      // Idempotent replay with identical requestId does not call model again or duplicate block
      const replayed = await textbook.assist({
        learner: studioLearner,
        id: created.id,
        requestId: 'assist-req-analogy',
        blockId: 'b-pin',
        action: 'analogy',
        note: '举个生活例子',
      });
      expect(replayed.rev).toBe(analogyRes.rev);
      expect(replayed.insertedBlockId).toBe(analogyRes.insertedBlockId);
      expect(assistCalls).toBe(1);

      // 2. interactive_lab inserts native GenUI 3.0 interaction block after b-pin
      const labRes = await textbook.assist({
        learner: studioLearner,
        id: created.id,
        requestId: 'assist-req-lab',
        blockId: 'b-pin',
        action: 'interactive_lab',
      });
      expect(labRes.page.kind === 'textbook' && labRes.page.blocks.find(b => b.id === labRes.insertedBlockId)?.body).toMatchObject({
        kind: 'interaction',
        view: { version: 2, id: 'lab-momentum' },
      });

      const inserted = await textbook.assist({
        learner: studioLearner, id: created.id, requestId: 'assist-req-mkx',
        blockId: labRes.insertedBlockId, action: 'interactive_lab', note: '双杆',
      });
      expect(inserted.page.kind).toBe('textbook');
      if (inserted.page.kind === 'textbook') {
        const index = inserted.page.blocks.findIndex(b => b.id === labRes.insertedBlockId);
        expect(inserted.page.blocks[index + 1]).toMatchObject({
          id: inserted.insertedBlockId, parentId: null, body: { kind: 'mkx', ...diagram },
        });
      }

      // 3. micro_check inserts check callout block after b-pin; b-pin stays 100% untouched
      const checkRes = await textbook.assist({
        learner: studioLearner,
        id: created.id,
        requestId: 'assist-req-check',
        blockId: 'b-pin',
        action: 'micro_check',
      });
      expect(checkRes.page.kind === 'textbook' && checkRes.page.blocks.find(b => b.id === checkRes.insertedBlockId)?.body).toMatchObject({
        kind: 'text',
        text: expect.stringContaining('> [!check] 随读微检验'),
      });
      expect(checkRes.page.kind === 'textbook' && checkRes.page.blocks.find(b => b.id === 'b-pin')?.body).toEqual({
        kind: 'text',
        text: pinnedText,
      });

      // 4. undo_token reverts the latest assist cleanly
      const undone = await textbook.undo({ learner: studioLearner, id: created.id }, checkRes.undo_token);
      expect(undone).toMatchObject({ status: 'reverted' });
      const afterUndo = await textbook.get({ learner: studioLearner, id: created.id });
      expect(afterUndo.kind === 'textbook' && afterUndo.blocks.some(b => b.id === checkRes.insertedBlockId)).toBe(false);
      expect(afterUndo.kind === 'textbook' && afterUndo.blocks.find(b => b.id === 'b-pin')?.body).toEqual({
        kind: 'text',
        text: pinnedText,
      });

      // 5. Rejects invalid actions (400) and missing blocks/pages (404)
      await expect(
        textbook.assist({
          learner: studioLearner,
          id: created.id,
          requestId: 'assist-req-bad-action',
          blockId: 'b-pin',
          action: 'rewrite_everything',
        }),
      ).rejects.toMatchObject({ status: 400 });

      await expect(
        textbook.assist({
          learner: studioLearner,
          id: created.id,
          requestId: 'assist-req-missing-blk',
          blockId: 'non-existent-block',
          action: 'analogy',
        }),
      ).rejects.toMatchObject({ status: 404 });

      await expect(
        textbook.assist({
          learner: studioLearner,
          id: factId(stableId('missing-textbook-page')),
          requestId: 'assist-req-missing-page',
          blockId: 'b-pin',
          action: 'analogy',
        }),
      ).rejects.toMatchObject({ status: 404 });
    }, { postgres: false });
  }, 20_000);
});
