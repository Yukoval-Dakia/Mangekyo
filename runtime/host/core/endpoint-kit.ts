import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { assertDeletionWatermark } from '@mangekyo/kernel/host-api';
import { ExternalSourceUncheckedError } from '@mangekyo/kernel';
import {
  canonicalJsonString, readLearnerClock,
  commandId,
  isFactUnavailable,
  type Db,
  type DbTransaction,
  type ExternalSourceCheck,
  type FactId,
  type FactSnapshot,
  type Json,
  type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { AuthoringError } from '@mangekyo/teaching/authoring-shared';
import type { ModelTask } from '@mangekyo/executor-llm-transport/routes';
import { isLocalZeroCostProvider, requestCompletion, TeachingError, type CompletionTransport } from '@mangekyo/executor-llm-transport';
import { reportActivityProgress } from '@mangekyo/temporal';
import { AgentError } from '@mangekyo/executor-agent-platform';
import { effortForTask, runWithRouteFallback, type ServedModelAudit } from '@mangekyo/executor-llm-transport/routing';
import { workspaceGrantRevision } from '@mangekyo/teaching/workspace-provider-grants';
import { AssetBasisError } from '@mangekyo/module-content/views/asset-contract';
import { QuestionAuthoringError } from '@mangekyo/module-content/views/question-authoring';
import { TextbookAuthoringNotFoundError, TextbookAuthoringValidationError } from '@mangekyo/module-content/views/textbook-authoring';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import { createStudioExternalSourceGuard, externalSourceRecipient } from './external-source-host.ts';
import {
  type ExternalSourceGuardPort,
  type ExternalSourceRecipient,
  type RoutePack,
  type StudioRouteKit,
} from './context.ts';
import {
  compileHttpPattern,
  createHttpRouteKit,
  dispatchLockedEffect,
  readHttpJsonObject,
  runDurableEndpointEffect,
  runHttpAbortable,
  sendHttpJson,
  type CompiledHttpRoute,
  type EndpointFailureRecord,
} from './http-kit.ts';
import {
  clientRequest, fieldError, modelRecipientId, RequestError, stableId, studioHost, studioLearner, submittedWatermark, ulidExact,
} from './identity.ts';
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

const TRANSIENT_PROVIDER_CODES = new Set(['model_unavailable', 'provider_unavailable', 'provider_configuration', 'provider_timeout']);
const guardFor = (db: Db, sourceGuard?: ExternalSourceGuardPort) => sourceGuard ?? createStudioExternalSourceGuard(db);

export { externalSourceRecipient };
export const requestError = (status: number, message: string, code?: string, field?: string) =>
  new RequestError(status, message, code, field);
export const isRequestError = (error: unknown) => error instanceof RequestError;
export const endpointFactId = (value: unknown, label: string, field: string): FactId => {
  if (typeof value !== 'string' || !ulidExact.test(value)) throw fieldError(field, `${label}无效。`, value);
  return value as FactId;
};
export const endpointRequestId = (input: unknown) =>
  clientRequest(input && typeof input === 'object' ? (input as Record<string, unknown>).requestId : undefined);
export const endpointDigest = (input: Json) => createHash('sha256').update(canonicalJsonString(input)).digest('hex');
export const endpointCommand = <Input>(purpose: string, type: string, id: string, input: Input, deletionWatermark?: string) => ({
  purpose,
  type,
  id: commandId(id),
  input,
  ...(deletionWatermark === undefined ? {} : { deletionWatermark }),
});

export function openStudioEndpointHost(
  db: Db,
  classify?: (error: unknown) => EndpointFailure | null | undefined,
  sourceGuard?: ExternalSourceGuardPort,
) {
  const host = studioHost(db);
  const reject = (error: unknown): never => {
    const failure = classify?.(error);
    throw failure ? requestError(failure.status, failure.message, failure.code) : error;
  };
  const guard =
    <Args extends [ReadTransaction, ...unknown[]], Result>(watermark: string | undefined, run: (...args: Args) => Promise<Result>) =>
    async (...args: Args) => {
      if (watermark !== undefined) await assertDeletionWatermark(args[0], watermark);
      return run(...args);
    };
  return {
    ...host,
    assertDeletionWatermark,
    readGuarded: <Result>(run: GuardedEndpoint<ReadTransaction, Result>) =>
      guardFor(db, sourceGuard).readScope(studioLearner, { readOnly: true }).read(run).catch(reject),
    async preparedWrite<P, Result>(watermark: string, prepare: GuardedEndpoint<ReadTransaction, P>,
      publish: (tx: DbTransaction, prepared: P) => Promise<Result>,
      options: { readonly conflict?: { readonly code: string; readonly message: string } } = {}) {
      const changed = Symbol('snapshot changed');
      const conflict = options.conflict ?? {
        code: 'pocket_sheet_stale', message: '依据已变化，请重新核对。',
      };
      for (let attempt = 0; ; attempt++) {
        const scope = guardFor(db, sourceGuard).readScope(studioLearner);
        if (!scope.prepareWrite) throw requestError(503, '来源核验不可用。');
        try {
          return await scope.prepareWrite(async (tx, check) => {
            await assertDeletionWatermark(tx, watermark);
            return { clock: await readLearnerClock(tx), value: await prepare(tx, check) };
          }, async (tx, prepared) => {
            await assertDeletionWatermark(tx, watermark);
            if (await readLearnerClock(tx) !== prepared.clock) throw changed;
            return publish(tx, prepared.value);
          });
        } catch (error) {
          if (error !== changed && !(error instanceof ExternalSourceUncheckedError)) return reject(error);
          if (attempt >= 2) throw requestError(409, conflict.message, conflict.code);
        }
      }
    },
    offlineGuarded:
      <Input, Result>(
        parse: (raw: Record<string, unknown>, requestId: string) => Input,
        probe: GuardedEndpoint<ReadTransaction, void>,
        write: (tx: DbTransaction, check: ExternalSourceCheck, parsed: Input) => Promise<Result>,
      ) =>
      async (raw: Record<string, unknown>, watermark: string) => {
        try {
          const input = parse(raw, endpointRequestId(raw));
          return await guardFor(db, sourceGuard)
            .readScope(studioLearner)
            .read(
              guard(watermark, probe),
              guard(watermark, (tx, check) => write(tx, check, input)),
            );
        } catch (error) {
          return reject(error);
        }
      },
    writeAtWatermark: <Result>(watermark: string | undefined, run: (tx: DbTransaction) => Promise<Result>) =>
      host.lockedTx(guard(watermark, run)).catch(reject),
  };
}

export async function resolveAuthorizedProvider(
  options: { task?: ModelTask; background?: boolean; loadProvider?: (() => Promise<Settings | null>) | undefined } = {},
): Promise<ProviderResolution | undefined> {
  const fail = (error: RequestError) => {
    if (options.background) return undefined;
    throw error;
  };
  const missing = () => new RequestError(503, '请先在设置里连接一个可用的 AI 模型。', 'model_unavailable');
  if (options.loadProvider) {
    const injected = await options.loadProvider().catch(() => undefined);
    return injected?.baseUrl?.trim()
      ? { provider: injected, workspaceRevision: '', maySend: externalSourceRecipient(undefined) }
      : fail(missing());
  }
  const settings = await loadSettings(options.task).catch(() => undefined);
  const active = settings?.providers.find(p => p.id === settings.activeProviderId);
  if (!settings || !active?.baseUrl?.trim()) return fail(missing());
  const revision = await readWorkspaceAccess().then(
    a => workspaceGrantRevision(a.routes, active),
    () => undefined,
  );
  return revision
    ? { provider: settings, workspaceRevision: revision, maySend: externalSourceRecipient(modelRecipientId(settings, revision)) }
    : fail(new RequestError(403, '此模型尚未获准访问学习记录，请先在设置中授权。', 'provider_not_authorized'));
}

export async function runAuthorizedModelRoute<T>(
  task: ModelTask,
  invoke: (
    route: ProviderResolution,
    audit: (reported: string | undefined) => ServedModelAudit,
  ) => Promise<{ readonly result: T; readonly servedModel?: string }>,
  options: {
    loadProvider?: (() => Promise<Settings | null>) | undefined; signal?: AbortSignal | undefined;
    assessmentAuthorization?: (profile: Settings['providers'][number]) => string | false | undefined;
  } = {},
) {
  if (options.loadProvider) {
    const route = (await resolveAuthorizedProvider({ task, loadProvider: options.loadProvider }))!;
    const id = route.provider.activeProviderId;
    return (
      await invoke(route, servedModel => ({
        requestedRouteId: id,
        servedRouteId: id,
        requestedModel: route.provider.model,
        servedModel: servedModel ?? null,
        reasoningEffort: route.provider.reasoningEffort,
        fallbackHop: 0,
      }))
    ).result;
  }
  const settings = await loadSettings(task);
  return (
    await runWithRouteFallback(
      settings,
      task,
      async ({ routeId, profile, audit }) => {
        const specialGrant = (current: typeof profile) =>
          task === 'assessment' ? options.assessmentAuthorization?.(current) : undefined;
        const grant = async (current: typeof profile) => {
          const special = specialGrant(current);
          if (special === false) return undefined;
          return special ?? workspaceGrantRevision((await readWorkspaceAccess()).routes, current);
        };
        const revision = await grant(profile);
        if (!revision)
          throw new RequestError(
            403,
            `模型「${profile.model}」尚未获准访问学习记录。请在设置中授权，或选择已授权模型。`,
            'provider_not_authorized',
          );
        const routeEffort = settings.routeEfforts?.[task];
        const provider = {
          ...settings,
          ...profile,
          activeProviderId: routeId,
          reasoningEffort: effortForTask(task, routeEffort ?? profile.reasoningEffort, routeEffort !== undefined),
        };
        const authorize = async () => {
          options.signal?.throwIfAborted();
          const live = await loadSettings(task);
          const cur = live.providers.find(p => p.id === routeId);
          if (
            !cur ||
            cur.credentialRevision !== profile.credentialRevision ||
            cur.baseUrl !== profile.baseUrl ||
            cur.protocol !== profile.protocol ||
            cur.model !== profile.model ||
            (await grant(cur)) !== revision ||
            (live.activeProviderId !== routeId && !(live.fallbackRoutes?.[task] ?? []).includes(routeId))
          )
            throw new RequestError(409, `模型「${profile.model}」的授权或配置已变更。请确认设置后重新发起。`, 'provider_not_authorized');
        };
        return invoke(
          { provider, workspaceRevision: revision, maySend: externalSourceRecipient(modelRecipientId(provider, revision)), authorize },
          audit,
        );
      },
      {
        ...(options.signal ? { signal: options.signal } : {}),
        unwrapError: error => (error instanceof AgentError && error.cause !== undefined ? error.cause : error),
        isUnauthorized: (error): error is RequestError => error instanceof RequestError && error.responseCode === 'provider_not_authorized',
      },
    )
  ).result;
}

const externalSourceWitnessesOf = (facts: Iterable<FactSnapshot>) =>
  [...facts].filter(f => f.type === captureSourceType).map(f => ({ id: f.ref.id, rev: f.ref.rev, epoch: f.accessEpoch, type: f.type }));

async function preConfirmExternalWitnesses(
  db: Db,
  witnesses: ReturnType<typeof externalSourceWitnessesOf>,
  maySend: ExternalSourceRecipient,
  readPurpose = 'teaching',
  learner: typeof studioLearner = studioLearner,
  sourceGuard?: ExternalSourceGuardPort,
) {
  if (!witnesses.length) return witnesses;
  const guard = guardFor(db, sourceGuard);
  await guard.confirmDispatch(
    await studioHost(db, { learner }).snapshot(tx => guard.sendBasis(tx, witnesses, maySend, undefined, readPurpose)),
    learner,
  );
  return witnesses;
}

function endpointError(error: unknown): RequestError | undefined {
  if (error instanceof AuthoringError) return new RequestError(error.status, error.message, error.code);
  if (error instanceof TextbookAuthoringNotFoundError) return new RequestError(404, error.message, error.code);
  if (error instanceof TextbookAuthoringValidationError) return new RequestError(400, error.message, error.code);
  if (error instanceof TeachingError) return new RequestError(error.code === 'provider_unavailable' ? 503 : 502, error.message, error.code);
  if (error instanceof QuestionAuthoringError) return new RequestError(400, error.message, error.code);
  if (error instanceof AssetBasisError || isFactUnavailable(error))
    return new RequestError(409, '引用的学习材料依据已变更或不可用。', 'basis_stale');
  return undefined;
}
export function rethrowEndpointError(error: unknown): never {
  throw endpointError(error) ?? error;
}

// Keep the transport's per-attempt first-byte and idle watchdogs. A lost paid response must not trigger a second POST.
const streamCompletion: CompletionTransport = (endpoint, body, key, id, hooks, provider, signal) =>
  requestCompletion(endpoint, body, key, id, {
    ...hooks,
    ...(!isLocalZeroCostProvider(provider) ? { maxRetries: 0 } : {}),
    onActivity() {
      reportActivityProgress(true);
      hooks.onActivity?.();
    },
  }, provider, signal);
export const authoringTransport = Object.assign(streamCompletion, { ownsWatchdog: true });

export function authorizedFetchChannel(
  host: Pick<ReturnType<typeof studioHost>, 'startLockedEffect'>, authorize: (tx: DbTransaction) => Promise<void>,
  parent?: AbortSignal, send: typeof fetch = fetch, confirmRemote?: () => Promise<void>,
) {
  const stopped = new AbortController();
  const signal = parent ? AbortSignal.any([parent, stopped.signal]) : stopped.signal;
  const deny = (error: unknown): never => {
    stopped.abort(error);
    throw error;
  };
  const guarded: typeof fetch = async (input, init) => {
    signal.throwIfAborted();
    init?.signal?.throwIfAborted();
    // Connector confirmation may record a denial under its own learner lock.
    if (confirmRemote) await confirmRemote().catch(deny);
    return host.startLockedEffect(async tx => {
      await authorize(tx).catch(deny);
      signal.throwIfAborted();
      init?.signal?.throwIfAborted();
      const started = send(input, init);
      void started.catch(() => undefined);
      return { started };
    }, ({ started }) => started);
  };
  return { signal, fetch: guarded };
}

async function invokeEndpointModel<T>(
  invoke: () => Promise<T | undefined>,
  failure: { current?: EndpointFailure },
  signal?: AbortSignal,
): Promise<T | undefined> {
  try {
    return await invoke();
  } catch (error) {
    if (signal?.aborted || (error instanceof TeachingError && TRANSIENT_PROVIDER_CODES.has(error.code))) throw error;
    const mapped = endpointError(error);
    if (!mapped || TRANSIENT_PROVIDER_CODES.has(mapped.responseCode ?? '')) throw mapped ?? error;
    failure.current = { status: mapped.status, message: mapped.message, ...(mapped.responseCode ? { code: mapped.responseCode } : {}) };
    return undefined;
  }
}

export function confirmedEndpointCall<T>(
  db: Db,
  checkDispatch: (tx: DbTransaction) => Promise<void>,
  facts: Iterable<FactSnapshot>,
  maySend: ExternalSourceRecipient,
  invoke: () => Promise<T | undefined>,
  failure: { current?: EndpointFailure },
  learner: typeof studioLearner = studioLearner,
  readPurpose = 'teaching',
  authorize?: (tx: DbTransaction) => Promise<void>,
  signal?: AbortSignal,
  sourceGuard?: ExternalSourceGuardPort,
): Promise<T | undefined> {
  const witnesses = externalSourceWitnessesOf(facts);
  return preConfirmExternalWitnesses(db, witnesses, maySend, readPurpose, learner, sourceGuard).then(() =>
    dispatchLockedEffect(
      db,
      learner,
      checkDispatch,
      async tx => {
        if (witnesses.length) await guardFor(db, sourceGuard).sendBasis(tx, witnesses, maySend, undefined, readPurpose);
        await authorize?.(tx);
      },
      () => invokeEndpointModel(invoke, failure, signal),
      async outcome => outcome,
    ),
  );
}

export async function runConfirmedEndpointEffect<Result>(
  db: Db,
  {
    scope,
    requestId,
    input,
    facts,
    maySend,
    purpose,
    learner = studioLearner,
    signal,
    missing,
    sourceGuard,
    provider,
    authorize,
  }: {
    scope: string;
    provider?: Pick<Settings, 'baseUrl' | 'apiKey'>;
    requestId: string;
    input: Json;
    facts: ReadonlyMap<unknown, FactSnapshot>;
    maySend: ExternalSourceRecipient;
    purpose: string;
    learner?: typeof studioLearner;
    signal?: AbortSignal | undefined;
    missing: () => Error;
    sourceGuard?: ExternalSourceGuardPort | undefined;
    authorize?: ((tx: ReadTransaction) => Promise<void>) | undefined;
  },
  invoke: (providerEffectId: string) => Promise<Result | undefined>,
): Promise<Result> {
  const sourceFactIds = [
    ...new Set([
      ...[...facts.keys()].filter((k): k is string => typeof k === 'string' && k.trim().length > 0).map(k => k.trim()),
      ...[...facts.values()].map(f => f.ref.id),
    ]),
  ].sort();
  const witnesses = await preConfirmExternalWitnesses(
    db,
    externalSourceWitnessesOf(facts.values()),
    maySend,
    purpose,
    learner,
    sourceGuard,
  ).catch(rethrowEndpointError);
  let dispatched = false;
  const result = await runDurableEndpointEffect(
    db,
    { ownerId: stableId('studio-endpoint-effects'), stepKey: `${scope}:${requestId}`, label: scope, input, learner },
    async (effectId, checkDispatch) => {
      const failure: { current?: EndpointFailure } = {};
      const value = await confirmedEndpointCall(
        db,
        checkDispatch,
        facts.values(),
        maySend,
        () => {
          signal?.throwIfAborted();
          dispatched = true;
          return invoke(effectId);
        },
        failure,
        learner,
        purpose,
        authorize,
        signal,
        sourceGuard,
      );
      if (value) return { __endpointEffect: 'v1', sourceFactIds, value } as unknown as Json;
      if (failure.current) return { __endpointEffect: 'v1', sourceFactIds, failed: failure.current } as unknown as Json;
      throw missing();
    },
    {
      makeError: requestError,
      mapError: endpointError,
      isKnownRequestError: isRequestError,
      localZeroCost: !!provider && isLocalZeroCostProvider(provider),
      hasDispatched: () => dispatched,
      ...(witnesses.length || authorize
        ? {
            authorize: async tx => {
              await authorize?.(tx);
              if (witnesses.length) await guardFor(db, sourceGuard).sendBasis(tx, witnesses, maySend, undefined, purpose);
            },
          }
        : {}),
      ...(signal ? { signal } : {}),
    },
  );
  const raw = result as { __endpointEffect?: string; value?: Result; failed?: EndpointFailure };
  if (raw?.failed) throw requestError(raw.failed.status, raw.failed.message, raw.failed.code);
  return raw && typeof raw === 'object' && raw.__endpointEffect === 'v1' ? (raw.value as Result) : (raw as Result);
}

export const readJsonBody = (req: IncomingMessage) => readHttpJsonObject(req, requestError);
export const sendJson = sendHttpJson;
export const runAbortable = runHttpAbortable;
export const compilePattern = compileHttpPattern;
export function createStudioRouteKit(routes: CompiledHttpRoute[]): StudioRouteKit {
  const kit = createHttpRouteKit(routes, { readJson: readJsonBody, parseWatermark: submittedWatermark });
  return {
    ...kit,
    abortablePost: (path, run, status) =>
      kit.raw('POST', path, async (req, res, params) => {
        const input = await readJsonBody(req);
        await runAbortable(res, signal => run(input, signal, params), status);
      }),
  };
}
