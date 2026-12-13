import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSkillMarkdown, type SkillDocument } from '@mangekyo/contracts/skill-spec';
import { estimateTokens } from '@mangekyo/executor-agent-platform';
import { expect, it } from 'vitest';
import { createStudyTools } from './agent-tools.ts';
import {
  hostedReads,
  hostedWrites,
  learningHostDefinitions,
  onDemandTools,
  saveBeliefDefinition,
  workspaceToolAliases,
} from './learning-tools.ts';
import { teachingSkillBody } from './skill-content.ts';
import { createTeachingSkillRegistry, DEFAULT_TEACHING_SKILL_REGISTRY, selectTeachingSkills, TEACHING_SKILLS } from './teaching-skills.ts';
import { presentationTool, workspaceDefinitions } from './workspace-tools.ts';

const SKILLS_MD_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'skills-md');
const SKILL_BUDGET_TOKENS = 450;
const SKILL_BODY_TOKEN_CAP = 300;
const DESCRIPTION_CHAR_CAP = 200;
const SKILL_ROLES: ReadonlySet<string> = new Set(['primary', 'secondary', 'background']);
const SKILL_CATEGORIES: ReadonlySet<string> = new Set(['bridge_extend', 'proactive_intro']);

type SkillFile = Readonly<{ dir: string; document: SkillDocument }>;

