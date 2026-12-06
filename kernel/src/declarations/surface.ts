import type { LoadedModule } from '../loader.ts';
import type { JsonObject } from './types.ts';

type ModuleTypeDescriptor = { readonly module: string; readonly type: string };
export type DeclaredFactDescriptor = ModuleTypeDescriptor;
export type DeclaredSlotDescriptor = ModuleTypeDescriptor;
export type DeclaredCommandDescriptor = ModuleTypeDescriptor;
export type DeclaredDeriverDescriptor = { readonly module: string; readonly name: string; readonly version: string; readonly slot: string };
export type DeclarationSurfaceCatalog = {
  readonly modules: readonly string[];
  readonly facts: readonly DeclaredFactDescriptor[];
  readonly slots: readonly (DeclaredSlotDescriptor & { readonly methodAvailability: 'available' | 'unavailable' })[];
  readonly commands: readonly DeclaredCommandDescriptor[];
  readonly derivers: readonly DeclaredDeriverDescriptor[];
};
export type DeclarationToolEntry = {
  readonly name: string; readonly commandType: string; readonly module: string;
  readonly description: string; readonly parameters: JsonObject;
};

const byType = <T extends { readonly type: string }>(values: Iterable<T>) => [...values].sort((a, b) => a.type.localeCompare(b.type));

export function deriveDeclarationSurface(modules: readonly LoadedModule[]) {
  const facts = new Map<string, DeclaredFactDescriptor>();
  const slots = new Map<string, DeclaredSlotDescriptor>();
  const commands = new Map<string, DeclaredCommandDescriptor>();
  const derivers = new Map<string, DeclaredDeriverDescriptor>();
  const moduleNames: string[] = [];

  for (const loaded of modules) {
    const moduleName = loaded.definition.name;
    moduleNames.push(moduleName);
    for (const [type] of loaded.facts) facts.set(type, { module: moduleName, type });
    for (const [type] of loaded.slots) slots.set(type, { module: moduleName, type });
    for (const [type] of loaded.commands) commands.set(type, { module: moduleName, type });
    for (const [name, decl] of loaded.derivers) {
      const version = typeof decl.version === 'string' && decl.version.length > 0
        ? decl.version : typeof decl.version === 'number' ? String(decl.version) : '1';
      derivers.set(`${name}@${version}`, { module: moduleName, name, version, slot: typeof decl.slot === 'string' ? decl.slot : '' });
    }
  }
  const availableSlots = new Set([...derivers.values()].map(m => m.slot));

  const catalog = (): DeclarationSurfaceCatalog => ({
    modules: [...moduleNames].sort(),
    facts: byType(facts.values()),
    slots: byType(slots.values()).map(slot => ({ ...slot, methodAvailability: availableSlots.has(slot.type) ? 'available' : 'unavailable' })),
    commands: byType(commands.values()).map(({ module, type }) => ({ module, type })),
    derivers: [...derivers.values()].sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`)),
  });

  const toToolCatalog = (): readonly DeclarationToolEntry[] => byType(commands.values()).map(cmd => ({
    name: `cmd_${cmd.type.replaceAll('.', '_')}`,
    commandType: cmd.type,
    module: cmd.module,
    description: `执行模块 ${cmd.module} 声明的命令 ${cmd.type}。`,
    parameters: {
      type: 'object', additionalProperties: false, required: ['input'],
      properties: { requestId: { type: 'string' }, input: { type: 'object' } },
    },
  }));

  return { facts, slots, commands, derivers, catalog, toToolCatalog };
}

export type DeclarationSurface = ReturnType<typeof deriveDeclarationSurface>;
