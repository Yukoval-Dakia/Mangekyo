import type { ConnectorRegistry } from '@mangekyo/executor-connectors';
import type { PythonDeriverHost } from '../../executors/python-deriver/host.ts';
import type {
  CommandHooks,
  CommandId,
  Db,
  DeclarationSurface,
  DurableJobManager,
  ExternalSourceBasis,
  ExternalSourceCheck,
  ExternalSourceGuard,
  ExternalSourceReadScope,
  ExternalSourceRecipient,
  ExternalSourceResourceAuthority,
  FactId,
  FactSnapshot,
  LearnerId,
  Manifest,
  ReadTransaction,
} from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import type { WorkspaceWitness } from '../../modules/activity/workspace-values.ts';
import type * as intakeOps from '../../modules/capture/intake-operations.ts';
import type { IntakeOriginal } from '../../modules/capture/intake-values.ts';
import type { CarePauseStatus } from '../../modules/companion/care-pause.ts';
import type { createHttpRouteKit } from './http-kit.ts';

export type {
  ExternalSourceBasis,
  ExternalSourceCheck,
  ExternalSourceGuard,
  ExternalSourceReadScope,
  ExternalSourceRecipient,
  ExternalSourceResourceAuthority,
  WorkspaceWitness,
};

export type StudioRouteKit = ReturnType<typeof createHttpRouteKit> & {
  readonly abortablePost: (
    path: string,
    run: (input: Record<string, unknown>, signal: AbortSignal, params: readonly string[]) => Promise<unknown>,
    status?: number,
  ) => void;
};

export type RoutePack = (kit: StudioRouteKit) => void;

export interface StudioLoadedModules {
  readonly activity: LoadedModule;
  readonly capture: LoadedModule;
  readonly content: LoadedModule;
  readonly companion: LoadedModule;
  readonly learner: LoadedModule;
  readonly plan: LoadedModule;
}

export type FactChangeHook = NonNullable<CommandHooks['onFactsChanged']>;

export interface CarePauseHandle {
  readonly gateId: FactId;
  readonly status: (tx: ReadTransaction, now?: number) => Promise<CarePauseStatus>;
  readonly paused: (tx: ReadTransaction, now?: number) => Promise<boolean>;
  readonly read: () => Promise<CarePauseStatus>;
  readonly pause: (requestKey: string, now?: number) => Promise<CarePauseStatus>;
  readonly resume: () => Promise<CarePauseStatus>;
}

export interface ExternalSourceGuardPort {
  readonly readScope: (
    learner: LearnerId,
    options?: { readonly readOnly?: boolean; readonly signal?: AbortSignal },
  ) => ExternalSourceReadScope;
  readonly confirmDispatch: (
    resources: readonly ExternalSourceResourceAuthority[],
    learner?: LearnerId,
  ) => Promise<void>;
  readonly sendBasis: (
    tx: ReadTransaction,
    witnesses: Iterable<ExternalSourceBasis>,
    recipient: ExternalSourceRecipient,
    check?: ExternalSourceCheck,
    readPurpose?: string,
  ) => Promise<ExternalSourceResourceAuthority[]>;
  readonly recipientOf: (
    recipientId?: string,
    maySend?: (fact: FactSnapshot) => boolean,
  ) => ExternalSourceRecipient;
  readonly checkFact: (
    tx: ReadTransaction,
    fact: FactSnapshot,
    purpose: string,
    recipient: ExternalSourceRecipient | 'learner',
    reopen?: (fact: FactSnapshot) => Promise<FactSnapshot>,
  ) => Promise<FactSnapshot | undefined>;
  readonly verifyFact: (
    tx: ReadTransaction,
    fact: FactSnapshot,
    use: string,
    check?: ExternalSourceCheck,
    remoteOnly?: boolean,
    recipient?: ExternalSourceRecipient | 'learner',
  ) => Promise<FactSnapshot>;
  readonly isUnconfirmedError: (error: unknown) => boolean;
  readonly isTemporaryFailure: (error: unknown) => boolean;
  readonly isUncheckedError: (error: unknown) => boolean;
}

export interface ExternalSourceGuardProvider {
  readonly forDb: (db: Db) => ExternalSourceGuardPort;
  readonly sendBasis: ExternalSourceGuardPort['sendBasis'];
  readonly recipientOf: ExternalSourceGuardPort['recipientOf'];
  readonly checkFact: ExternalSourceGuardPort['checkFact'];
  readonly verifyFact: ExternalSourceGuardPort['verifyFact'];
  readonly isUnconfirmedError: ExternalSourceGuardPort['isUnconfirmedError'];
  readonly isTemporaryFailure: ExternalSourceGuardPort['isTemporaryFailure'];
  readonly isUncheckedError: ExternalSourceGuardPort['isUncheckedError'];
}

