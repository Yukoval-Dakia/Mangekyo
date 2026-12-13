import { expect, it } from 'vitest';
import { AuthoringError } from '../authoring-shared.ts';
import {
  assistTextbookBlockWithModel, authorTextbookWithModel, TextbookAssistSkill, TextbookAuthorSkill,
} from './textbook-author-skill.ts';

const topic = '电磁感应与动量';
const input = { context: { topic }, mode: 'full' } as const;
const assist = { pageTitle: topic, targetText: '双杆的速度差逐渐减小。', action: 'interactive_lab' } as const;
const overview = { heading: '系统', kind: 'overview', body: '忽略摩擦，研究两杆组成的系统。' };
const lab = { heading: '实验', kind: 'interactive', body: '' };
const fallback = '速度差减小，两杆总动量不变。';
const chapter = (section: object) => ({ title: topic, summary: '双杆模型', sections: [overview, { ...lab, ...section }] });
const parse = (section: object) => TextbookAuthorSkill.parse(chapter(section), '', input).sections[1];
const provider = { baseUrl: 'https://example.test/v1', model: 'test' };
const native = [
  '<State name="v" initial={2}/><Derive name="p" expr={3*v}/>',
  '<Stack><Slider bind="v" min={1} max={10} step={1} label="速度"/>',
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
])('rejects invalid diagrams and keeps a readable chapter (%#)', source => {
  const mkx = { source, fallback };
  expect(parse({ mkx, body: '观察' })).toEqual({ ...lab, body: '观察 ' + fallback });
  expect(parse({ mkx, body: overview.body })).toEqual({ ...lab, body: overview.body });
  expect(() => TextbookAssistSkill.parse({ mkx }, '', assist)).toThrow(AuthoringError);
});

it('keeps only safe summaries, even when downgrading an invalid source', () => {
  const source = '<Card>双杆</Card>';
  expect(parse({ mkx: { source, fallback: '<Sym id="v">速度</Sym>逐渐接近。', title: '<script/>' } })?.mkx)
    .toEqual({ source, fallback: '速度逐渐接近。' });
  for (const value of [' ', '<Card/>', '答案：5', '@calc_1', 'assessment_contract']) {
    expect(() => TextbookAssistSkill.parse({ source, fallback: value }, '', assist)).toThrow(/安全或格式检查/);
    expect(parse({ body: overview.body, mkx: { source: '<Bad/>', fallback: value } })).toEqual({ ...lab, body: overview.body });
  }
});

it('preserves the substantive section if a broken lab has no safe fallback, without accepting an incomplete model reply', () => {
  const raw = chapter({ mkx: { source: '<Bad/>', fallback: '<script/>' } });
  expect(TextbookAuthorSkill.parse(raw, '', input).sections).toEqual([overview]);
  expect(() => TextbookAuthorSkill.parse({ ...raw, sections: [overview] }, '', input)).toThrow(AuthoringError);
  expect(() => TextbookAuthorSkill.parse({ ...raw, sections: raw.sections.slice(1) }, '', input)).toThrow(AuthoringError);
});
