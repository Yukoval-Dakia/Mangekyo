import type { JsonObject } from './types.ts';
import type { LoadedModule } from '../loader.ts';

export type DeclaredFactDescriptor = {
  readonly module: string;
  readonly type: string;
};

export type DeclaredSlotDescriptor = {
  readonly module: string;
  readonly type: string;
};

export type DeclaredCommandDescriptor = {
  readonly module: string;
  readonly type: string;
};

export type DeclaredDeriverDescriptor = {
  readonly module: string;
  readonly name: string;
  readonly version: string;
  readonly slot: string;
};

export type DeclarationSurfaceCatalog = {
  readonly modules: readonly string[];
  readonly facts: readonly DeclaredFactDescriptor[];
  readonly slots: readonly (DeclaredSlotDescriptor & { readonly methodAvailability: 'available' | 'unavailable' })[];
  readonly commands: readonly { readonly module: string; readonly type: string }[];
  readonly derivers: readonly DeclaredDeriverDescriptor[];
};

export type DeclarationToolEntry = {
  readonly name: string;
  readonly commandType: string;
  readonly module: string;
  readonly description: string;
  readonly parameters: JsonObject;
};

export function deriveDeclarationSurface(modules: readonly LoadedModule[]) {
  const facts = new Map<string, DeclaredFactDescriptor>();
  const slots = new Map<string, DeclaredSlotDescriptor>();
  const commands = new Map<string, DeclaredCommandDescriptor>();
  const derivers = new Map<string, DeclaredDeriverDescriptor>();
  const moduleNames: string[] = [];

  for (const loaded of modules) {
    const moduleName = loaded.definition.name;
    moduleNames.push(moduleName);
    for (const [type] of loaded.facts) {
      facts.set(type, { module: moduleName, type });
    }
    for (const [type] of loaded.slots) {
      slots.set(type, { module: moduleName, type });
    }
    for (const [type] of loaded.commands) {
      commands.set(type, { module: moduleName, type });
    }
    for (const [name, decl] of loaded.derivers) {
      const version = typeof decl.version === 'string' && decl.version.length > 0
        ? decl.version
        : typeof decl.version === 'number'
          ? String(decl.version)
          : '1';
      const slot = typeof decl.slot === 'string' ? decl.slot : '';
      derivers.set(`${name}@${version}`, { module: moduleName, name, version, slot });
    }
  }

  const availableSlots = new Set([...derivers.values()].map(method => method.slot));

  function catalog(): DeclarationSurfaceCatalog {
    return {
      modules: [...moduleNames].sort(),
      facts: [...facts.values()].sort((a, b) => a.type.localeCompare(b.type)),
      slots: [...slots.values()]
        .sort((a, b) => a.type.localeCompare(b.type))
        .map(slot => ({ ...slot, methodAvailability: availableSlots.has(slot.type) ? 'available' : 'unavailable' })),
      commands: [...commands.values()]
        .map(({ module, type }) => ({ module, type }))
        .sort((a, b) => a.type.localeCompare(b.type)),
      derivers: [...derivers.values()].sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`)),
    };
  }

  function toToolCatalog(): readonly DeclarationToolEntry[] {
    return [...commands.values()]
      .sort((a, b) => a.type.localeCompare(b.type))
      .map(cmd => ({
        name: `cmd_${cmd.type.replaceAll('.', '_')}`,
        commandType: cmd.type,
        module: cmd.module,
        description: `执行模块 ${cmd.module} 声明的命令 ${cmd.type}。`,
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['input'],
          properties: {
            requestId: { type: 'string' },
            input: { type: 'object' },
          },
        },
      }));
  }

  return {
    facts,
    slots,
    commands,
    derivers,
    catalog,
    toToolCatalog,
  };
}

export type DeclarationSurface = ReturnType<typeof deriveDeclarationSurface>;
