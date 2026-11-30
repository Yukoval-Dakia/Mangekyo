import type { IncomingMessage } from 'node:http';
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
  type HttpRouteAction,
} from '../../kernel/src/http-kit.ts';
import {
  isFactUnavailable,
  type Db,
  type DbTransaction,
  type FactSnapshot,
  type Json,
  type ReadTransaction,
} from '../../kernel/src/host-api.ts';
import { AuthoringError } from '../../executors/teaching/background-llm.ts';
import type { ModelTask } from '../../executors/teaching/model-routes.ts';
import { TeachingError } from '../../executors/teaching/provider.ts';
import { workspaceGrantRevision } from '../../executors/teaching/workspace-provider-grants.ts';
import { AssetBasisError } from '../../modules/content/asset.ts';
import { QuestionAuthoringError } from '../../modules/content/question-authoring.ts';
import { TextbookAuthoringNotFoundError, TextbookAuthoringValidationError } from '../../modules/content/textbook-authoring.ts';
import { captureSourceType } from '../../modules/capture/source.ts';
import { submittedWatermark } from '../../modules/capture/request.ts';
import { modelRecipientId, stableId, studioHost, studioLearner } from './identity.ts';
import { confirmNotionDispatch, notionRecipient, notionSendBasis, type NotionRecipient } from './notion.ts';
import { loadSettings, readWorkspaceAccess } from './settings.ts';
import { RequestError } from './sessions.ts';

export type Settings = Awaited<ReturnType<typeof loadSettings>>;
export type ProviderResolution = { readonly provider: Settings; readonly workspaceRevision: string; readonly maySend: NotionRecipient };
export type EndpointFailure = EndpointFailureRecord;
export type RouteAction = HttpRouteAction;
export type CompiledRoute = CompiledHttpRoute;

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
    return { provider: injected, workspaceRevision: '', maySend: notionRecipient(undefined) };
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
  return { provider: settings, workspaceRevision: revision, maySend: notionRecipient(modelRecipientId(settings, revision)) };
}

export function notionWitnessesOf(facts: Iterable<FactSnapshot>) {
  const witnesses = [];
  for (const fact of facts) {
    if (fact.type === captureSourceType) {
      witnesses.push({ id: fact.ref.id, rev: fact.ref.rev, epoch: fact.accessEpoch, type: fact.type });
    }
  }
  return witnesses;
}

async function preConfirmNotionWitnesses(
  db: Db, witnesses: ReturnType<typeof notionWitnessesOf>, maySend: NotionRecipient, readPurpose = 'teaching',
  learner: typeof studioLearner = studioLearner,
) {
  if (!witnesses.length) return witnesses;
  const pages = await studioHost(db, { learner }).snapshot(tx => notionSendBasis(tx, witnesses, maySend, undefined, readPurpose));
  await confirmNotionDispatch(db, pages, learner);
  return witnesses;
}

export const preConfirmNotionDispatch = (
  db: Db, facts: Iterable<FactSnapshot>, maySend: NotionRecipient, readPurpose = 'teaching', learner: typeof studioLearner = studioLearner,
) => preConfirmNotionWitnesses(db, notionWitnessesOf(facts), maySend, readPurpose, learner);

export async function confirmAuthorizedNotionDispatch(
  db: Db, tx: ReadTransaction, facts: Iterable<FactSnapshot>, maySend: NotionRecipient, readPurpose = 'teaching', learner: typeof studioLearner = studioLearner,
) {
  await confirmNotionDispatch(db, await notionSendBasis(tx, notionWitnessesOf(facts), maySend, undefined, readPurpose), learner);
}

export const endpointEffectIdentity = (scope: string, requestId: string, input: Json) =>
  ({ ownerId: stableId('studio-endpoint-effects'), stepKey: `${scope}:${requestId}`, label: scope, input });

export function endpointError(error: unknown): RequestError | undefined {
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

export function runEndpointEffect(
  db: Db,
  identity: { ownerId: string; stepKey: string; label: string; input: Json; learner?: typeof studioLearner },
  invoke: (providerEffectId: string, checkDispatch: (tx: DbTransaction) => Promise<void>) => Promise<Json>,
  options?: { authorize?: (tx: ReadTransaction) => Promise<void>; signal?: AbortSignal },
): Promise<Json> {
  return runDurableEndpointEffect(db, { ...identity, learner: identity.learner ?? studioLearner }, invoke, {
    makeError: (s, m, c) => new RequestError(s, m, c),
    mapError: endpointError,
    isKnownRequestError: e => e instanceof RequestError,
    ...(options?.authorize ? { authorize: options.authorize } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  });
}

export function finishEndpointResult<T extends Record<string, unknown>>(result: Json): T {
  const outcome = result as { failed?: EndpointFailure } & T;
  if (outcome.failed) throw new RequestError(outcome.failed.status, outcome.failed.message, outcome.failed.code);
  return outcome;
}

export const dispatchInLock = <T, R>(
  db: Db, checkDispatch: (tx: DbTransaction) => Promise<void>, authorize: (tx: DbTransaction) => Promise<void>,
  invoke: () => Promise<T>, settle: (started: Promise<T>) => Promise<R>, learner: typeof studioLearner = studioLearner,
) => dispatchLockedEffect(db, learner, checkDispatch, authorize, invoke, settle);

export async function invokeEndpointModel<T>(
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
  db: Db, checkDispatch: (tx: DbTransaction) => Promise<void>, facts: Iterable<FactSnapshot>, maySend: NotionRecipient,
  invoke: () => Promise<T | undefined>, failure: { current?: EndpointFailure }, learner: typeof studioLearner = studioLearner,
  readPurpose = 'teaching', authorize?: (tx: DbTransaction) => Promise<void>, signal?: AbortSignal,
): Promise<T | undefined> {
  const witnesses = notionWitnessesOf(facts);
  return preConfirmNotionWitnesses(db, witnesses, maySend, readPurpose, learner)
    .then(() => dispatchInLock(db, checkDispatch, async tx => {
      if (witnesses.length) await notionSendBasis(tx, witnesses, maySend, undefined, readPurpose);
      await authorize?.(tx);
    }, () => invokeEndpointModel(invoke, failure, signal), async outcome => outcome, learner));
}

export const readJsonBody = (req: IncomingMessage) => readHttpJsonObject(req, (s, m) => new RequestError(s, m));
export const sendJson = sendHttpJson;
export const runAbortable = runHttpAbortable;
export const compilePattern = compileHttpPattern;
export const createStudioRouteKit = (routes: CompiledRoute[]) =>
  createHttpRouteKit(routes, { readJson: readJsonBody, parseWatermark: submittedWatermark });
export type StudioRouteKit = ReturnType<typeof createStudioRouteKit>;
export type RoutePack = (kit: StudioRouteKit) => void;
export const mountRoutePack = (kit: StudioRouteKit, pack: RoutePack) => pack(kit);
