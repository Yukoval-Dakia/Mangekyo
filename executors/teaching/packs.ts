import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { mkxPromptSlots, parseMkx } from '@mangekyo/presentation-runtime/mkx';
import { parseSkillMarkdown } from '@mangekyo/contracts/skill-spec';
import type { SkillRegistry } from '@mangekyo/executor-agent-platform';
import { approvedPackImage, resolveCodeSandboxRunner, type CodeSandboxRunRequest } from '@mangekyo/executor-code-sandbox';
import { declaration, expandPreset, guardText, parsePack, type Pack } from './pack-manifest.ts';

function read(root: string, ...segments: string[]) {
  let file = root;
  for (const segment of segments) {
    file = join(file, segment);
    if (lstatSync(file).isSymbolicLink()) throw Error('Pack symlink');
  }
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 131072) throw Error('Invalid pack file');
  return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file));
}

function instructions(raw: string) {
  guardText(raw);
  if (Buffer.byteLength(raw) > 32768 || /[<>]|\/\/|https?:|!\[|~~~|```|(?:^|\s)[@#]?(?:eval|Function)\s*\(/i.test(raw))
    throw Error('Unsafe pack instructions');
  return raw;
}

function readSkill(root: string, pack: Pack, entry: Pack['skills'][number]) {
  const { id, scope, liftId } = entry;
  const raw = instructions(read(root, 'skills', id, 'SKILL.md'));
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)?.[1];
  if (!header) throw Error('Missing SKILL.md header');
  z.strictObject({
    name: z.literal(id), description: z.string().max(512), title: z.string().optional(),
    metadata: z.strictObject({ runtime: z.literal('agent'), scope: z.literal(scope), liftId: z.literal(liftId) }),
  }).parse(declaration(header));
  const parsed = parseSkillMarkdown(raw);
  const name = pack.id + '-' + id;
  const role = scope === 'background' ? 'background' as const : 'secondary' as const;
  const document = { ...parsed, frontmatter: { ...parsed.frontmatter, name, role } };
  const resources = entry.references.map(file => [
    'references/' + file, instructions(read(root, 'skills', id, 'references', file)),
  ] as const);
  return { document, resources, name, liftId, scope, id };
}

function unique(values: string[]) {
  if (new Set(values).size !== values.length) throw Error('Duplicate pack declaration');
}

function discover(root: string, env: NodeJS.ProcessEnv) {
  if (lstatSync(root).isSymbolicLink()) throw Error('Pack symlink');
  const dirs = readdirSync(root, { withFileTypes: true }).filter(d => !d.name.startsWith('.'));
  if (dirs.length > 32) throw Error('Too many packs');
  return dirs.flatMap(dir => {
    if (!dir.isDirectory()) throw Error('Expected pack directory');
    const folder = join(root, dir.name);
    const pack = parsePack(read(folder, 'mangekyo-pack.yaml'), env);
    const discipline = env.MANGEKYO_PACK_DISCIPLINE;
    return discipline && pack.disciplines.includes(discipline) ? [{ folder, pack }] : [];
  });
}

export function loadPacks(env: NodeJS.ProcessEnv) {
  const discipline = env.MANGEKYO_PACK_DISCIPLINE;
  const external = env.MANGEKYO_PACK_DIR ? discover(env.MANGEKYO_PACK_DIR, env) : [];
  const overrides = new Set(external.map(({ pack }) => pack.id));
  const builtin = discipline ? discover(join(import.meta.dirname, 'packs'), env) : [];
  const selected = [...builtin.filter(({ pack }) => !overrides.has(pack.id)), ...external];
  if (selected.length > 32) throw Error('Too many packs');
  let bytes = 0;
  const packs = selected.map(({ folder, pack }) => {
    for (const group of [pack.skills, pack.rubrics, pack.mkxPresets, pack.fastPassPresets, pack.backgroundRecipes, pack.eventHooks])
      unique(group.map(item => item.id));
    unique(pack.fastPassPresets.flatMap(item => 'prompt' in item ? [item.prompt] : []));
    const skills = pack.skills.map(item => readSkill(folder, pack, item));
    const contents = JSON.stringify([discipline, pack, skills]);
    bytes += Buffer.byteLength(contents);
    if (bytes > 4194304) throw Error('Oversize pack collection');
    const digest = createHash('sha256').update(contents).digest('hex');
    return { ...pack, skills, digest };
  });
  const skills = packs.flatMap(pack => pack.skills);
  const connectors = packs.flatMap(pack => pack.ingestConnectors.map(c => ({ ...c, id: pack.id + '-' + c.id })));
  const runtimes = packs.flatMap(pack => pack.sandboxRuntimes);
  const tools = packs.flatMap(pack => pack.mcpTools);
  const rubrics = packs.flatMap(pack => pack.rubrics);
  unique(packs.map(p => p.id));
  unique(skills.map(s => s.name));
  unique(skills.map(s => s.liftId));
  unique(connectors.map(c => c.id));
  unique(runtimes.map(r => r.language));
  unique(tools.map(t => t.serverId + '/' + t.name));
  const recipes = packs.flatMap(p => p.backgroundRecipes.map(r => ({
    ...r, key: p.digest + '/' + r.id, name: p.id + '-' + r.skill, skillId: 'pack/' + p.id + '/' + r.id,
  })));
  const numeric = packs.flatMap(pack => pack.fastPassPresets.flatMap(f => {
    if (!('evaluator' in f)) return [];
    const { evaluator, id, ...parameters } = f;
    return [{ key: pack.id + '/' + id, evaluator, parameters }];
  }));
  const presets = packs.flatMap(p => p.mkxPresets.map(preset => ({
    key: p.id + '/' + preset.id, preset, fastPass: p.fastPassPresets.filter(f => 'prompt' in f).find(f => f.prompt === preset.id),
  })));
  const policy = rubrics.length ? '\n本学科的考纲约束与量规（不可放宽，未知项不得计分）：' + JSON.stringify(rubrics) : '';
  const previews = presets.map(({ preset, key, fastPass }) => {
    const source = expandPreset(preset);
    const preview = preset.fallback + '\n' + source;
    if (preset.mode !== 'prompt') return preview;
    const slots = fastPass
      ? [{ slotId: fastPass.slotId, schemaVersion: '1', fields: [{ path: '', kind: fastPass.expected.kind }] }]
      : mkxPromptSlots(parseMkx(source, { mode: 'prompt' }));
    return 'ask_learner promptMkx=@pack/' + key + ' slots=' + JSON.stringify(slots) + ' 预设勿传 check。\n' + preview;
  });
  const guidance = [policy, ...skills.map(s => s.document.frontmatter.description),
    ...previews, JSON.stringify(numeric)];
  if (Buffer.byteLength(guidance.join('\n')) > 32768) throw Error('Oversize pack guidance');
  return {
    packs, connectors, tools, recipes, presets, policy, numeric, previews,
    calculatorAllowed: !rubrics.some(r => r.calculatorAllowed === false),
    strictPrecision: rubrics.some(r => r.significantFiguresStrict),
    register(registry: SkillRegistry, scope: 'companion' | 'background', only?: string) {
      for (const skill of skills) {
        if (skill.scope !== scope || (only && skill.name !== only)) continue;
        if (registry.has(skill.name)) throw Error('Pack shadows existing skill');
        registry.registerDocument(skill.document, { source: 'external', resources: new Map(skill.resources) });
      }
    },
    sandbox(base?: (request: CodeSandboxRunRequest) => Promise<unknown>) {
      const fallback = resolveCodeSandboxRunner(env, base)?.run;
      if (!runtimes.length) return fallback;
      return async (request: CodeSandboxRunRequest) => {
        const runtime = runtimes.find(r => r.language === request.language);
        if (!runtime) {
          if (!fallback) throw Error('No approved sandbox');
          return fallback(request);
        }
        const image = approvedPackImage(runtime.image, env);
        return resolveCodeSandboxRunner({ ...env, MANGEKYO_CODE_SANDBOX_IMAGE: image })!.run(request);
      };
    },
  };
}

// A single-learner host and its workers use the same administrator-selected discipline for their lifetime.
export const activePacks = loadPacks(process.env);

export function gradingParameters(evaluator: string, raw: Record<string, unknown>, catalog = activePacks) {
  let parameters = raw;
  if (Object.hasOwn(raw, 'packPreset')) {
    const found = catalog.numeric.find(p => p.evaluator === evaluator && p.key === raw.packPreset);
    if (!found || Object.keys(raw).some(k => k !== 'packPreset' && k !== 'expected')) return;
    parameters = { ...found.parameters, expected: raw.expected };
  }
  if (catalog.strictPrecision && ['numeric-equivalence@1', 'numeric-tolerance@1'].includes(evaluator) &&
      parameters.significantFigures === undefined) return;
  return parameters;
}

export class PackPromptError extends Error {
  constructor(readonly issue: 'unknown' | 'sealed') {
    super(issue === 'unknown' ? 'Unknown pack prompt' : 'Preset checks are sealed');
  }
}

export function packPrompt(args: Record<string, unknown>, catalog = activePacks) {
  const entry = catalog.presets.find(p => p.preset.mode === 'prompt' && '@pack/' + p.key === args.promptMkx);
  if (!entry) {
    if (typeof args.promptMkx === 'string' && args.promptMkx.startsWith('@pack/')) throw new PackPromptError('unknown');
    return args;
  }
  if (args.check !== undefined) throw new PackPromptError('sealed');
  const fp = entry.fastPass;
  return {
    ...args, promptMkx: expandPreset(entry.preset), fallback: entry.preset.fallback,
    ...(fp && !(catalog.strictPrecision && fp.expected.kind === 'numeric') && {
      check: { evaluator: 'fast_pass', criteria: [{ slotId: fp.slotId, path: '', value: fp.expected }] },
    }),
  };
}

export function packGuidance(catalog = activePacks) {
  return catalog.policy + (catalog.previews.length ? '\n可选图解与追问模板：\n' + catalog.previews.join('\n') : '');
}
