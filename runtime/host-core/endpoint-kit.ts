import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { canonicalJsonString } from '../../kernel/src/commands/canonical.ts';
import { assertDeletionWatermark } from '../../kernel/src/lifecycle.ts';
import {
  commandId, isFactUnavailable, recipientId as makeRecipientId,
  type Db, type DbTransaction, type ExternalSourceCheck, type FactId, type FactSnapshot, type Json, type ReadTransaction,
} from '../../kernel/src/host-api.ts';
import { AuthoringError } from '../../executors/teaching/authoring-shared.ts';
import type { ModelTask } from '@mangekyo/executor-llm-transport/routes';
import { TeachingError } from '@mangekyo/executor-llm-transport';
import { AgentError } from '@mangekyo/executor-agent-platform';
import { effortForTask, runWithRouteFallback, type ServedModelAudit } from '@mangekyo/executor-llm-transport/routing';
import { workspaceGrantRevision } from '../../executors/teaching/workspace-provider-grants.ts';
import { AssetBasisError } from '../../modules/content/asset.ts';
import { QuestionAuthoringError } from '../../modules/content/question-authoring.ts';
import { TextbookAuthoringNotFoundError, TextbookAuthoringValidationError } from '../../modules/content/textbook-authoring.ts';
import { captureSourceType } from '../../modules/capture/source.ts';
import { clientRequest, RequestError, submittedWatermark } from '../../modules/capture/request.ts';
import {
  createExternalSourceGuard,
  type ExternalSourceGuardPort,
  type ExternalSourceRecipient,
  type RoutePack,
  type StudioRouteKit,
} from './context.ts';
import {
  compileHttpPattern, createHttpRouteKit, dispatchLockedEffect, readHttpJsonObject,
  runDurableEndpointEffect, runHttpAbortable, sendHttpJson,
  type CompiledHttpRoute, type EndpointFailureRecord,
} from './http-kit.ts';
import { modelRecipientId, stableId, studioHost, studioLearner, ulidExact } from './identity.ts';
import { loadSettings, readWorkspaceAccess } from './settings.ts';

export { clientRequest, RequestError, submittedWatermark };
export type { RoutePack, StudioRouteKit };
export type Settings = Awaited<ReturnType<typeof loadSettings>>;
export type ProviderResolution = {
  readonly provider: Settings;
  readonly workspaceRevision: string;
  readonly maySend: ExternalSourceRecipient;
  readonly authorize?: () => Promise<void>;
};
export type EndpointFailure = EndpointFailureRecord;
type GuardedEndpoint<Tx, Result> = (tx: Tx, check: ExternalSourceCheck) => Promise<Result>;
type ErrorClassifier = (error: unknown) => EndpointFailure | null | undefined;

export const externalSourceRecipient = (
  id?: string,
  maySend: (fact: FactSnapshot) => boolean = () => true,
): ExternalSourceRecipient => (id ? Object.assign(maySend, { recipientId: makeRecipientId(id) }) : maySend);

export const requestError = (status: number, message: string, code?: string) => new RequestError(status, message, code);
export const isRequestError = (error: unknown) => error instanceof RequestError;

export function endpointFactId(value: string, label: string): FactId {
  if (!ulidExact.test(value)) throw requestError(400, `${label}无效。`);
  return value as FactId;
}

export const endpointRequestId = (input: unknown) =>
  clientRequest(input && typeof input === 'object' ? (input as Record<string, unknown>).requestId : undefined);

export const endpointDigest = (input: Json) => createHash('sha256').update(canonicalJsonString(input)).digest('hex');
export const endpointCommand = <Input>(purpose: string, type: string, id: string, input: Input, deletionWatermark?: string) =>
  ({ purpose, type, id: commandId(id), input, ...(deletionWatermark === undefined ? {} : { deletionWatermark }) });