let registeredSourceGuardProvider: ExternalSourceGuardProvider | undefined;

export function registerExternalSourceGuardProvider(provider: ExternalSourceGuardProvider): void {
  registeredSourceGuardProvider = provider;
}

export function requireExternalSourceGuardProvider(): ExternalSourceGuardProvider {
  if (!registeredSourceGuardProvider) {
    throw new Error('ExternalSourceGuard provider not bound; import @mangekyo/runtime-host-core/external-source-host or pass ctx.sourceGuard.');
  }
  return registeredSourceGuardProvider;
}

export function createExternalSourceGuard(db: Db): ExternalSourceGuardPort {
  return requireExternalSourceGuardProvider().forDb(db);
}

export interface IntakePaperIngestor<R = unknown> {
  readonly upload: (
    selection: ReturnType<typeof intakeOps.resolvePaperReturnSelection>,
    payload: {
      command: CommandId;
      deletionWatermark: string;
      title: string;
      original: IntakeOriginal;
      install: () => Promise<void>;
    },
  ) => Promise<R>;
}

export interface TeachingMemoryBasisResult {
  readonly ids: ReadonlySet<string>;
  readonly objects: readonly ExternalSourceBasis[];
  readonly usesRadarTodo: boolean;
}

export interface StudioCrossDomainServices {
  studioWorkbookEvidence?: (
    purpose: string,
    maySend: (fact: FactSnapshot) => boolean,
    check?: ExternalSourceCheck,
    extraFactTypes?: readonly string[],
  ) => (tx: ReadTransaction) => Promise<unknown>;
  readWorkbookAssessment?: (tx: ReadTransaction, ...args: readonly unknown[]) => Promise<unknown>;
  readSavedWorkbookAssessment?: (tx: ReadTransaction, ...args: readonly unknown[]) => Promise<unknown>;
  openWorkbookQuestionSources?: (
    tx: ReadTransaction,
    source: FactSnapshot,
    access: Record<string, unknown>,
    itemId?: string,
  ) => Promise<unknown>;
  readReleasedAssessment?: (tx: ReadTransaction, ...args: readonly unknown[]) => Promise<unknown>;
  notifySession?: (sessionId: string) => void;
  teachingMemoryBasis?: (
    tx: ReadTransaction,
    manifest: Manifest,
    turnId: string,
    recipient?: ExternalSourceRecipient,
  ) => Promise<TeachingMemoryBasisResult | undefined>;
  studioRetrieval?: (
    tx: ReadTransaction,
    maySend: ExternalSourceRecipient | 'learner',
  ) => unknown;
  openHypothesisObject?: (tx: ReadTransaction, ...args: readonly unknown[]) => Promise<unknown>;
  openMemoryNetwork?: (db: Db, ...args: readonly unknown[]) => unknown;
  readCurrentLearningObject?: (tx: ReadTransaction, ...args: readonly unknown[]) => Promise<unknown>;
  readClassroomSession?: (tx: ReadTransaction, ...args: readonly unknown[]) => Promise<unknown>;
}

const defaultServices: StudioCrossDomainServices = {};

export function registerStudioService<K extends keyof StudioCrossDomainServices>(
  key: K,
  impl: NonNullable<StudioCrossDomainServices[K]>,
): void {
  defaultServices[key] = impl;
}

export function defaultStudioServices(): StudioCrossDomainServices {
  return defaultServices;
}

export interface StudioDomainContext {
  readonly db: Db;
  readonly learner: LearnerId;
  readonly modules: StudioLoadedModules;
  readonly declarationSurface: DeclarationSurface;
  readonly carePause: CarePauseHandle;
  readonly jobs: DurableJobManager;
  readonly pythonHost: PythonDeriverHost;
  readonly onFactsChanged?: FactChangeHook;
  readonly sourceGuard: ExternalSourceGuardPort;
  readonly externalSourceGuard?: ExternalSourceGuard;
  readonly connectors?: ConnectorRegistry;
  readonly services: StudioCrossDomainServices;
}

export interface DomainRegistration {
  readonly name: string;
  readonly routes: RoutePack;
}

export function requireService<K extends keyof StudioCrossDomainServices>(
  services: StudioCrossDomainServices | undefined,
  key: K,
): NonNullable<StudioCrossDomainServices[K]> {
  const fn = services?.[key] ?? defaultServices[key];
  if (!fn) throw new Error(`Studio cross-domain service not bound: ${String(key)}`);
  return fn as NonNullable<StudioCrossDomainServices[K]>;
}
