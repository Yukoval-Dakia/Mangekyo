import { expect, it } from 'vitest';
import { AuthoringError } from '../authoring-shared.ts';
import { facultyRepresentationResearchSkill } from './faculty-representation-research-skill.ts';
import { compressChapterEmergencyCard } from './living-mine-skill.ts';
import {
  assistTextbookBlockWithModel, authorTextbookWithModel, sanitizeTextbookSections, TextbookAssistSkill, TextbookAuthorSkill,
} from './textbook-author-skill.ts';

const topic = '电磁感应与动量';
const input = { context: { topic }, mode: 'full' } as const;
const assist = { pageTitle: topic, targetText: '双杆的速度差逐渐减小。', action: 'interactive_lab' } as const;
const overview = { heading: '系统', kind: 'overview', body: '忽略摩擦，研究两杆组成的系统。' };
const lab = { heading: '实验', kind: 'interactive', body: '' };
const fallback = '速度差减小，两杆总动量不变。';
const chapter = (section: object) => ({ title: topic, summary: '双杆模型', sections: [overview, { ...lab, ...section }] });
const parse = (section: object) => TextbookAuthorSkill.parse(chapter(section), '', input).sections[1];
const sanitize = (section: object) => sanitizeTextbookSections(
  chapter(section).sections, new Set(), { minBody: 8, cellMax: 500, sourceMax: 16 },
);
const instruction = '拖动蓝色杆，观察杆2右端手柄的变化。';
const provider = { baseUrl: 'https://example.test/v1', model: 'test' };
const pitfall = {
  heading: '磁场反转时的安培力', kind: 'pitfall',
  misconception: '电流反向，力一定反向。', whyWrong: '磁场也反向了。', criterion: '检查两个因子的符号。',
};
const native = [
  '<State name="v" initial={2}/><Derive name="p" expr={3*v}/>',
  '<Stack><Slider bind="v" min={1} max={10} step={1} label="速度"/>',
  '<Callout><Sym id="v">速度</Sym> / <SymVal id="v" fallback="2"/></Callout>',
  '<Formula expr="p=3v" syms={{v:"v",p:"p"}}/>',
  '<Stage viewBox="0 0 120 60"><Drag bind="v" axis="x" bounds={[1,10]}>',
  '<Circle cx={v*10} cy={30} r={5} sym="v"/></Drag></Stage></Stack>',
].join('\n');
const sim = `<Sim width={320} height={180} fps={60} controls>
function onReset(s,sim) {
  s.x = 40
  s.y = 160
  s.v = 20
  s.u = 0
}
function onStep(dt,s,sim) {
  const impulse = (s.v-s.u)*dt
  s.v -= impulse
  s.u += impulse
  s.x += dt*s.v
  s.y += dt*s.u
}
function onDraw(ctx,s,sim,theme) {
  ctx.fillRect(s.x,20,4,120)
  ctx.fillRect(s.y,20,4,120)
}
</Sim>`;

it('uses the same native diagram guide for chapter and assist', () => {
  for (const prompt of [TextbookAuthorSkill.buildPrompt(input), TextbookAssistSkill.buildPrompt(assist)]) {
    for (const word of ['GenUI 4.0', 'mkx', 'fallback', '16 KiB', '3 个 <Slider>', '<Drag', '<Sim', 'onStep', '判分']) {
      expect(prompt[0]?.content).toContain(word);
    }
    expect(prompt[0]?.content).toContain('primary | accent | warn | positive | negative | muted | currentColor | none');
    expect(prompt[0]?.content).toContain('url(#mk-...)');
    expect(prompt[0]?.content).toContain('var(--...)');
    expect(prompt[0]?.content).toContain('<PredictGate> 仅用于 mkx.source，严禁写入纯文本 section.body');
  }
});

it('MAN-318 prompts for a mechanism diagram, restrained annotations and readable references', () => {
  const full = TextbookAuthorSkill.buildPrompt(input)[0]!.content;
  for (const phrase of ['核心机制节至少安排 1 处 <Stage> + <SymbolRole>', ':mark[', ':note[', '必填中文 label',
    '禁止输出原始内部路径', '/materials/records/<ULID>', '/api/...', '26 位 ULID']) {
    expect(full).toContain(phrase);
  }
});

it('MAN-318 checks the displayed slider label and accepts a readable legacy title', () => {
  const diagram = (attr: string) => ({ mkx: { source: `<Stack><Slider bind="r" ${attr}/></Stack>`, fallback } });
  for (const attr of ['label=" "', 'label="r"', 'title="radius_2"', 'label="r" title="半径"']) {
    expect(() => parse(diagram(attr))).toThrow('补全中文 label');
    expect(sanitize(diagram(attr))).toEqual([overview]);
  }
  expect(parse(diagram('title="半径"'))?.mkx).toBeDefined();
});

