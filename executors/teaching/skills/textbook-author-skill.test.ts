import { expect, it } from 'vitest';
import { AuthoringError } from '../authoring-shared.ts';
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
    expect(prompt[0]?.content).toContain('<PredictGate> 仅用于 mkx.source，严禁写入纯文本 section.body');
  }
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
  ['<Circle radius="3"/>', 'Invalid mkx attribute: <Circle radius>'],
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
  await expect(authorTextbookWithModel(input.context, { provider, transport })).rejects.toThrow('围栏未闭合');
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
