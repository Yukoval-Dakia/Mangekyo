import { fileURLToPath } from 'node:url';
import { declarationOf, type CommandDefinition, type defineDeriver, type Json } from '@mangekyo/kernel';
import {
  commandId,
  createAuthorizedFactReader,
  createCommandReadContext,
  factId,
  learnerId,
  LifecycleError,
  stableId,
  type Db,
  type FactId,
  type FactSnapshot,
  type LearnerId,
  type ReadTransaction,
  type Revision,
  type Tick,
} from '@mangekyo/kernel/host-api';
import { loadModuleDirectory, type LoadedModule } from '@mangekyo/kernel/host-api';
import { intakeRequestId } from '@mangekyo/module-capture/views/intake-operations';
import { createLearnerHost, type LearnerHost } from './learner-host.ts';

export { stableId };
export const studioLearner = learnerId(stableId('studio', 'synthetic-histories-v1'));
export const companionPersonaId = factId(stableId('companion-persona', studioLearner));
export const researchSettingsId = factId(stableId('research-settings', studioLearner));
export const claimUndoToken = (command: string, id: string) => stableId('memory-undo-token', command, id);
export const requestCommand = (request: string) => commandId(stableId('submission', request));
export const textbookUndoId = (token: string) => commandId(stableId('undo-textbook-write', token));
export const firstTurn = (request: string) => factId(stableId('session', request));
export const nextTurn = (session: string, parent: string) => factId(stableId('answer', session, parent));
export const intakeIdFor = (materialId: FactId) => factId(stableId('intake-document', materialId));
export const sourceId = (studyCase: string, id: string) => factId(stableId('learning-history-v1', studyCase, id));
export const syntheticStudyRecords = new Set<string>([
  sourceId('independent', 'work-01'),
  sourceId('independent', 'work-02'),
  sourceId('workedExample', 'work-01'),
  sourceId('workedExample', 'work-02'),
]);
export const slotType = 'activity.teachingFeedback';
export const methodName = 'activity/evidence-tutor';
export const learningToolsMethod = 'activity/evidence-tutor-learning-tools-v1';
export const confirmedTeachingMethod = 'activity/evidence-tutor-confirmed-v1';
export const purpose = 'teaching';
export const ulidPattern = '[0-9A-HJKMNP-TV-Z]{26}';
export const ulidExact = new RegExp(`^${ulidPattern}$`);

export const studioHost = (db: Db, options: { learner?: LearnerId; actor?: 'learner' | 'companion' } = {}): LearnerHost =>
  createLearnerHost(db, options.learner ?? studioLearner, { learnerModule: () => studioModule('learner'),
    ...(options.actor ? { actor: options.actor } : {}) });
export const storageRead = (tx: ReadTransaction) => createCommandReadContext(tx, 'storage');
export const teachingRead = (tx: ReadTransaction) => createCommandReadContext(tx, 'teaching');
export const purposeReader = (tx: ReadTransaction, maySend: (fact: FactSnapshot) => boolean) =>
  createAuthorizedFactReader(tx, 'teaching', maySend);

export function toWitness<M extends 'pinned' | 'following'>(
  fact: FactSnapshot,
  mode: M,
): { id: FactId; rev: Revision; epoch: Tick; type: string; mode: M };
export function toWitness(
  fact: FactSnapshot,
  mode?: 'pinned' | 'following',
): { id: FactId; rev: Revision; epoch: Tick; type: string; mode?: 'pinned' | 'following' };
export function toWitness(fact: FactSnapshot, mode?: 'pinned' | 'following') {
  return { id: fact.ref.id, rev: fact.ref.rev, epoch: fact.accessEpoch, type: fact.type, ...(mode ? { mode } : {}) };
}

export class RequestError extends Error {
  readonly status: number;
  readonly responseCode?: string;
  readonly field?: string;
  constructor(status: number, message: string, responseCode?: string, field?: string) {
    super(message);
    this.status = status;
    if (responseCode !== undefined || status === 400) this.responseCode = responseCode ?? 'invalid_request';
    if (field !== undefined) this.field = field;
  }
}

export function fieldError(field: string, message: string, value: unknown): RequestError {
  return new RequestError(400, message, value === undefined ? 'missing_field' : 'invalid_field', field);
}

export function requestText(value: unknown, field: string, message: string, maxLength = Infinity): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) throw fieldError(field, message, value);
  return value.trim();
}

