import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  normalizeSkillResourcePath, parseSkillMarkdown, projectPlaybookToSkill, renderAvailableSkillsCatalog,
  type PlaybookSkillInput, type SkillCatalogEntry, type SkillDocument, type SkillRole, type SkillSource,
} from '@mangekyo/contracts/skill-spec';
import { createToolError } from '@mangekyo/contracts/tool-error';
import type { ToolSpec } from './tool-registry.ts';

export type LoadedSkill = Readonly<{
  document: SkillDocument; source: SkillSource; dir?: string;
  resources: readonly string[]; inlineResources?: ReadonlyMap<string, string>;
}>;

const MAX_RESOURCE_BYTES = 32_768;

function scanResourceFilesSync(skillDir: string, prefix = '', depth = 0): string[] {
  if (depth > 3) return [];
  const dir = prefix ? path.join(skillDir, prefix) : skillDir;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'SKILL.md') continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (depth > 0 || ['references', 'assets', 'scripts'].includes(entry.name)) out.push(...scanResourceFilesSync(skillDir, rel, depth + 1));
    } else if (entry.isFile() && normalizeSkillResourcePath(rel)) out.push(rel);
  }
  return out.sort();
}

export class SkillRegistry {
  private readonly skills = new Map<string, LoadedSkill>();

  registerDocument(
    doc: SkillDocument,
    options?: { readonly source?: SkillSource; readonly dir?: string; readonly resources?: ReadonlyMap<string, string> },
  ): this {
    const resources = options?.resources
      ? [...options.resources.keys()].filter(k => normalizeSkillResourcePath(k) !== null).sort()
      : options?.dir ? scanResourceFilesSync(options.dir) : [];
    this.skills.set(doc.frontmatter.name, {
      document: doc, source: options?.source ?? 'builtin', resources,
      ...(options?.dir ? { dir: options.dir } : {}),
      ...(options?.resources ? { inlineResources: options.resources } : {}),
    });
    return this;
  }

  registerPlaybook(playbook: PlaybookSkillInput): LoadedSkill {
    const doc = projectPlaybookToSkill(playbook);
    this.registerDocument(doc, { source: 'playbook' });
    return this.skills.get(doc.frontmatter.name)!;
  }

  loadDirectorySync(rootDir: string, source: SkillSource = 'builtin'): number {
    if (!existsSync(rootDir)) return 0;
    let loaded = 0;
    for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const skillDir = path.join(rootDir, entry.name), skillFile = path.join(skillDir, 'SKILL.md');
      if (!existsSync(skillFile)) continue;
      this.registerDocument(parseSkillMarkdown(readFileSync(skillFile, 'utf8'), entry.name), { source, dir: skillDir });
      loaded += 1;
    }
    return loaded;
  }

  get(name: string): LoadedSkill | undefined { return this.skills.get(name); }
  has(name: string): boolean { return this.skills.has(name); }

  list(filter?: { readonly roles?: readonly SkillRole[]; readonly includeBackground?: boolean }): SkillCatalogEntry[] {
    const out: SkillCatalogEntry[] = [];
    for (const loaded of this.skills.values()) {
      const fm = loaded.document.frontmatter;
      if (filter?.includeBackground === false && fm.role === 'background') continue;
      if (filter?.roles && fm.role && !filter.roles.includes(fm.role)) continue;
      out.push({
        name: fm.name, description: fm.description, source: loaded.source,
        ...(fm.title ? { title: fm.title } : {}), ...(fm.category ? { category: fm.category } : {}),
        ...(fm.role ? { role: fm.role } : {}), ...(fm.allowedTools ? { allowedTools: fm.allowedTools } : {}),
        ...(loaded.resources.length > 0 ? { resources: loaded.resources } : {}),
      });
    }
    return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  renderCatalog(options?: { readonly includeBackground?: boolean; readonly includeProtocolHint?: boolean }): string {
    return renderAvailableSkillsCatalog(
      this.list({ includeBackground: options?.includeBackground ?? false }),
      options?.includeProtocolHint !== undefined ? { includeProtocolHint: options.includeProtocolHint } : undefined,
    );
  }

  readSkill(name: string): { readonly ok: true; readonly skill: LoadedSkill } | { readonly ok: false; readonly message: string } {
    const skill = this.skills.get(name.trim());
    if (!skill) {
      const available = [...this.skills.keys()].sort().slice(0, 12).join(', ');
      return { ok: false, message: `Unknown skill "${name}". Available: ${available || 'none'}.` };
    }
    return { ok: true, skill };
  }

  readResource(name: string, relPath: string): { readonly ok: true; readonly content: string } | { readonly ok: false; readonly message: string } {
    const skill = this.skills.get(name.trim());
    if (!skill) return { ok: false, message: `Unknown skill "${name}".` };
    const safePath = normalizeSkillResourcePath(relPath);
    if (!safePath) return { ok: false, message: `Invalid relative resource path "${relPath}".` };
    const inline = skill.inlineResources?.get(safePath);
    if (inline !== undefined) return { ok: true, content: inline };
    if (!skill.dir || !skill.resources.includes(safePath)) {
      return { ok: false, message: `Missing "${safePath}" in "${name}". Available: ${skill.resources.join(', ') || 'none'}.` };
    }
    const full = path.resolve(skill.dir, safePath);
    if (!full.startsWith(path.resolve(skill.dir) + path.sep)) return { ok: false, message: 'Resource outside skill directory.' };
    if (statSync(full).size > MAX_RESOURCE_BYTES) return { ok: false, message: `"${safePath}" exceeds ${MAX_RESOURCE_BYTES} bytes.` };
    return { ok: true, content: readFileSync(full, 'utf8') };
  }

  createTools(options?: { readonly onSkillActivated?: (name: string) => void }): ToolSpec[] {
    const miss = (message: string, field: string) => ({ content: JSON.stringify(createToolError('not_found', message, { field })), isError: true });
    const tools: ToolSpec[] = [
      {
        name: 'read_skill',
        description: 'Load the SKILL.md instructions and resource list by name from <available_skills>.',
        parameters: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 64 } }, required: ['name'], additionalProperties: false },
        access: 'read', journaled: false, label: 'Load skill',
        summarizeArgs: args => (typeof args.name === 'string' ? args.name : undefined),
        execute: async args => {
          const res = this.readSkill(typeof args.name === 'string' ? args.name : '');
          if (!res.ok) return miss(res.message, 'name');
          const fm = res.skill.document.frontmatter;
          options?.onSkillActivated?.(fm.name);
          return {
            content: JSON.stringify({
              ok: true, name: fm.name, title: fm.title, source: res.skill.source,
              allowedTools: fm.allowedTools ?? [], resources: res.skill.resources, instructions: res.skill.document.body,
            }),
          };
        },
      },
      {
        name: 'read_skill_resource',
        description: 'Read a reference using a resource path returned by read_skill.',
        parameters: {
          type: 'object', required: ['name', 'path'], additionalProperties: false,
          properties: { name: { type: 'string', minLength: 1, maxLength: 64 }, path: { type: 'string', minLength: 1, maxLength: 200 } },
        },
        access: 'read', journaled: false, label: 'Read skill reference',
        summarizeArgs: args => `${String(args.name ?? '')}/${String(args.path ?? '')}`,
        execute: async args => {
          const res = this.readResource(typeof args.name === 'string' ? args.name : '', typeof args.path === 'string' ? args.path : '');
          return res.ok ? { content: res.content } : miss(res.message, 'path');
        },
      },
    ];
    return [...this.skills.values()].some(skill => skill.resources.length) ? tools : tools.slice(0, 1);
  }
}
