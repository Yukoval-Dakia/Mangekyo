import type {
  CommandContext, CommandInput, DerivationSnapshot, FactWrite, GatherContext, GatherInput, Json, JsonObject, Outcome, ValueSchema, Waiting,
} from './types.ts';

export type DeclarationKind = 'fact' | 'slot' | 'command' | 'deriver';
export type Trigger =
  | Readonly<{ kind: 'fact'; factType: string }> | Readonly<{ kind: 'slot'; slotType: string }> | Readonly<{ kind: 'always' }>;
const declarationKind = Symbol.for('@mangekyo/kernel.declaration.v1');
const typeName = /^[a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9]*)+$/;
export const slotTypePattern = /^[a-z][a-zA-Z0-9]*(?:_[a-z0-9]+)*(?:\.[a-z][a-zA-Z0-9]*(?:_[a-z0-9]+)*)+$/;
const moduleName = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const deriverName = /^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/;
const assertName = (value: string, pattern: RegExp, label: string) => {
  if (!pattern.test(value)) throw new Error(`Invalid ${label}: ${value}`);
};
const assertSchema = (schema: ValueSchema<unknown>) => {
  if (typeof schema.parse !== 'function') throw new Error('A declaration schema must provide parse');
};
export function defineFact<Value>(definition: Readonly<{
  type: string; schema: ValueSchema<Value>; correctableFields?: (fact: Value) => readonly string[];
}>) {
  assertName(definition.type, typeName, 'fact type');
  assertSchema(definition.schema);
  return { ...definition, [declarationKind]: 'fact' } as const;
}
export type FactDefinition<Value = unknown> = ReturnType<typeof defineFact<Value>>;
export function defineSlot<Key extends JsonObject, Candidate, Presented = Candidate>(definition: Readonly<{
  type: string; key: (input: Key) => string; triggers: readonly Trigger[]; policy: 'eager' | 'lazy';
  accept?: (ctx: Pick<CommandContext, 'learner'>, candidate: Outcome<Candidate>, current: DerivationSnapshot<Candidate> | null) =>
    Readonly<{ ok: true }> | Readonly<{ ok: false; reason: string }>;
  adopt?: (value: Candidate) => readonly CommandInput[];
  present?: (value: Candidate, at: string) => Presented;
}>) {
  assertName(definition.type, slotTypePattern, 'slot type');
  if (typeof definition.key !== 'function' || !['eager', 'lazy'].includes(definition.policy)) {
    throw new Error('A slot requires a key function and a valid policy');
  }
  if (!Array.isArray(definition.triggers)) throw new Error('Slot triggers must be an array');
  for (const cb of [definition.accept, definition.adopt, definition.present]) {
    if (cb !== undefined && typeof cb !== 'function') throw new Error('Slot callbacks must be functions');
  }
  for (const trigger of definition.triggers) {
    if (!trigger || !['fact', 'slot', 'always'].includes(trigger.kind)) throw new Error('Invalid slot trigger');
    if (trigger.kind === 'fact') assertName(trigger.factType, typeName, 'trigger fact type');
    if (trigger.kind === 'slot') assertName(trigger.slotType, slotTypePattern, 'trigger slot type');
  }
  return { ...definition, [declarationKind]: 'slot' } as const;
}
export type SlotDefinition = ReturnType<typeof defineSlot>;
export function defineCommand<Input, Read = undefined, Writes extends readonly FactWrite[] = readonly FactWrite[]>(definition: Readonly<{
  type: string; schema: ValueSchema<Input>; destructive: boolean; requiredPurpose?: string;
  read?: (ctx: CommandContext) => Promise<Read> | Read;
  write: (ctx: CommandContext, input: Input, read: Read) => Writes | Promise<Writes>;
}>) {
  assertName(definition.type, typeName, 'command type');
  assertSchema(definition.schema);
  if (typeof definition.destructive !== 'boolean' || typeof definition.write !== 'function') {
    throw new Error('A command requires destructive and write declarations');
  }
  return { ...definition, [declarationKind]: 'command' } as const;
}
export type CommandDefinition = ReturnType<typeof defineCommand>;
export function defineDeriver<Key, Input extends Json, Value>(definition: Readonly<{
  name: string; version: string; slot: string;
  gather: (ctx: GatherContext, slotKey: Key) => Promise<GatherInput<Input> | Waiting> | GatherInput<Input> | Waiting;
  derive: (input: Input) => Promise<Outcome<Value>> | Outcome<Value>;
}>) {
  assertName(definition.name, deriverName, 'deriver name');
  assertName(definition.slot, slotTypePattern, 'deriver slot type');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(definition.version)) throw new Error('A deriver requires a safe version');
  if (typeof definition.gather !== 'function' || typeof definition.derive !== 'function') {
    throw new Error('A deriver requires gather and derive functions');
  }
  return { ...definition, [declarationKind]: 'deriver' } as const;
}
export type DeriverDefinition = ReturnType<typeof defineDeriver>;
export function defineModule(definition: Readonly<{ name: string }>) {
  assertName(definition.name, moduleName, 'module name');
  return { ...definition, [declarationKind]: 'module' } as const;
}
export type ModuleDefinition = ReturnType<typeof defineModule>;
export function declarationOf(value: unknown, kind: DeclarationKind | 'module'): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || (value as Record<PropertyKey, unknown>)[declarationKind] !== kind) {
    throw new Error(`Expected a ${kind} declaration`);
  }
  return value as Record<string, unknown>;
}
export function isJson(value: unknown): value is Json {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  return Array.isArray(value) ? value.every(isJson) : typeof value === 'object' && Object.values(value).every(isJson);
}