it('MAN-318 keeps record ids in structured references only', () => {
  const id = 'E2121E3B16792DA5FD5CCD30BF';
  const path = `/materials/records/${id}`;
  for (const content of [{ body: path }, { bullets: [`概念页：${path}`] }, { steps: ['/api/materials'] }, { body: id }]) {
    const section = { ...overview, ...content };
    expect(() => parse(section)).toThrow('含内部路径或 ULID');
    expect(sanitize(section)).toEqual([overview]);
  }
  const draft = chapter({ ...overview, sourceIds: [id] });
  const context = { topic, concept: { id, title: topic } };
  expect(TextbookAuthorSkill.parse(draft, '', { ...input, context }).sections[1]?.sourceIds).toEqual([id]);
});

it('MAN-308 gives authors and researchers the current publication and layout guidance', () => {
  const research = facultyRepresentationResearchSkill.buildPrompt({ topic, mode: 'full' })[0]!.content;
  const full = TextbookAuthorSkill.buildPrompt(input)[0]!.content;
  for (const prompt of [research, full, TextbookAssistSkill.buildPrompt(assist)[0]!.content]) {
    for (const word of ['出版级', 'GenUI 4.0', '<Split ratio="3:2">', '<Grid>', '<Metric surface="flat">', '<Compare>', '<Preset>']) {
      expect(prompt).toContain(word);
    }
    for (const word of [
      ':mark[', ':ink[', ':note[', '<SymbolRole sym="v" tone="primary"/>', '<Stack measure="wide">',
      '<Compare mode="columns">', '<Compare mode="rows">', '<Metric surface="flat" compact>',
      '每段荧光笔 ≤ 1 处', '每处 ≤ 14 字', '单屏语义色 ≤ 3 种', '不嵌套',
    ]) expect(prompt).toContain(word);
    expect(prompt).not.toMatch(/MangekyoCanvas\.drag|data-sym|body 写观察任务/);
  }
  expect(research).not.toMatch(/母思想|画布[一二]/);
  for (const mode of ['full', 'cheatsheet'] as const) {
    const prompt = String(TextbookAuthorSkill.buildPrompt({ ...input, mode })[0]!.content);
    const forbidden = prompt.split('\n').find(line => line.includes('一律禁用'));
    for (const label of [
      '画布一', '画布二', '互动画布', '互动图解', '拖动之前先猜', '请先拖动', '先只盯', '下面是一个交互组件',
      '本页要解决什么', '母思想', '一句话带走', '当堂检查',
    ]) expect(forbidden).toContain(label);
    for (const word of ['misconception', 'whyWrong', 'criterion', '至多一句', '已知、所求与约定', '题目要求 → 优先使用的方法']) {
      expect(prompt).toContain(word);
    }
  }
});

it('retains clean contrast rows with no body or a short judgment and strips gated text', () => {
  const sections = [overview, pitfall, {
    ...pitfall, body: '力不反向。', trigger: ' 仅反转磁场 ', whyWrong: ' 磁场也反向了。<PredictGate>隐藏</PredictGate>',
    criterion: [' 先定电流方向。 ', null, '', '先定电流方向。', '再判断安培力。', '多余项'],
  }];
  const draft = TextbookAuthorSkill.parse({ ...chapter({}), sections }, '', input);
  expect(draft.sections[1]).toEqual({ ...pitfall, body: '' });
  expect(draft.sections[2]).toEqual({
    ...pitfall, body: '力不反向。', trigger: '仅反转磁场', criterion: ['先定电流方向。', '再判断安培力。'],
  });
  const bullets = ['触发：反转磁场', '误区：力也反向', '核对：两个因子同时反向'];
  expect(parse({ kind: 'pitfall', bullets: [' ', ...bullets, 1] })).toEqual({ ...lab, kind: 'pitfall', bullets });
  expect(parse({ kind: 'pitfall', body: '力不反向。' })?.body).toBe('力不反向。');
  expect(parse({ kind: 'explanation', heading: '画布一侧的阴影', body: '画布一般用亚麻布制成。' })?.body).toContain('亚麻布');
  expect(parse({ kind: 'explanation', body: '比较父母思想观念的变化。' })?.body).toContain('父母思想');
});