export function submittedWatermark(input: unknown): string {
  const raw = input && typeof input === 'object' && 'deletionWatermark' in input ? input.deletionWatermark : undefined;
  if (raw === undefined) return '0';
  if (typeof raw !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(raw))
    throw Object.assign(new LifecycleError(400, '没能核对删除记录，请刷新后重试。', 'invalid_field'), { field: 'deletionWatermark' });
  return raw;
}

export const clientRequest = (value: unknown) => parseField(value, 'requestId', intakeRequestId);

export function parseField<T>(value: unknown, field: string, parse: (value: unknown) => T, fallback?: string): T {
  try {
    return parse(value);
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw fieldError(field, error instanceof Error ? error.message : (fallback ?? '请求格式无效。'), value);
  }
}

export function parseRequest<T>(parse: () => T, fallback = '请求格式无效。'): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof RequestError) throw error;
    if (error instanceof Error && 'field' in error && typeof error.field === 'string') {
      const code = 'missing' in error && error.missing === true ? 'missing_field' : 'invalid_field';
      throw new RequestError(400, error.message, code, error.field);
    }
    const issue = error instanceof Error && 'issues' in error && Array.isArray(error.issues) ? error.issues[0] : undefined;
    const field = Array.isArray(issue?.path) ? issue.path.join('.') || undefined : undefined;
    const message = error instanceof Error ? error.message : fallback;
    if (field) {
      const code = issue.received === 'undefined' ? 'missing_field' : 'invalid_field';
      throw new RequestError(400, typeof issue.message === 'string' ? issue.message : message, code, field);
    }
    throw new RequestError(400, message, 'invalid_body');
  }
}

export const modelRecipientKey = (id: string, endpoint: string, protocol: string, model: string, revision: string) =>
  'studio:model:' + stableId(id, endpoint, protocol, model, revision);
export const modelRecipientId = (
  route: {
    providerId?: string | undefined;
    activeProviderId?: string | undefined;
    baseUrl: string;
    protocol?: string | undefined;
    model: string;
  },
  revision: string,
) => modelRecipientKey(route.providerId ?? route.activeProviderId ?? 'default', route.baseUrl, route.protocol ?? '', route.model, revision);

const loadedModules = new Map<string, Promise<LoadedModule>>();
export function studioModule(name: string): Promise<LoadedModule> {
  let loaded = loadedModules.get(name);
  if (!loaded) loadedModules.set(name, (loaded = loadModuleDirectory(fileURLToPath(new URL(`../../../modules/${name}`, import.meta.url)))));
  return loaded;
}

// The loader erases the domain-specific generics. Bind only the requested declaration and revision.
export function loadedDeriver<Key, Input extends Json, Value>(module: LoadedModule, versioned: string, slot: string) {
  const name = versioned.split('@')[0]!;
  const entry = module.derivers.get(name);
  const target = module.slots.get(slot);
  if (!name.startsWith(module.definition.name + '/') || !entry || entry.name !== name || versioned !== name + '@' + entry.version ||
      entry.slot !== slot || target?.type !== slot || typeof entry.gather !== 'function' || typeof entry.derive !== 'function') {
    throw new Error(`Missing or incompatible deriver ${versioned} for ${slot}`);
  }
  declarationOf(target, 'slot');
  return declarationOf(entry, 'deriver') as ReturnType<typeof defineDeriver<Key, Input, Value>>;
}

export function loadedCommandSchema(module: LoadedModule, type: string): Pick<CommandDefinition, 'type' | 'schema'> {
  const entry = module.commands.get(type);
  // The plan module owns these historical activity command IDs. Receipts and replay depend on their spelling.
  const owner = module.definition.name;
  const legacyPlan = type === 'activity.setStudyGoal'
    || type === 'activity.organizerCreateTask' || type === 'activity.organizerSetTaskDone';
  const matchesOwner = legacyPlan ? owner === 'plan' : type.startsWith(owner + '.');
  if (!matchesOwner || !entry || entry.type !== type || typeof entry.write !== 'function') {
    throw new Error(`Missing or incompatible command ${type}`);
  }
  const command = declarationOf(entry, 'command') as CommandDefinition;
  if (typeof command.schema?.parse !== 'function') throw new Error(`Missing schema for ${type}`);
  return { type, schema: command.schema };
}
