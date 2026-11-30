import type { CommandHandler } from '../commands/contracts.ts';
import { commandId, type LearnerId } from './ids.ts';
import { stableId } from './random.ts';
import type { CommandReceipt, Json, JsonObject, ValueSchema } from './types.ts';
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
  readonly schema?: ValueSchema<unknown>;
};

export type DeclaredDeriverDescriptor = {
  readonly module: string;
  readonly name: string;
  readonly version: number;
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
    for (const [type, decl] of loaded.commands) {
      const schema = decl.schema && typeof (decl.schema as ValueSchema<unknown>).parse === 'function'
        ? (decl.schema as ValueSchema<unknown>)
        : undefined;
      commands.set(type, { module: moduleName, type, ...(schema ? { schema } : {}) });
    }
    for (const [name, decl] of loaded.derivers) {
      const version = typeof decl.version === 'number' ? decl.version : 1;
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

  function validateCommandInput(type: string, input: unknown): Json {
    const command = commands.get(type);
    if (!command) throw new Error(`Unknown declared command: ${type}`);
    if (!command.schema) return input as Json;
    return command.schema.parse(input) as Json;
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

  async function dispatchDeclaredCommand(
    handle: CommandHandler,
    request: {
      readonly learner: LearnerId;
      readonly actor: 'learner' | 'companion';
      readonly purpose: string;
      readonly type: string;
      readonly requestId: string;
      readonly input: unknown;
      readonly deletionWatermark?: string;
    },
  ): Promise<CommandReceipt> {
    const parsedInput = validateCommandInput(request.type, request.input);
    return handle({
      learner: request.learner,
      actor: request.actor,
      purpose: request.purpose,
      type: request.type,
      id: commandId(stableId('declared-surface', request.type, request.requestId)),
      input: parsedInput,
      ...(request.deletionWatermark === undefined ? {} : { deletionWatermark: request.deletionWatermark }),
    });
  }

  return {
    facts,
    slots,
    commands,
    derivers,
    catalog,
    validateCommandInput,
    toToolCatalog,
    dispatchDeclaredCommand,
  };
}

export type DeclarationSurface = ReturnType<typeof deriveDeclarationSurface>;
