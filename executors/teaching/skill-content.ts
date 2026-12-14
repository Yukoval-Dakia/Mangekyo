import { fileURLToPath } from 'node:url';
import { SkillRegistry } from '@mangekyo/executor-agent-platform';

import { activePacks } from './packs.ts';

const builtins = new SkillRegistry();
builtins.loadDirectorySync(fileURLToPath(new URL('./skills-md/', import.meta.url)), 'builtin');

export function registerCompanionSkills(registry: SkillRegistry): void {
  for (const { name } of builtins.list()) {
    const { document, dir } = builtins.get(name)!;
    if (document.frontmatter.metadata?.runtime === 'structured' || document.frontmatter.metadata?.scope) continue;
    registry.registerDocument(document, dir ? { dir } : undefined);
  }
  activePacks.register(registry, 'companion');
}

export function createBackgroundSkillRegistry(): SkillRegistry {
  const registry = new SkillRegistry();
  for (const { name } of builtins.list()) {
    const { document, dir } = builtins.get(name)!;
    const metadata = document.frontmatter.metadata;
    if (metadata?.runtime === 'agent' && metadata.scope === 'background') {
      registry.registerDocument(document, dir ? { dir } : undefined);
    }
  }
  activePacks.register(registry, 'background');
  return registry;
}

export const DEFAULT_BACKGROUND_SKILL_REGISTRY = createBackgroundSkillRegistry();

export function teachingSkillBody(name: string): string {
  const body = builtins.get(name)?.document.body;
  if (!body) throw new Error(`Missing teaching skill body: ${name}`);
  return body;
}

export function teachingSkillSections(name: string, resource?: string): (key: string) => string {
  const result = resource ? builtins.readResource(name, `references/${resource}.md`) : undefined;
  if (result && !result.ok) throw new Error(result.message);
  const markdown = result?.content ?? teachingSkillBody(name);
  const sections = new Map<string, string>();
  const entries = markdown.trim().split(/^## ([a-z0-9_-]+)[ \t]*$/m);
  for (let i = 1; i < entries.length; i += 2) {
    const key = entries[i]!;
    const content = entries[i + 1]!.trim();
    if (!content || sections.has(key)) throw new Error(`Invalid teaching skill section: ${name}/${key}`);
    sections.set(key, content);
  }
  return key => {
    const content = sections.get(key);
    if (!content) throw new Error(`Missing teaching skill section: ${name}/${key}`);
    return content;
  };
}