it.each([
  [{ ...pitfall, heading: '画布二：磁场反向' }, '画布二'],
  [{ ...pitfall, body: '拖动之前先猜：安培力是否变向？' }, '拖动之前先猜'],
  [{ heading: pitfall.heading, kind: 'pitfall', body: '力'.repeat(181) }, '超过 180 字'],
  [{ mkx: { source: native, fallback, title: '当堂检查：电流方向' } }, '当堂检查'],
] as const)('MAN-308 sends a named editorial diagnostic to one repair round (%#)', async (section, reason) => {
  const prompts: string[] = [];
  const transport = async (_endpoint: string, payload: string) => {
    prompts.push(JSON.parse(payload).messages.at(-1).content);
    return { model: provider.model, content: JSON.stringify(chapter(prompts.length === 1 ? section : pitfall)) };
  };
  const result = await authorTextbookWithModel(input.context, { provider, transport });
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain(reason);
  expect(result.draft.sections).toEqual([overview, { ...pitfall, body: '' }]);
  expect(sanitize(section)).toEqual([overview]);
});

it('keeps EmergencyCardSkill compatible with >180-char pitfalls when no repair round is configured', async () => {
  const longPitfall = '开口方向漏看会导致判别式与单调区间判断整体反转。'.repeat(10);
  const draft = {
    title: '二次函数急救卡', summary: '3 分钟速查', tags: ['急救'],
    sections: [
      { heading: '易混决策树', kind: 'checklist', body: '先判开口再判判别式。', sourceIds: ['n1'] },
      { heading: '错因陷阱', kind: 'pitfall', body: longPitfall, sourceIds: ['m1'] },
    ],
    sourceIds: ['n1'],
  };
  const result = await compressChapterEmergencyCard(
    {
      candidateKey: 'chapter:c7', targetKind: 'chapter', targetId: 'c7', targetTitle: '二次函数',
      noteIds: ['n1'], mistakes: [{ id: 'm1', summary: '漏看开口' }],
    },
    { provider, transport: async () => ({ model: provider.model, content: JSON.stringify(draft) }) },
  );
  expect(result.draft.sections[1]?.body).toBe(longPitfall);
});

it('checks visible diagram text on chapter and assist paths without interpreting simulation comments as prose', () => {
  const mkx = { source: '<Stack><Callout>本页要解决什么</Callout></Stack>', fallback };
  expect(() => parse({ mkx })).toThrow('本页要解决什么');
  expect(() => TextbookAssistSkill.parse(mkx, '', assist)).toThrow('本页要解决什么');
  const source = sim.replace('s.x = 40', 's.x = 40 // 画布一');
  expect(parse({ mkx: { source, fallback } })?.mkx?.source).toBe(source);
});

it.each([native, sim])('accepts native and continuous diagrams through both structured model paths (%#)', async source => {
  const mkx = { source, fallback, title: '双杆' };
  const body = '<Sym id="v">速度</Sym>从<SymVal id="v" fallback="2"/>开始。';
  const transport = async () => ({ model: provider.model, content: JSON.stringify(chapter({ body, mkx })) });
  const result = await authorTextbookWithModel(input.context, { provider, transport });
  expect(result.draft.sections[1]).toEqual({ ...lab, body, mkx });
  for (const raw of [mkx, { mkx }, { kind: 'mkx', ...mkx }]) {
    expect(TextbookAssistSkill.parse(raw, '', assist)).toEqual({ kind: 'mkx', ...mkx });
  }
  const fence = ['```mkx title="双杆" fallback="' + fallback + '"', source, '```'].join('\n');
  expect(parse({ mkx: { source: fence } })).toEqual({ ...lab, mkx });
  expect(parse({ body: '观察\n' + fence })).toEqual({ ...lab, body: '观察', mkx });
  const response = await assistTextbookBlockWithModel(assist, {
    provider, transport: async () => ({ model: provider.model, content: fence }),
  });
  expect(response.body).toEqual({ kind: 'mkx', ...mkx });
});

it.each([
  '<Form/>', '<Card>', '<Sim>fetch(url)</Sim>', '<Card>答案：1</Card>', '<Card>@calc_1</Card>',
  '<Card>' + '力'.repeat(5500) + '</Card>', '<Slider bind="v"/>'.repeat(4), 'plain text', '```mkx\n<Card/>',
])('requests repair for invalid diagrams and keeps only safe explanations on direct sanitization (%#)', source => {
  const mkx = { source, fallback };
  for (const body of ['观察', instruction, overview.body]) {
    expect(() => parse({ mkx, body })).toThrow(/「实验」mkx 校验失败/);
    expect(sanitize({ mkx, body })).toEqual([overview, { heading: lab.heading, kind: 'explanation', body: fallback }]);
  }
  expect(() => TextbookAssistSkill.parse({ mkx }, '', assist)).toThrow(AuthoringError);
});