export function openStudioEndpointHost(db: Db, classify?: ErrorClassifier, sourceGuard?: ExternalSourceGuardPort) {
  const host = studioHost(db);
  const guardPort = () => sourceGuard ?? createExternalSourceGuard(db);
  const reject = (error: unknown): never => {
    const failure = classify?.(error);
    throw failure ? requestError(failure.status, failure.message, failure.code) : error;
  };
  const guard = <Args extends [ReadTransaction, ...unknown[]], Result>(
    watermark: string | undefined, run: (...args: Args) => Promise<Result>,
  ) => async (...args: Args) => {
    if (watermark !== undefined) await assertDeletionWatermark(args[0], watermark);
    return run(...args);
  };
  const readGuarded = <Result>(run: GuardedEndpoint<ReadTransaction, Result>) =>
    guardPort().readScope(studioLearner, { readOnly: true }).read(run).catch(reject);
  const offlineGuarded = <Input, Result>(
    parse: (raw: Record<string, unknown>, requestId: string) => Input,
    probe: GuardedEndpoint<ReadTransaction, void>,
    write: (tx: DbTransaction, check: ExternalSourceCheck, parsed: Input) => Promise<Result>,
  ) => async (raw: Record<string, unknown>, watermark: string) => {
    try {
      const input = parse(raw, endpointRequestId(raw));
      const commit: GuardedEndpoint<DbTransaction, Result> = (tx, check) => write(tx, check, input);
      return await guardPort().readScope(studioLearner).read(guard(watermark, probe), guard(watermark, commit));
    } catch (error) {
      return reject(error);
    }
  };
  const writeAtWatermark = <Result>(watermark: string | undefined, run: (tx: DbTransaction) => Promise<Result>) =>
    host.lockedTx(guard(watermark, run)).catch(reject);
  return { ...host, readGuarded, offlineGuarded, writeAtWatermark, assertDeletionWatermark };
}

const TRANSIENT_PROVIDER_CODES = new Set(['model_unavailable', 'provider_unavailable', 'provider_configuration', 'provider_timeout']);

export async function resolveAuthorizedProvider(options: {
  task?: ModelTask; background?: boolean; loadProvider?: (() => Promise<Settings | null>) | undefined;
} = {}): Promise<ProviderResolution | undefined> {
  const missing = () => new RequestError(503, '尚未配置可用的 AI 模型，请先前往设置配置模型。', 'model_unavailable');
  if (options.loadProvider) {
    const injected = await options.loadProvider().catch(() => undefined);
    if (!injected?.baseUrl?.trim()) {
      if (options.background) return undefined;
      throw missing();
    }
    return { provider: injected, workspaceRevision: '', maySend: externalSourceRecipient(undefined) };
  }
  const settings = await loadSettings(options.task).catch(() => undefined);
  const active = settings?.providers.find(profile => profile.id === settings.activeProviderId);
  if (!settings || !active?.baseUrl?.trim()) {
    if (options.background) return undefined;
    throw missing();
  }
  let revision: string | undefined;
  try {
    revision = workspaceGrantRevision((await readWorkspaceAccess()).routes, active);
  } catch {
    revision = undefined;
  }
  if (!revision) {
    if (options.background) return undefined;
    throw new RequestError(403, '此模型尚未获准访问学习记录，请先在设置中授权。', 'provider_not_authorized');
  }
  return { provider: settings, workspaceRevision: revision, maySend: externalSourceRecipient(modelRecipientId(settings, revision)) };
}

class UnauthorizedModelRoute extends RequestError {
  constructor(status: 403 | 409, message: string) {
    super(status, message, 'provider_not_authorized');
  }
}

/** Every configured hop builds its own recipient-scoped inputs and effect. */
export async function runAuthorizedModelRoute<T>(
  task: ModelTask,
  invoke: (route: ProviderResolution, audit: (reported: string | undefined) => ServedModelAudit) =>
    Promise<{ readonly result: T; readonly servedModel?: string }>,
  options: { loadProvider?: (() => Promise<Settings | null>) | undefined; signal?: AbortSignal | undefined } = {},
) {
  if (options.loadProvider) {
    const route = (await resolveAuthorizedProvider({ task, loadProvider: options.loadProvider }))!;
    const id = route.provider.activeProviderId;
    return (await invoke(route, servedModel => ({
      requestedRouteId: id, servedRouteId: id, requestedModel: route.provider.model, servedModel: servedModel ?? null,
      reasoningEffort: route.provider.reasoningEffort, fallbackHop: 0,
    }))).result;
  }
  const settings = await loadSettings(task);
  const result = await runWithRouteFallback(settings, task, async ({ routeId, profile, audit }) => {
    const grant = async () => workspaceGrantRevision((await readWorkspaceAccess()).routes, profile);
    const revision = await grant();
    if (!revision) throw new UnauthorizedModelRoute(403, `模型「${profile.model}」尚未获准访问学习记录。请在设置中授权，或选择已授权模型。`);
    const provider = {
      ...settings, ...profile, activeProviderId: routeId,
      reasoningEffort: effortForTask(task, settings.routeEfforts?.[task] ?? profile.reasoningEffort),
    };
    const authorize = async () => {
      options.signal?.throwIfAborted();
      const live = await loadSettings(task);
      const current = live.providers.find(p => p.id === routeId);
      if (!current || current.credentialRevision !== profile.credentialRevision || current.baseUrl !== profile.baseUrl ||
          current.protocol !== profile.protocol || current.model !== profile.model || await grant() !== revision ||
          (live.activeProviderId !== routeId && !(live.fallbackRoutes?.[task] ?? []).includes(routeId))) {
        throw new UnauthorizedModelRoute(409, `模型「${profile.model}」的授权或配置已变更。请确认设置后重新发起。`);
      }
    };
    return invoke({ provider, workspaceRevision: revision, maySend: externalSourceRecipient(modelRecipientId(provider, revision)), authorize }, audit);
  }, {
    ...(options.signal ? { signal: options.signal } : {}),
    unwrapError: error => error instanceof AgentError && error.cause !== undefined ? error.cause : error,
    isUnauthorized: (error): error is UnauthorizedModelRoute => error instanceof UnauthorizedModelRoute,
  });
  return result.result;
}