function readSkillFiles(): readonly SkillFile[] {
  return readdirSync(SKILLS_MD_DIR, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort()
    .map(dir => ({
      dir,
      document: parseSkillMarkdown(readFileSync(path.join(SKILLS_MD_DIR, dir, 'SKILL.md'), 'utf8'), dir),
    }));
}

it('loads every bundled SKILL.md by its directory name and keeps the companion catalog stable', () => {
  const files = readSkillFiles();
  for (const { dir, document } of files) {
    expect(document.frontmatter.name, dir).toBe(dir);
    expect(document.body.length, dir).toBeGreaterThan(0);
    expect(teachingSkillBody(dir), dir).toBe(document.body);
  }

  const dirs = files.filter(({ document }) => document.frontmatter.metadata?.runtime !== 'structured' &&
    document.frontmatter.metadata?.scope !== 'intro').map(({ dir }) => dir);

  const ordered = TEACHING_SKILLS.map(skill => skill.id);
  expect(ordered).toHaveLength(dirs.length);
  expect(new Set(ordered)).toEqual(new Set(dirs));
  for (const dir of dirs) expect(DEFAULT_TEACHING_SKILL_REGISTRY.get(dir)?.document.frontmatter.name).toBe(dir);

  const catalog = DEFAULT_TEACHING_SKILL_REGISTRY.list({ includeBackground: true }).map(entry => entry.name);
  expect(catalog).toHaveLength(dirs.length);
  expect(new Set(catalog)).toEqual(new Set(dirs));
});

it.each([
  ['boundary-probe', 'probe'], ['studio-critique-skill', 'probe'], ['conceptual-surgery', 'probe'], ['companion', 'micro_check'],
  ['discrimination', 'discriminate'], ['adversarial', 'probe'],
])('MAN-301 %s is discoverable and asks a skippable question with assisted evidence', (id, intent) => {
  const skill = DEFAULT_TEACHING_SKILL_REGISTRY.get(id)!.document;
  expect(skill.frontmatter.metadata?.runtime).toBe('agent');
  expect(skill.body).toContain('ask_learner');
  expect(skill.body).toContain('skippable 为 true');
  expect(skill.body).toContain('intent 为 ' + intent);
  expect(skill.body).toContain('跳过即停');
});

it('bounds skill role, category, body size, and description to the declared teaching contract', () => {
  const files = readSkillFiles();
  expect(new Set(TEACHING_SKILLS.map(skill => skill.category))).toEqual(SKILL_CATEGORIES);
  for (const { dir, document } of files) {
    expect(document.frontmatter.description.length, dir).toBeLessThanOrEqual(DESCRIPTION_CHAR_CAP);
    if (document.frontmatter.metadata?.runtime === 'structured' || document.frontmatter.metadata?.scope === 'intro') continue;
    const { role, category, description } = document.frontmatter;
    expect(SKILL_ROLES.has(role ?? ''), dir).toBe(true);
    expect(SKILL_CATEGORIES.has(category ?? ''), dir).toBe(true);
    expect(document.body.trim().length, dir).toBeGreaterThan(0);
    expect(estimateTokens(document.body), dir).toBeLessThanOrEqual(SKILL_BODY_TOKEN_CAP);
    expect(description.length, dir).toBeGreaterThan(0);
    expect(description.length, dir).toBeLessThanOrEqual(DESCRIPTION_CHAR_CAP);
  }
});

it('declares allowed-tools only from the real normalized tool set and treats exa_search as conditional', () => {
  const searchableStudyNames = createStudyTools({ allowSearch: true }).names;
  const searchlessStudyNames = createStudyTools({ allowSearch: false }).names;
  expect(searchableStudyNames).toContain('exa_search');
  expect(searchlessStudyNames).not.toContain('exa_search');

  const hostDefinitions = learningHostDefinitions(true, ['tutoring'], presentationTool({}, ''));
  const realToolNames = new Set<string>([
    ...hostedReads,
    ...hostedWrites,
    ...onDemandTools,
    ...Object.keys(hostDefinitions),
    saveBeliefDefinition.function.name,
    ...workspaceDefinitions.map(definition => definition.function.name),
    ...searchableStudyNames,
    ...createTeachingSkillRegistry()
      .createTools()
      .map(tool => tool.name),
  ]);
  const normalizeTool = (name: string): string => (workspaceToolAliases as Readonly<Record<string, string>>)[name] ?? name;
  const canonicalTools = new Set([...realToolNames].map(normalizeTool));

  const declaredBy = new Map<string, string[]>();
  for (const { dir, document } of readSkillFiles()) {
    for (const tool of document.frontmatter.allowedTools ?? []) {
      expect(canonicalTools.has(normalizeTool(tool)), `${dir}:${tool}`).toBe(true);
      declaredBy.set(tool, [...(declaredBy.get(tool) ?? []), dir]);
    }
  }

  expect(Object.keys(hostDefinitions)).not.toContain('exa_search');
  expect(declaredBy.has('exa_search')).toBe(false);

  // allowed-tools stays advisory: skill selection never consults it, so quiet/no-search turns keep working.
  expect(selectTeachingSkills({ prefersBrief: true })).toMatchObject({ mode: 'quiet', skills: [], estimatedTokens: 0 });
});

it('keeps the fixed 450-token slot budget degrading conceptual-surgery plus master-teacher-craft predictably', () => {
  const tokens = new Map(TEACHING_SKILLS.map(skill => [skill.id, skill.estimatedTokens]));
  for (const skill of TEACHING_SKILLS) {
    expect(skill.estimatedTokens, skill.id).toBe(estimateTokens(DEFAULT_TEACHING_SKILL_REGISTRY.get(skill.id)!.document.body));
    expect(skill.estimatedTokens, skill.id).toBeLessThanOrEqual(SKILL_BUDGET_TOKENS);
  }
  const surgery = tokens.get('conceptual-surgery')!;
  const master = tokens.get('master-teacher-craft')!;
  expect(surgery + master).toBeGreaterThan(SKILL_BUDGET_TOKENS);

  const degraded = selectTeachingSkills({ hasCompetingModel: true, wantsLateralIntuition: true });
  expect(degraded.mode).toBe('balanced');
  expect(degraded.primary?.id).toBe('conceptual-surgery');
  expect(degraded.secondary).toBeUndefined();
  expect(degraded.skills.map(skill => skill.id)).toEqual(['conceptual-surgery']);
  expect(degraded.estimatedTokens).toBe(surgery);

  const intact = selectTeachingSkills({ wantsMasterFirst30s: true });
  expect(intact.skills.map(skill => skill.id)).toEqual(['master-teacher-craft', 'boundary-probe']);
  expect(intact.estimatedTokens).toBe(master + tokens.get('boundary-probe')!);
  expect(intact.estimatedTokens).toBeLessThanOrEqual(SKILL_BUDGET_TOKENS);
});
