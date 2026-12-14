import { afterEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SkillRegistry } from '@mangekyo/executor-agent-platform';
import { validateMkxAssessmentBindings, validateMkxSource } from '@mangekyo/presentation-runtime/mkx';
import { allowedPackTool, publicPackArguments } from './companion-tools.ts';
import { expandPreset, parsePack } from './pack-manifest.ts';
import { gradingParameters, loadPacks, packGuidance, packPrompt, summarizeActivePacks } from './packs.ts';

const header = { apiVersion: 'mangekyo.pack/v1', id: 'lab', disciplines: ['science'], version: '1.0.0' };
const parse = (data: object) => parsePack(JSON.stringify({ ...header, ...data }), {});
const dir = mkdtempSync(join(tmpdir(), 'pack-tests-'));
const env = { MANGEKYO_PACK_DIR: dir, MANGEKYO_PACK_DISCIPLINE: 'science' };
const root = join(dir, 'lab');
const skill = { id: 'guide', scope: 'companion', liftId: 'practice', references: ['card.md'] };
const card = join(root, 'skills/guide/references/card.md');
function install(data: object, text = 'Compare observations.', title?: string) {
  mkdirSync(join(root, 'skills/guide/references'), { recursive: true });
  writeFileSync(join(root, 'mangekyo-pack.yaml'), JSON.stringify({ ...header, ...data }));
  writeFileSync(join(root, 'skills/guide/SKILL.md'), [
    '---', 'name: guide', ...(title ? ['title: ' + title] : []), 'description: Practice', 'metadata:',
    '  runtime: agent', '  scope: companion',
    '  liftId: practice', '---', text,
  ].join('\n'));
  writeFileSync(card, 'Review the units.');
}
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('MAN-304 YAML 仅接受一个无标签、无别名、无重复键的数据文档', () => {
  const valid = 'apiVersion: mangekyo.pack/v1\nid: lab\nversion: 1.0.0\ndisciplines: [science]\n';
  expect(parsePack(valid).id).toBe('lab');
  for (const extra of ['id: dup', 'skills: !exec []', 'skills: &s []\nrubrics: *s', '---\nid: other', '__proto__: {}'])
    expect(() => parsePack(valid + extra)).toThrow();
  for (const data of [{ apiVersion: 'mangekyo.pack/v2' }, { disciplines: [] }, { version: 'latest' }, { id: '../lab' }])
    expect(() => parse(data)).toThrow();
  for (const suffix of ['js', 'mjs', 'cjs', 'ts', 'tsx', 'TSX'])
    expect(() => parse({ skills: [{ ...skill, references: ['file.' + suffix] }] })).toThrow();
});

it('按学科隔离目录，按需读取经验证的快照，拒绝链接和重名', () => {
  install({ skills: [skill] });
  expect(loadPacks({ ...env, MANGEKYO_PACK_DISCIPLINE: 'history' }).packs).toHaveLength(0);
  const scope = loadPacks(env);
  const companion = new SkillRegistry(), background = new SkillRegistry();
  scope.register(companion, 'companion');
  scope.register(background, 'background');
  expect(companion.createTools().map(t => t.name)).toEqual(['read_skill', 'read_skill_resource']);
  expect(companion.get('lab-guide')?.document.frontmatter.metadata?.liftId).toBe('practice');
  expect(background.has('lab-guide')).toBe(false);
  rmSync(card);
  symlinkSync(join(root, 'mangekyo-pack.yaml'), card);
  expect(companion.readResource('lab-guide', 'references/card.md')).toEqual({ ok: true, content: 'Review the units.' });
  expect(() => loadPacks(env)).toThrow('symlink');
  expect(() => scope.register(companion, 'companion')).toThrow();
});

const hook = { id: 'review', event: 'attempt.submitted', cooldownHours: 1, action: { kind: 'schedule_agent_job', recipe: 'audit' } };
const recipe = {
  skills: [{ id: 'inspect', scope: 'background', liftId: 'inspect' }],
  backgroundRecipes: [{ id: 'audit', skill: 'inspect', maxTokens: 1024 }],
};
const ingest = { id: 'notes', readOnly: true, url: 'https://docs.example.org/intro', label: 'Notes' };
const mcp = { serverId: 'public', name: 'lookup', readOnly: true };
const diagram = { id: 'plot', fallback: 'Plot', mode: 'presentation' as const, source: '<Card>Plot</Card>' };