function externalSourceWitnessesOf(facts: Iterable<FactSnapshot>) {
  const witnesses = [];
  for (const fact of facts) {
    if (fact.type === captureSourceType) {
      witnesses.push({ id: fact.ref.id, rev: fact.ref.rev, epoch: fact.accessEpoch, type: fact.type });
    }
  }
  return witnesses;
}

async function preConfirmExternalWitnesses(
  db: Db, witnesses: ReturnType<typeof externalSourceWitnessesOf>, maySend: ExternalSourceRecipient, readPurpose = 'teaching',
  learner: typeof studioLearner = studioLearner, sourceGuard?: ExternalSourceGuardPort,
) {
  if (!witnesses.length) return witnesses;
  const guard = sourceGuard ?? createExternalSourceGuard(db);
  const resources = await studioHost(db, { learner }).snapshot(tx => guard.sendBasis(tx, witnesses, maySend, undefined, readPurpose));
  await guard.confirmDispatch(resources, learner);
  return witnesses;
}

function endpointError(error: unknown): RequestError | undefined {
  if (error instanceof AuthoringError) return new RequestError(error.status, error.message, error.code);
  if (error instanceof TeachingError) return new RequestError(error.code === 'provider_unavailable' ? 503 : 502, error.message, error.code);
  if (error instanceof TextbookAuthoringNotFoundError || error instanceof TextbookAuthoringValidationError) {
    return new RequestError(error.status, error.message, error.code);
  }
  if (error instanceof QuestionAuthoringError) return new RequestError(400, error.message, error.code);
  if (error instanceof AssetBasisError || isFactUnavailable(error)) {
    return new RequestError(409, '引用的学习材料依据已变更或不可用。', 'basis_stale');
  }
  return undefined;
}

export function rethrowEndpointError(error: unknown): never {
  throw endpointError(error) ?? error;
}

async function invokeEndpointModel<T>(
  invoke: () => Promise<T | undefined>, failure: { current?: EndpointFailure }, signal?: AbortSignal,
): Promise<T | undefined> {
  try {
    return await invoke();
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error instanceof TeachingError && TRANSIENT_PROVIDER_CODES.has(error.code)) throw error;
    const mapped = endpointError(error);
    if (!mapped || TRANSIENT_PROVIDER_CODES.has(mapped.responseCode ?? '')) throw mapped ?? error;
    failure.current = { status: mapped.status, message: mapped.message, ...(mapped.responseCode ? { code: mapped.responseCode } : {}) };
    return undefined;
  }
}

export function confirmedEndpointCall<T>(
  db: Db, checkDispatch: (tx: DbTransaction) => Promise<void>, facts: Iterable<FactSnapshot>, maySend: ExternalSourceRecipient,
  invoke: () => Promise<T | undefined>, failure: { current?: EndpointFailure }, learner: typeof studioLearner = studioLearner,
  readPurpose = 'teaching', authorize?: (tx: DbTransaction) => Promise<void>, signal?: AbortSignal,
  sourceGuard?: ExternalSourceGuardPort,
): Promise<T | undefined> {
  const witnesses = externalSourceWitnessesOf(facts);
  return preConfirmExternalWitnesses(db, witnesses, maySend, readPurpose, learner, sourceGuard)
    .then(() => dispatchLockedEffect(db, learner, checkDispatch, async tx => {
      if (witnesses.length) {
        const guard = sourceGuard ?? createExternalSourceGuard(db);
        await guard.sendBasis(tx, witnesses, maySend, undefined, readPurpose);
      }
      await authorize?.(tx);
    }, () => invokeEndpointModel(invoke, failure, signal), async outcome => outcome));
}