it('keeps only safe summaries, even when downgrading an invalid source', () => {
  const source = '<Card>双杆</Card>';
  expect(parse({ mkx: { source, fallback: '<Sym id="v">速度</Sym>逐渐接近。', title: '<script/>' } })?.mkx)
    .toEqual({ source, fallback: '速度逐渐接近。' });
  for (const value of [' ', '<Card/>', '答案：5', '@calc_1', 'assessment_contract']) {
    expect(() => TextbookAssistSkill.parse({ source, fallback: value }, '', assist)).toThrow(/安全或格式检查/);
    expect(sanitize({ body: instruction, mkx: { source: '<Bad/>', fallback: value } })).toEqual([overview]);
  }
});

it('preserves the substantive section if a broken lab has no safe fallback, without accepting an incomplete model reply', () => {
  const raw = chapter({ mkx: { source: '<Bad/>', fallback: '<script/>' } });
  expect(sanitize(raw.sections[1]!)).toEqual([overview]);
  expect(() => TextbookAuthorSkill.parse(raw, '', input)).toThrow('Unsupported mkx element: <Bad>');
  expect(() => TextbookAuthorSkill.parse({ ...raw, sections: [overview] }, '', input)).toThrow(AuthoringError);
  expect(() => TextbookAuthorSkill.parse({ ...raw, sections: raw.sections.slice(1) }, '', input)).toThrow(AuthoringError);
});

it.each([
  ['<Bad/>', 'Unsupported mkx element: <Bad>'],
  ['<Stack><Slider bind="r"/></Stack>', '<Slider bind="r"> 请补全中文 label'],
  ['<Circle radius="3"/>', 'Unsupported mkx attribute: <Circle radius>'],
  ['<Stage><Line stroke="#3b82f6"/></Stage>', 'primary | accent | warn | positive | negative | muted | currentColor | none'],
] as const)('MAN-305 sends %s diagnostics to one repair round in both skills', async (source, reason) => {
  for (const full of [true, false]) {
    const prompts: string[] = [];
    const transport = async (_endpoint: string, payload: string) => {
      prompts.push(JSON.parse(payload).messages.at(-1).content);
      const mkx = { source: prompts.length === 1 ? source : native, fallback };
      const response = full ? chapter({ mkx, body: instruction }) : mkx;
      return { model: provider.model, content: JSON.stringify(response) };
    };
    if (full) {
      const result = await authorTextbookWithModel(input.context, { provider, transport });
      expect(result.draft.sections[1]).toEqual({ ...lab, body: instruction, mkx: { source: native, fallback } });
      expect(prompts[1]).toContain('「实验」');
    } else {
      const result = await assistTextbookBlockWithModel(assist, { provider, transport });
      expect(result.body).toEqual({ kind: 'mkx', source: native, fallback });
    }
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain(reason);
  }
});

it.each([
  [{ source: native }, 'fallback'],
  [{ source: '<Card>答案：1</Card>', fallback }, '剧透标记'],
  [{ source: '<Card>答:mark[案]{kind=trap}：1</Card>', fallback }, '剧透标记'],
  [{ source: '```mkx\n<Card/>', fallback }, '围栏未闭合'],
  [{ source: '<State name="v"/>', fallback }, '缺少可渲染'],
] as const)('distinguishes diagram errors (%#)', (mkx, reason) => {
  expect(() => parse({ body: instruction, mkx })).toThrow(reason);
  expect(() => TextbookAssistSkill.parse({ mkx }, '', assist)).toThrow(reason);
});

it('MAN-305 never emits a lab with only instructions, even after a failed repair', async () => {
  for (const section of [{ body: instruction }, { body: instruction, interaction: {} }]) {
    expect(() => parse(section)).toThrow('缺少 mkx 或有效的 interaction');
    expect(sanitize(section)).toEqual([overview]);
  }
  const body = instruction + '\n```mkx fallback="图示"\n<Card/>';
  expect(() => parse({ body })).toThrow('围栏未闭合');
  let attempts = 0;
  const transport = async () => {
    attempts++;
    return { model: provider.model, content: JSON.stringify(chapter({ body })) };
  };
  await expect(authorTextbookWithModel(input.context, { provider, transport })).rejects.toMatchObject({
    message: '这一章没能生成，请稍后重试。', cause: expect.objectContaining({ message: expect.stringContaining('围栏未闭合') }),
  });
  expect(attempts).toBe(2);
});

