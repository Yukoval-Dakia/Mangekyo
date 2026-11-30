import { createCommandReadContext, isFactNotFound, isFactReadDenied, type CommandHooks, type Db, type FactId, type Json, type ReadTransaction } from '../../kernel/src/index.ts';
import { assertDeletionWatermark, deletionWatermark } from '../../kernel/src/lifecycle.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { recordLocalRead } from '../../kernel/src/work/effects.ts';
import type { PythonDeriverHost } from '../../executors/python-deriver/host.ts';
import type { ProviderSettings } from '../../executors/teaching/provider-settings.ts';
import { authorQuestionsWithModel, type PythonCheckVerifier } from '../../executors/teaching/question-author.ts';
import {
  bankProposalView, inspectTeachingBankQuestion, parsePaper, parseProposal, questionSourceMaterialIds,
  recordedReferences, selectBankQuestions, storedIqdbQuestionView, type QuestionRef,
} from '../../modules/activity/iqdb-selection.ts';
import { readConceptAttemptEvidence } from '../../modules/activity/concept-evidence.ts';
import { setWorkspaceTeachingCommand } from '../../modules/activity/workspace-values.ts';
import { intakeFactType } from '../../modules/capture/intake-values.ts';
import { materialType } from '../../modules/content/intake-question-bank.ts';
import { buildAuthoredQuestionCommands } from '../../modules/content/question-authoring.ts';
import { findUnexposedVariantInPool } from '../../modules/content/variant-pool.ts';
import { resolveKnowledgeEntity, type ResolvableEntityInput } from '../../modules/content/entity-resolver.ts';
import { foldingInputsFromSnapshots } from '../../modules/content/archetype-folding-input.ts';
import { conceptLinksFromSnap, loadExposedQuestionIds, selectionEvidenceRows } from '../../modules/learner/iqdb-selection-host.ts';
import { createIqdbStudioHost, type IssueBankCallback } from '../../modules/learner/iqdb-studio-host.ts';
import { parseRequest, purpose, storageRead, studioHost } from './identity.ts';
import { intakeIdFor } from './intake-lifecycle.ts';
import { enqueueQuestionVerification, readCurrentQuestionVerification } from './iqdb-verification.ts';
import { notionSendBasis } from './notion.ts';
import { authoringWitnesses, loadAuthorizedRecordFlowSnapshot } from './record-flow.ts';
import { clientRequest, RequestError } from './sessions.ts';
import {
  confirmedEndpointCall, endpointEffectIdentity, finishEndpointResult, preConfirmNotionDispatch,
  resolveAuthorizedProvider, rethrowEndpointError, runEndpointEffect, type EndpointFailure,
} from './endpoint-kit.ts';

export { conceptLinksFromSnap, loadExposedQuestionIds, selectionEvidenceRows };
export type IssueBank = IssueBankCallback;
export type IqdbAuthoringDeps = {
  savePaper?: (input: Record<string, unknown>) => Promise<{ id: string }>;
  loadProvider?: () => Promise<ProviderSettings>;
  authorQuestions?: typeof authorQuestionsWithModel;
  pythonVerifier?: PythonCheckVerifier;
  pythonHost?: PythonDeriverHost;
};

export const inspectQuestion = (tx: ReadTransaction, id: FactId, pinned?: QuestionRef['rev']) =>
  inspectTeachingBankQuestion({ ...createCommandReadContext(tx, purpose), slot: readCurrentQuestionVerification(tx) }, storageRead(tx), id, pinned)
    .catch(e => (isFactNotFound(e) || isFactReadDenied(e) ? undefined : Promise.reject(e)));