type ConfirmedEndpointEnvelope<Result> = {
  readonly __endpointEffect: 'v1';
  readonly sourceFactIds: readonly string[];
  readonly value?: Result;
  readonly failed?: EndpointFailure;
};

export async function runConfirmedEndpointEffect<Result>(
  db: Db,
  { scope, requestId, input, facts, maySend, purpose, learner = studioLearner, signal, missing, sourceGuard, authorize }: {
    scope: string; requestId: string; input: Json; facts: ReadonlyMap<unknown, FactSnapshot>;
    maySend: ExternalSourceRecipient; purpose: string; learner?: typeof studioLearner; signal?: AbortSignal | undefined;
    missing: () => Error; sourceGuard?: ExternalSourceGuardPort | undefined;
    authorize?: (() => Promise<void>) | undefined;
  },
  invoke: (providerEffectId: string) => Promise<Result | undefined>,
): Promise<Result> {
  const sourceFactIds = [...new Set([
    ...[...facts.keys()].filter((key): key is string => typeof key === 'string' && key.trim().length > 0).map(k => k.trim()),
    ...[...facts.values()].map(fact => fact.ref.id),
  ])].sort();
  const witnesses = await preConfirmExternalWitnesses(db, externalSourceWitnessesOf(facts.values()), maySend, purpose, learner, sourceGuard)
    .catch(rethrowEndpointError);
  const result = await runDurableEndpointEffect(db,
    { ownerId: stableId('studio-endpoint-effects'), stepKey: `${scope}:${requestId}`, label: scope, input, learner },
    async (effectId, checkDispatch) => {
      const failure: { current?: EndpointFailure } = {};
      const value = await confirmedEndpointCall(db, checkDispatch, facts.values(), maySend,
        () => invoke(effectId), failure, learner, purpose, authorize, signal, sourceGuard);
      if (!value) {
        if (failure.current) return { __endpointEffect: 'v1', sourceFactIds, failed: failure.current } as unknown as Json;
        throw missing();
      }
      return { __endpointEffect: 'v1', sourceFactIds, value } as unknown as Json;
    },
    {
      makeError: requestError, mapError: endpointError, isKnownRequestError: isRequestError,
      ...(witnesses.length || authorize ? {
        authorize: async tx => {
          await authorize?.();
          if (witnesses.length) {
            const guard = sourceGuard ?? createExternalSourceGuard(db);
            await guard.sendBasis(tx, witnesses, maySend, undefined, purpose);
          }
        },
      } : {}),
      ...(signal ? { signal } : {}),
    });
  const raw = result as ConfirmedEndpointEnvelope<Result> | (Result & { failed?: EndpointFailure });
  const isEnvelope = Boolean(raw && typeof raw === 'object' && '__endpointEffect' in raw && raw.__endpointEffect === 'v1');
  const failed = isEnvelope ? (raw as ConfirmedEndpointEnvelope<Result>).failed : (raw as { failed?: EndpointFailure })?.failed;
  if (failed) throw requestError(failed.status, failed.message, failed.code);
  return isEnvelope ? ((raw as ConfirmedEndpointEnvelope<Result>).value as Result) : (raw as Result);
}

export const readJsonBody = (req: IncomingMessage) => readHttpJsonObject(req, requestError);
export const sendJson = sendHttpJson;
export const runAbortable = runHttpAbortable;
export const compilePattern = compileHttpPattern;
export function createStudioRouteKit(routes: CompiledHttpRoute[]): StudioRouteKit {
  const kit = createHttpRouteKit(routes, { readJson: readJsonBody, parseWatermark: submittedWatermark });
  const abortablePost = (
    path: string, run: (input: Record<string, unknown>, signal: AbortSignal, params: readonly string[]) => Promise<unknown>,
    status?: number,
  ) => kit.raw('POST', path, async (req, res, params) => {
    const input = await readJsonBody(req);
    await runAbortable(res, signal => run(input, signal, params), status);
  });
  return { ...kit, abortablePost };
}
