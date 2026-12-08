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
      return { ok: false, message: `未找到名为 "${name}" 的技能。可用技能：${available || '无'}。` };
    }
    return { ok: true, skill };
  }

  readResource(name: string, relPath: string): { readonly ok: true; readonly content: string } | { readonly ok: false; readonly message: string } {
    const skill = this.skills.get(name.trim());
    if (!skill) return { ok: false, message: `未找到技能 "${name}"。` };
    const safePath = normalizeSkillResourcePath(relPath);
    if (!safePath) return { ok: false, message: `非法资源路径 "${relPath}"，仅允许技能目录内相对路径。` };
    const inline = skill.inlineResources?.get(safePath);
    if (inline !== undefined) return { ok: true, content: inline };
    if (!skill.dir || !skill.resources.includes(safePath)) {
      return { ok: false, message: `技能 "${name}" 不含资源 "${safePath}"。可用资源：${skill.resources.join(', ') || '无'}。` };
    }
    const full = path.resolve(skill.dir, safePath);
    if (!full.startsWith(path.resolve(skill.dir) + path.sep)) return { ok: false, message: '资源路径超出技能目录边界。' };
    if (statSync(full).size > MAX_RESOURCE_BYTES) return { ok: false, message: `资源 "${safePath}" 超出 ${MAX_RESOURCE_BYTES} 字节上限。` };
    return { ok: true, content: readFileSync(full, 'utf8') };
  }

  createTools(options?: { readonly onSkillActivated?: (name: string) => void }): ToolSpec[] {
    return [
      {
        name: 'read_skill',
        description: '按名称加载 <available_skills> 目录中匹配的 SKILL.md 完整操作细则与附带参考列表。',
        parameters: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 64 } }, required: ['name'], additionalProperties: false },
        access: 'read', journaled: false, label: '加载教学技能',
        summarizeArgs: args => (typeof args.name === 'string' ? args.name : undefined),
        execute: async args => {
          const res = this.readSkill(typeof args.name === 'string' ? args.name : '');
          if (!res.ok) return { content: JSON.stringify(createToolError('not_found', res.message, { field: 'name' })), isError: true };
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
        description: '读取已加载技能目录中 references/ 下的具体参考文档（路径取自 read_skill 返回的 resources）。',
        parameters: {
          type: 'object',
          properties: { name: { type: 'string', minLength: 1, maxLength: 64 }, path: { type: 'string', minLength: 1, maxLength: 200 } },
          required: ['name', 'path'], additionalProperties: false,
        },
        access: 'read', journaled: false, label: '读取技能参考',
        summarizeArgs: args => `${String(args.name ?? '')}/${String(args.path ?? '')}`,
        execute: async args => {
          const res = this.readResource(typeof args.name === 'string' ? args.name : '', typeof args.path === 'string' ? args.path : '');
          return res.ok ? { content: res.content } : { content: JSON.stringify(createToolError('not_found', res.message, { field: 'path' })), isError: true };
        },
      },
    ];
  }
}