export function openIqdb(
  db: Db, verificationConfigured: boolean, issueBank: IssueBank,
  content?: LoadedModule, hooks?: CommandHooks, activity?: LoadedModule, capture?: LoadedModule, authoring?: IqdbAuthoringDeps,
) {
  const host = studioHost(db), modules = [content, activity, capture].filter((m): m is LoadedModule => Boolean(m));
  const cross = activity ? { crossModuleWrites: { [setWorkspaceTeachingCommand]: { set_purpose: [materialType, intakeFactType] } } } : undefined;
  const exec = modules.length && hooks ? host.boundHandler(modules, hooks, undefined, cross) : undefined;
  const authorFn = authoring?.authorQuestions ?? authorQuestionsWithModel;

  return createIqdbStudioHost({
    purpose, verificationConfigured, setWorkspaceTeachingCommand, materialType, intakeFactType,
    hasTeachingModules: Boolean(exec), hasActivityAndCapture: Boolean(activity && capture),
    makeError: (s, m, c) => new RequestError(s, m, c),
    parseClientRequest: clientRequest,
    validated: parse => parseRequest(parse, '题库请求无效。'),
    parseProposal, parsePaper, selectBankQuestions, bankProposalView, recordedReferences, questionSourceMaterialIds,
    intakeIdFor, inspectQuestion, storedQuestionView: storedIqdbQuestionView,
    enqueueVerification: (tx, version) => enqueueQuestionVerification(tx, version as never),
    foldingInputs: foldingInputsFromSnapshots,
    resolveEntity: (q, c) => resolveKnowledgeEntity(q, c as readonly ResolvableEntityInput[]),
    readAttemptEvidence: (tx, read, links, unavail) => readConceptAttemptEvidence(tx, read, links, unavail) as never,
    findUnexposedVariant: opts => findUnexposedVariantInPool(opts as never),
    ...(authoring?.pythonHost ? {
      deriveInfoGain: async slice => {
        const derived = await authoring.pythonHost!.derive('plan/information-gain@2', slice as Json);
        return derived.kind === 'failed' ? { kind: 'unavailable' as const, reason: derived.reason }
          : derived.outcome.kind === 'unknown' ? { kind: 'unavailable' as const, reason: derived.outcome.reason }
          : derived.outcome.value as never;
      },
    } : {}),
    recordProposalReceipt: (proposalId, input, compute, watermark) =>
      recordLocalRead(db, { ...host.scope, ownerKind: 'session', ownerId: proposalId, stepKey: 'plan', label: 'iqdb-proposal', input },
        compute, tx => assertDeletionWatermark(tx, watermark))
        .catch(e => Promise.reject(e instanceof Error && e.message === 'Workspace read receipt does not match the request'
          ? new RequestError(409, '这个请求标识已经用于另一份提案。') : e)),
    assertWatermark: (tx, wm) => assertDeletionWatermark(tx, wm),
    readWatermark: deletionWatermark,
    loadFlow: loadAuthorizedRecordFlowSnapshot,
    authoringWitnesses,
    snapshot: host.snapshot,
    lockedTx: host.lockedTx,
    readStorage: tx => host.read(tx, 'storage'),
    readTeaching: tx => host.read(tx, purpose),
    readStorageOrNull: (tx, id) => host.readOrNull(tx, 'storage', id, { mode: 'following' }),
    lockedTeachingCommand: run => host.lockedCommand(modules, hooks!, run as never, cross),
    ...(exec ? { execAuthorCommand: exec } : {}),
    issueBank,
    ...(authoring?.savePaper ? { savePaper: authoring.savePaper } : {}),
    runAuthorModelCall: async ({ requestId, mode, conceptId, sourceQuestionId, attemptId, count, format, issuePaper, signal, prepareWithMaySend }) => {
      const resolution = (await resolveAuthorizedProvider({ loadProvider: authoring?.loadProvider }))!;
      const prepared = await prepareWithMaySend(resolution.maySend);
      if (prepared.kind === 'pool') return prepared;
      const notionWitnesses = await preConfirmNotionDispatch(db, prepared.snapshots.values(), resolution.maySend, purpose).catch(rethrowEndpointError);
      const effectInput = { mode, ...(conceptId ? { conceptId } : {}), ...(sourceQuestionId ? { sourceQuestionId } : {}),
        ...(attemptId ? { attemptId } : {}), ...(count ? { count } : {}), ...(format ? { format } : {}),
        ...(issuePaper ? { issuePaper } : {}), provider: resolution.provider.model };
      const result = await runEndpointEffect(db, endpointEffectIdentity('iqdb-author', requestId, effectInput as Json),
        async (providerEffectId, checkDispatch) => {
          const failure: { current?: EndpointFailure } = {};
          const authored = await confirmedEndpointCall(db, checkDispatch, prepared.snapshots.values(), resolution.maySend,
            () => authorFn(prepared.context, {
              mode, ...(count !== undefined ? { count } : {}), ...(format === undefined ? {} : { format }),
              provider: resolution.provider, requestId: providerEffectId, verify: true,
              ...(signal ? { signal } : {}), ...(authoring?.pythonVerifier ? { pythonVerifier: authoring.pythonVerifier } : {}),
            }), failure, undefined, purpose, undefined, signal);
          if (!authored) {
            if (failure.current) return { failed: failure.current } as unknown as Json;
            throw new Error('出题模型未给出确定回执。');
          }
          return authored as unknown as Json;
        }, { ...(notionWitnesses.length ? { authorize: async tx => { await notionSendBasis(tx, notionWitnesses, resolution.maySend, undefined, purpose); } } : {}),
          ...(signal ? { signal } : {}) });
      return {
        kind: 'authored' as const, context: prepared.context, witnesses: prepared.witnesses, snapshots: prepared.snapshots,
        authored: finishEndpointResult<Awaited<ReturnType<typeof authorFn>>>(result) as never,
      };
    },
    buildAuthoredCommands: input => buildAuthoredQuestionCommands({ ...input, learner: host.scope.learner }).catch(rethrowEndpointError) as never,
  });
}