it('MAN-351 只公开学科标签和判题摘要，外置文本夹带的路径、摘要和标识整条舍弃', () => {
  const builtins = ['zj-gaokao-physics-chem-bio', 'academic-paper-reading'];
  const summaries = builtins.flatMap(id => summarizeActivePacks(loadPacks({ MANGEKYO_PACK_DISCIPLINE: id })));
  expect(summaries).toMatchObject([
    { title: '浙江物化生', disciplines: ['物理', '化学', '生物'], eventHookCount: 2, calculatorAllowed: false, strictPrecision: true },
    { title: '论文精读', disciplines: ['学术论文精读'], eventHookCount: 1, calculatorAllowed: true, strictPrecision: false },
  ]);
  expect(summaries.every(summary => summary.rules.length > 0)).toBe(true);
  const secrets = ['mangekyo-pack.yaml', 'digest', 'liftId', 'serverId', 'MANGEKYO_PACK_DIR', 'a'.repeat(64), 'lab', 'practice', 'public'];
  const checks = [...secrets.map(value => '@check 核对' + value), '@check 对照实验', '@unknown 样本数量待核实'];
  install({ skills: [skill], mcpTools: [mcp], disciplines: ['science', '科学', '学科lab', '内部MANGEKYO_PACK_DIR', 'other-slug'],
    rubrics: [{ id: 'trial', checks }] }, undefined, '观察 /Users/private');
  const custom = summarizeActivePacks(loadPacks(env));
  expect(custom).toMatchObject([{ title: '科学', disciplines: ['科学'], rules: ['对照实验', '样本数量待核实'] }]);
  const json = JSON.stringify([...summaries, ...custom]);
  for (const token of [...builtins, ...secrets, '/Users/', 'MANGEKYO_PACK', '@check', '@unknown']) expect(json).not.toContain(token);
  install({ skills: [skill] }, undefined, '观察与实验');
  expect(summarizeActivePacks(loadPacks(env))[0]?.title).toBe('观察与实验');
});

it('① 禁止 DB、SQL、写事实和命令回调', () => {
  for (const kind of ['sql', 'db', 'applyFactWrites', 'command', 'popup'])
    expect(() => parse({ ...recipe, eventHooks: [{ ...hook, action: { kind } }] })).toThrow();
  expect(() => parse({ sql: 'SELECT 1' })).toThrow();
});

it('② 题面、追问和降级文本在加载及展开时拦截剧透和非法标签', () => {
  for (const source of ['<Card>标准答案：4</Card>', '<InputSlot answer="4"/>', '<Unknown/>']) {
    for (const mode of ['presentation', 'prompt'] as const) {
      const bad = { ...diagram, mode, source };
      expect(() => parse({ mkxPresets: [bad] })).toThrow();
      expect(() => expandPreset(bad)).toThrow();
    }
  }
  expect(() => expandPreset({ ...diagram, fallback: '解析：4' })).toThrow();
  expect(() => expandPreset({ ...diagram, fallback: 'file:solution' })).toThrow();
  expect(() => expandPreset({ ...diagram, source: 'blob:asset' })).toThrow();
});

it.each([['force-probe', 'forces', 'DrawLayer'], ['ray-probe', 'axis', 'ChoiceGroup']])(
  'MAN-362 %s 图解与结构化控件共享可提交的槽位', (id, slotId, tag) => {
    const catalog = loadPacks({ MANGEKYO_PACK_DISCIPLINE: '物理' });
    const { key, slots } = catalog.presets.find(entry => entry.preset.id === id)!;
    expect(slots).toEqual([{ slotId, schemaVersion: '1', fields: [{ path: '', kind: 'structured' }] }]);
    const expanded = packPrompt({ promptMkx: '@pack/' + key, slots }, catalog);
    expect(expanded).not.toHaveProperty('check');
    const result = validateMkxSource(String(expanded.promptMkx), { mode: 'prompt', declaredSlots: slots! });
    if (!result.ok) throw Error(result.error);
    expect(validateMkxAssessmentBindings(result.doc, slots!).ok).toBe(true);
    const stack = result.doc.children.find(n => n.kind === 'element')!;
    const children = stack.children.filter(n => n.kind === 'element');
    const stage = children.find(n => n.tag === 'Stage')!;
    expect([...children, ...stage.children]).toContainEqual(expect.objectContaining({ tag, attrs: expect.objectContaining({ bindSlot: slotId }) }));
  },
);

it('③ 外源禁止追加用途或读取冻结、已擦除内容', () => {
  for (const change of [{ purpose: ['teaching'] }, { memoryHold: true }, { includeErased: true }, { turnOnly: false }])
    expect(() => parse({ ingestConnectors: [{ ...ingest, ...change }] })).toThrow();
  for (const url of ['https://127.0.0.1/x', 'https://host.internal/x', 'http://localhost', 'https://docs.example.org/../x'])
    expect(() => parse({ ingestConnectors: [{ ...ingest, url }] })).toThrow();
});

it('④ 三色、sticky 和原创保护不可降级，MCP 要求双重只读及显式授权，隐私查询拒发', () => {
  const action = { kind: 'proposal', topic: 'review', level: 2, recipe: 'audit' };
  expect(parse({ ...recipe, eventHooks: [{ ...hook, action }] }).eventHooks).toHaveLength(1);
  for (const change of [{ level: 1 }, { level: 0 }, { sticky: false }, { overwriteOriginal: true }])
    expect(() => parse({ ...recipe, eventHooks: [{ ...hook, action: { ...action, ...change } }] })).toThrow();
  expect(() => parse({ mcpTools: [{ ...mcp, readOnly: false }] })).toThrow();
  install({ mcpTools: [mcp] });
  const catalog = loadPacks(env);
  const server = { id: 'public', url: 'https://example.org', allowedTools: ['lookup', 'write'] };
  const lookup = { name: 'lookup', readOnly: true as const };
  expect(allowedPackTool(server, lookup, catalog)).toBe(true);
  expect(allowedPackTool(server, { name: 'lookup' }, catalog)).toBe(false);
  expect(allowedPackTool(server, { ...lookup, name: 'write' }, catalog)).toBe(false);
  expect(allowedPackTool({ ...server, allowedTools: [] }, lookup, catalog)).toBe(false);
  for (const args of [{ query: 'a@b.org' }, { query: 'Amy' }, { query: '123456789' }, { query: 'topic', note: 'PII' }])
    expect(publicPackArguments(args, ['姓名：Amy'])).toBe(false);
  expect(publicPackArguments({ query: 'photosynthesis' }, [])).toBe(true);
});