it('MAN-305 strips gated answers and stray tags only from prose', () => {
  const gate = '<PredictGate skippable prompt="v > 0?"><Card>揭示内容</Card></PredictGate>';
  const mkx = { source: native + gate, fallback };
  for (const tail of [gate, '<PredictGate skippable />', '</PredictGate>', '<PredictGate skippable>隐藏', '<PredictGate prompt="']) {
    expect(parse({ body: instruction + tail, mkx })).toEqual({ ...lab, body: instruction, mkx });
  }
  const text = '<Sym id="v">速度</Sym>变化。';
  expect(parse({ kind: 'explanation', body: instruction + gate + text })?.body).toBe(instruction + text);
});

const brokenLine = '<Stage><Line stroke="blue"/></Stage>';
const brokenLab = { ...lab, mkx: { source: brokenLine, fallback } };

it('MAN-325 requests a precise repair first, then preserves the fallback and surrounding sections in order', async () => {
  const prompts: string[] = [];
  const validLab = { ...lab, heading: '相对速度', mkx: { source: native, fallback } };
  const draft = { ...chapter({}), sections: [overview, { ...brokenLab, body: instruction }, validLab, pitfall] };
  const transport = async (_endpoint: string, payload: string) => {
    prompts.push(JSON.parse(payload).messages.at(-1).content);
    return { model: provider.model, content: JSON.stringify(draft) };
  };
  const result = await authorTextbookWithModel(input.context, { provider, transport });
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain('<Line stroke> "blue"');
  expect(prompts[1]).toContain('primary | accent | warn | positive | negative | muted | currentColor | none');
  expect(prompts[1]).toContain('url(#mk-...)');
  expect(result.draft.sections).toEqual([
    overview, { heading: lab.heading, kind: 'explanation', body: fallback }, validLab, { ...pitfall, body: '' },
  ]);
});

it.each([
  [overview, { ...lab, mkx: { source: brokenLine } }, pitfall],
  [overview, { ...lab, mkx: { source: brokenLine, fallback: '答案：5' } }, pitfall],
  [brokenLab, brokenLab],
  [brokenLab],
  [overview, brokenLab, { ...pitfall, body: '当堂检查' }],
  [overview, { ...brokenLab, heading: '当堂检查' }],
  [overview, { ...lab, mkx: { source: brokenLine + '<Card>当堂检查</Card>', fallback } }],
  [overview, brokenLab, { ...lab, mkx: { source: brokenLine } }],
].map(sections => ({ sections })))('MAN-325 refuses unsafe, incomplete or entirely degraded drafts (%#)', async ({ sections }) => {
  const content = JSON.stringify({ ...chapter({}), sections });
  const transport = async () => ({ model: provider.model, content });
  await expect(authorTextbookWithModel(input.context, { provider, transport })).rejects.toMatchObject({
    status: 502, code: 'model_failed', message: '这一章没能生成，请稍后重试。', cause: expect.any(Error),
  });
});

it.each(['not JSON', JSON.stringify({ mkx: { source: brokenLine }, sections: [overview, lab] })])(
  'MAN-325 keeps parser and diagram diagnostics internal for both skills (%#)', async content => {
    const transport = async () => ({ model: provider.model, content });
    for (const call of [
      () => authorTextbookWithModel(input.context, { provider, transport }),
      () => assistTextbookBlockWithModel(assist, { provider, transport }),
    ]) {
      await expect(call()).rejects.toMatchObject({
        message: expect.stringMatching(/^[\p{Script=Han}，。]+$/u),
        cause: expect.objectContaining({ message: expect.stringMatching(/JSON|mkx/) }),
      });
    }
  },
);

it('MAN-307 只允许微检验使用候选和见证共有的题号', () => {
  const candidate = { questionId: 'bank', rev: 2, prompt: '回路电流如何变化？', conceptIds: ['c'] };
  const context = {
    topic, candidateQuestions: [candidate, { ...candidate, questionId: 'missing' }], witnessFactIds: ['bank', 'other', 'c'],
  };
  const args = { ...input, context };
  const messages = TextbookAuthorSkill.buildPrompt(args);
  expect(messages.at(-1)?.content).toContain(JSON.stringify(candidate));
  const section = (questionId: string, kind = 'check') => {
    const raw = chapter({ ...overview, kind, questionId });
    return TextbookAuthorSkill.parse(raw, '', args).sections[1];
  };
  expect(section('bank')?.questionId).toBe('bank');
  for (const id of ['missing', 'other', 'c', 'invented']) expect(section(id)?.questionId).toBeUndefined();
  expect(section('bank', 'example')?.questionId).toBeUndefined();
});
