import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createToolResultArchive, SkillRegistry } from '@mangekyo/executor-agent-platform';
import { isSpoilerMarkup } from '@mangekyo/kernel';
import { validateMkxSource } from '@mangekyo/presentation-runtime/mkx';
import { expandPreset } from './pack-manifest.ts';
import { gradingParameters, loadPacks, packGuidance, packPrompt } from './packs.ts';

const root = join(import.meta.dirname, 'packs');
const science = 'zj-gaokao-physics-chem-bio';
const reading = 'academic-paper-reading';
const load = (key?: string) => loadPacks(key ? { MANGEKYO_PACK_DISCIPLINE: key } : {});

it('MAN-304 只发布逐项声明的清单、技能和参考资料，拒绝脚本、链接与孤立文件', () => {
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => !entry.isDirectory());
  const actual = files.map(entry => {
    expect(entry.isFile()).toBe(true);
    return relative(root, join(entry.parentPath, entry.name));
  });
  const declared = readdirSync(root).flatMap(id => {
    const { packs } = load(id);
    expect(packs.map(p => p.id)).toEqual([id]);
    return [join(id, 'mangekyo-pack.yaml'), ...packs[0]!.skills.flatMap(skill => {
      const dir = join(id, 'skills', skill.id);
      return [join(dir, 'SKILL.md'), ...skill.resources.map(([file]) => join(dir, file))];
    })];
  });
  expect(actual.sort()).toEqual(declared.sort());
});

it('不选学科时不注入，按精确键启用，拒绝跨包调用', () => {
  for (const scope of [load(), load('Physics'), load('paper')]) {
    expect(scope.packs).toEqual([]);
    expect(packGuidance(scope)).toBe('');
  }
  for (const key of ['物理', '化学', '生物', 'physics', 'chemistry', 'biology'])
    expect(load(key).packs.map(p => p.id)).toEqual([science]);
  expect(load('research-reading').packs.map(p => p.id)).toEqual([reading]);
  expect(() => packPrompt({ promptMkx: '@pack/' + science + '/ray-probe' }, load(reading))).toThrow();
  expect(() => packPrompt({ promptMkx: '@pack/' + reading + '/challenge' }, load(science))).toThrow();
});

it.each([science, reading])('%s 两个作用域均通过 read_skill 按需读取，激活名可回查 Lift', async id => {
  const catalog = load(id);
  const pack = catalog.packs[0]!;
  expect(pack.skills.map(s => s.scope).sort()).toEqual(['background', 'companion']);
  for (const skill of pack.skills) {
    const registry = new SkillRegistry();
    catalog.register(registry, skill.scope);
    expect(registry.list().map(s => s.name)).toEqual([skill.name]);
    const onSkillActivated = vi.fn();
    const read = registry.createTools({ onSkillActivated }).find(t => t.name === 'read_skill')!;
    const result = await read.execute({ name: skill.name }, {
      round: 1, step: 1, callId: 'read', priorRead: Promise.resolve(), archive: createToolResultArchive(),
    });
    expect(result).toMatchObject({ content: expect.stringContaining(JSON.stringify(skill.document.body)) });
    expect(onSkillActivated).toHaveBeenCalledWith(skill.name);
    expect(registry.get(skill.name)?.document.frontmatter.metadata?.liftId).toBe(skill.liftId);
    for (const [file, content] of skill.resources)
      expect(registry.readResource(skill.name, file)).toEqual({ ok: true, content });
  }
});

it.each([science, reading])('%s 全量模板展开后可呈现且无剧透，量规与计算权限随学科切换', id => {
  const catalog = load(id);
  expect(catalog.calculatorAllowed).toBe(id !== science);
  expect(catalog.strictPrecision).toBe(id === science);
  expect(catalog.policy).toContain('@check');
  expect(catalog.policy).toContain('@unknown');
  for (const { preset } of catalog.presets) {
    const source = expandPreset(preset);
    expect(validateMkxSource(source, { mode: preset.mode === 'prompt' ? 'prompt' : 'presentation' }).ok).toBe(true);
    expect(isSpoilerMarkup(source) || isSpoilerMarkup(preset.fallback)).toBe(false);
  }
  expect(packGuidance(catalog)).not.toContain('"expected"');
  const raw = { expected: 2, tolerance: 0 };
  expect(gradingParameters('numeric-equivalence@1', raw, catalog)).toEqual(id === science ? undefined : raw);
});

it.each([
  [science, 'ray-probe', 'axis'], [reading, 'claim-probe', 'claim'], [reading, 'challenge', 'alternative'],
])('MAN-345 %s/%s 提示完整公开作答声明，不带核验内容', (id, template, slotId) => {
  const guidance = packGuidance(load(id));
  const signature = JSON.stringify([{ slotId, schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }]);
  expect(guidance).toContain('ask_learner promptMkx=@pack/' + id + '/' + template + ' slots=' + signature + ' 预设勿传 check');
  expect(guidance).not.toMatch(/"expected"|"criteria"/);
});
