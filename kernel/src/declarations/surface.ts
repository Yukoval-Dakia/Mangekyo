import type { LoadedModule } from '../loader.ts';
import type { JsonObject } from './types.ts';

type ModuleTypeDescriptor = Readonly<{ module: string; type: string }>;
export type DeclaredFactDescriptor = ModuleTypeDescriptor;
export type DeclaredSlotDescriptor = ModuleTypeDescriptor;
export type DeclaredCommandDescriptor = ModuleTypeDescriptor;
export type DeclaredDeriverDescriptor = Readonly<{ module: string; name: string; version: string; slot: string }>;
export type DeclarationSurfaceCatalog = Readonly<{
  modules: readonly string[]; facts: readonly DeclaredFactDescriptor[];
  slots: readonly (DeclaredSlotDescriptor & Readonly<{ methodAvailability: 'available' | 'unavailable' }>)[];
  commands: readonly DeclaredCommandDescriptor[]; derivers: readonly DeclaredDeriverDescriptor[];
}>;
export type DeclarationToolEntry = Readonly<{
  name: string; commandType: string; module: string; description: string; parameters: JsonObject;
}>;
const byType = <T extends Readonly<{ type: string }>>(values: Iterable<T>) =>
  [...values].sort((a, b) => a.type.localeCompare(b.type));

export function deriveDeclarationSurface(modules: readonly LoadedModule[]) {
  const facts = new Map<string, DeclaredFactDescriptor>(), slots = new Map<string, DeclaredSlotDescriptor>();
  const commands = new Map<string, DeclaredCommandDescriptor>(), derivers = new Map<string, DeclaredDeriverDescriptor>();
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
    modules: [...moduleNames].sort(), facts: byType(facts.values()),
    slots: byType(slots.values()).map(s => ({ ...s, methodAvailability: availableSlots.has(s.type) ? 'available' : 'unavailable' })),
    commands: byType(commands.values()).map(({ module, type }) => ({ module, type })),
    derivers: [...derivers.values()].sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`)),
  });
  const toToolCatalog = (): readonly DeclarationToolEntry[] => byType(commands.values()).map(cmd => ({
    name: `cmd_${cmd.type.replaceAll('.', '_')}`, commandType: cmd.type, module: cmd.module,
    description: `执行模块 ${cmd.module} 声明的命令 ${cmd.type}。`,
    parameters: {
      type: 'object', additionalProperties: false, required: ['input'],
      properties: { requestId: { type: 'string' }, input: { type: 'object' } },
    },
  }));
  return { facts, slots, commands, derivers, catalog, toToolCatalog };
}
export type DeclarationSurface = ReturnType<typeof deriveDeclarationSurface>;