it('⑤ 只接受固定平台 Sim、无外链图解和管理员批准的容器摘要', async () => {
  for (const source of ['<script/>', '<Sim>fn()</Sim>', '<Card style="x"/>', 'javascript:x', 'https://x', 'dangerouslySetInnerHTML'])
    expect(() => parse({ mkxPresets: [{ ...diagram, source }] })).toThrow();
  expect(expandPreset({ id: 'motion', mode: 'sim', periodSeconds: 2, fallback: 'Motion' })).toContain('<Sim');
  const image = 'sandbox@sha256:' + 'a'.repeat(64);
  const runtime = { language: 'python', image };
  const approved = { ...env, MANGEKYO_PACK_IMAGES: image };
  for (const change of [{ network: true }, { rlimit: 9999 }, { image: 'sandbox:latest' }, { image: image.replace('a', 'b') }])
    expect(() => parsePack(JSON.stringify({ ...header, sandboxRuntimes: [{ ...runtime, ...change }] }), approved)).toThrow();
  install({ sandboxRuntimes: [runtime] });
  expect(() => loadPacks(env)).toThrow();
  const run = loadPacks(approved).sandbox()!;
  await expect(run({ language: 'python', sourceCode: '', cases: [{ caseId: 'x', input: '' }],
    limits: { memoryMb: 513, timeoutMs: 200, maxOutputBytes: 512 } })).rejects.toThrow();
  approved.MANGEKYO_PACK_IMAGES = '';
  await expect(run({ language: 'python', sourceCode: '', cases: [],
    limits: { memoryMb: 128, timeoutMs: 200, maxOutputBytes: 512 } })).rejects.toThrow('管理员');
});

it('⑥ 冷却、预算、静音、抢占和依据熔断均不可覆写', () => {
  expect(parse({ ...recipe, eventHooks: [hook] }).eventHooks).toHaveLength(1);
  for (const change of [{ cooldownHours: 0 }, { minCount: 2 }, { quietDuringCarePause: false }, { quietDuringExamTaper: false },
    { dailyBudgetUsd: 99 }, { basisDigest: 'rotate' }, { strikes: 9 }, { event: 'custom' }, { preemptible: false }])
    expect(() => parse({ ...recipe, eventHooks: [{ ...hook, ...change }] })).toThrow();
  expect(() => parse({ ...recipe, backgroundRecipes: [{ ...recipe.backgroundRecipes[0], maxTokens: 4097 }] })).toThrow();
});

it('⑦ 禁止伪造证据、修改调度或带入自定义判定器，数值预设只展开参数', () => {
  const fp = { id: 'mass', evaluator: 'numeric-equivalence@1', tolerance: 0.01, significantFigures: 2 };
  for (const change of [{ evidenceTier: 'independent' }, { fsrs: 'ungradable' }, { fire: true }, { evaluator: 'custom' }])
    expect(() => parse({ fastPassPresets: [{ ...fp, ...change }] })).toThrow();
  install({ fastPassPresets: [fp], rubrics: [{ id: 'exam', calculatorAllowed: false,
    significantFiguresStrict: true, checks: ['@check units', '@unknown reasoning'] }] });
  const catalog = loadPacks(env);
  expect(catalog.calculatorAllowed).toBe(false);
  expect(packGuidance(catalog)).toContain('@unknown');
  const args = { packPreset: 'lab/mass', expected: 2 };
  expect(gradingParameters(fp.evaluator, args, catalog)).toEqual({ expected: 2, tolerance: 0.01, significantFigures: 2 });
  expect(gradingParameters(fp.evaluator, { ...args, tolerance: 2 }, catalog)).toBeUndefined();
  expect(gradingParameters(fp.evaluator, { expected: 2, tolerance: 0 }, catalog)).toBeUndefined();
});

it('⑧ Lift 标识须双向匹配，技能与参考资料禁止中文正则和脚本', () => {
  expect(() => parse({ skills: [{ id: 'guide', scope: 'companion' }] })).toThrow();
  install({ skills: [{ ...skill, liftId: 'other' }] });
  expect(() => loadPacks(env)).toThrow();
  install({ skills: [skill] }, '/^先看|为什么/u');
  expect(() => loadPacks(env)).toThrow();
  install({ skills: [skill] });
  writeFileSync(card, 'new RegExp("先看")');
  expect(() => loadPacks(env)).toThrow();
});
