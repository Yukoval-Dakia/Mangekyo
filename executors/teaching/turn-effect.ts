import type { Json, JsonObject } from '@mangekyo/kernel';
import { TeachingError } from '@mangekyo/executor-llm-transport';
import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import { teachingEffectStep } from './effect-step.ts';
import type { TeachingDependencies, TeachingDispatch } from './index.ts';
import { validateStepDispatchRules, type GuardableTurn } from './turn-context.ts';
import { ChangedEvidence, UncertainEffect } from './turn-errors.ts';
import type { TurnWitnessLedger } from './turn-witness.ts';

type McpGrant = { readonly id: string; readonly url: string; readonly allowedTools: string[] };
export type SelectedExternalResource = { selectionId: string; selectionEpoch: string; resourceId: string; watermark: string };

export function createTeachingModelEffect<TReadTx, TWriteTx extends TReadTx = TReadTx>(p: {
  purpose: string;
  learningV1: boolean;
  settings: ProviderSettings;
  submission: GuardableTurn;
  grants: readonly McpGrant[];
  ledger: Pick<TurnWitnessLedger, 'externalWitnesses' | 'retention' | 'buildMemorySend' | 'buildStepBasis' | 'needsFreshEvidence'>;
  recipientId: () => string | undefined;
  getJit: () => { receipt: Json } | undefined;
  getLearningMemoryContext: () => string | undefined;
  loadSelected: () => Promise<readonly SelectedExternalResource[]>;
  confirmResources: (r: readonly SelectedExternalResource[]) => Promise<void>;
  validWorkInputs: (
    tx: TReadTx,
    use?: 'publish' | 'dispatch',
  ) => Promise<{ manifest: { inputs: readonly unknown[] }; resources: readonly SelectedExternalResource[]; usesRadarTodo?: boolean }>;
  bindSources: (tx: TWriteTx, manifest: { inputs: readonly unknown[] }) => Promise<void>;
  loadSettings: () => Promise<ProviderSettings>;
  jitCounterFor: (c: ProviderSettings) => { id: string; endpoint: string; model: string } | undefined;
  checkWorkspaceRoute: (c: ProviderSettings) => Promise<void>;
  checkProviderAccount: (tx: TWriteTx) => Promise<ProviderSettings | undefined>;
  runEffect: (
    req: { stepKey: string; label: string; input: JsonObject },
    exec: (id: string, check: (tx: TWriteTx) => Promise<void>) => Promise<Json>,
    auth: (tx: TWriteTx) => Promise<void>,
  ) => Promise<{ readonly kind: 'unknown'; readonly providerEffectId: string | null } | { readonly kind: 'done'; readonly result: Json }>;
  runDispatchTx: <T>(fn: (tx: TWriteTx) => Promise<T>) => Promise<T>;
  checkFreshEvidence: () => Promise<void>;
  isLifecycleError: (error: unknown) => boolean;
  signal?: AbortSignal;
}): TeachingDependencies['runEffect'] {
  return async (step, invoke) => {
    if (p.signal?.aborted) throw new DOMException('已停止生成。', 'AbortError');
    const { ledger } = p;
    const selected = ledger.externalWitnesses.size ? await p.loadSelected() : [];
    const selectionReceipt = selected.map(({ selectionId, selectionEpoch: generation, resourceId, watermark }) => ({
      selectionId,
      generation,
      resourceId,
      watermark,
      purpose: p.purpose,
      recipient: p.recipientId()!,
    }));
    const memorySend = ledger.buildMemorySend({
      step,
      learningMemoryContext: p.getLearningMemoryContext(),
      purpose: p.purpose,
      providerId: p.settings.activeProviderId,
      protocol: p.settings.protocol,
      workspaceRevision: p.submission.workspaceRevision,
    });
    const authorize = async (tx: TReadTx, current?: ProviderSettings, use: 'publish' | 'dispatch' = 'publish') => {
      const { manifest, resources, usesRadarTodo } = await p.validWorkInputs(tx, use);
      current ??= await p.loadSettings();
      validateStepDispatchRules({
        step,
        learningV1: p.learningV1,
        hasRetention: ledger.retention.size > 0,
        hasSelected: selected.length > 0 || usesRadarTodo === true,
        selectedUnchanged: JSON.stringify(selected) === JSON.stringify(resources),
        settings: p.settings,
        current,
        submission: p.submission,
        hasJit: Boolean(p.getJit()),
        jitCounter: step.jitContext ? p.jitCounterFor(current) : undefined,
        grants: p.grants,
      });
      if (p.submission.workspaceRevision) await p.checkWorkspaceRoute(current);
      return manifest;
    };
    let dispatchDenied: unknown;
    const jit = p.getJit(),
      needsFresh = ledger.needsFreshEvidence(Boolean(jit), Boolean(memorySend));
    const recorded = teachingEffectStep(
      step,
      invoke,
      ledger.buildStepBasis({ step, jitReceipt: jit?.receipt, selectionReceipt, hasMemorySend: Boolean(memorySend) }),
      memorySend,
    );
    let failedModelCall = false;
    const effect = await p
      .runEffect(
        recorded.request,
        async (requestId, checkDispatch) => {
          const dispatch: TeachingDispatch = async send => {
            if (p.signal?.aborted) throw new DOMException('已停止生成。', 'AbortError');
            try {
              if (selected.length) await p.confirmResources(selected);
              const { response } = await p.runDispatchTx(async tx => {
                await checkDispatch(tx);
                const current = p.submission.accountRevision ? await p.checkProviderAccount(tx) : undefined;
                if (p.submission.accountRevision && !current) throw new ChangedEvidence();
                await authorize(tx, current, 'dispatch');
                const res = send();
                void res.catch(() => {});
                return { response: res };
              });
              return response;
            } catch (error) {
              if (error instanceof ChangedEvidence || error instanceof TeachingError || p.isLifecycleError(error)) dispatchDenied = error;
              throw error;
            }
          };
          try { return await recorded.invoke(requestId, dispatch); }
          catch (error) {
            // Progress hooks can reject after the dispatch transaction has already returned.
            if (error instanceof ChangedEvidence || p.isLifecycleError(error)) dispatchDenied = error;
            failedModelCall = recorded.request.label === 'teaching-model' && !dispatchDenied;
            throw error;
          }
        },
        async tx => {
          await p.bindSources(tx, await authorize(tx));
        },
      )
      .catch(error => {
        if (p.isLifecycleError(error)) throw new ChangedEvidence();
        throw error;
      });
    if (dispatchDenied) throw p.isLifecycleError(dispatchDenied) ? new ChangedEvidence() : dispatchDenied;
    if (selected.length) await p.confirmResources(selected);
    if (needsFresh) await p.checkFreshEvidence();
    if (effect.kind === 'unknown') throw new UncertainEffect(failedModelCall);
    return recorded.reply(effect.result);
  };
}
