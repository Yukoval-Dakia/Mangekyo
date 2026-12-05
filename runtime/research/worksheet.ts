import type { Db, FactSnapshot, ReadTransaction } from '../../kernel/src/host-api.ts';
import { createCommandHandler, createPropagationHooks, withLearnerLock } from '../../kernel/src/index.ts';
import { planReview, readEligibleReview, reviewDedupKey } from '../../modules/companion/worksheet-policy.ts';
import { generateResearchDraft } from '../../executors/teaching/skills/research-draft-skill.ts';
import { invokeBackgroundCompletion } from '../../executors/teaching/authoring-shared.ts';
import { learnerId, type FactId } from '../../kernel/src/declarations/ids.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { cancelWork, failWork, readReadyWork, type WorkRef, type WorkRequest } from '../../kernel/src/work/index.ts';
import {
  completeTodo, enqueueWork, readTodo, readLatestTodoUnavailable, rememberTodoUnavailable, type TodoSpec,
} from '../../kernel/src/work/todos.ts';
import type { FactRevisionBasis } from '../../kernel/src/declarations/fact-basis.ts';
import { isWorksheetProfile, researchPurpose, ResearchBasisChanged, publishWorksheet, worksheetDraft } from '../../modules/companion/research.ts';
import { researchReader, readWorksheet, reviewAccess, worksheetPublication, whenAvailable } from './research-sources.ts';
import { runEffect } from '../../kernel/src/work/effects.ts';
import { bindWorkPayload } from '../../kernel/src/work/payload.ts';
import { resolveAuthorizedProvider, runAuthorizedModelRoute } from '../host-core/endpoint-kit.ts';

export const modelReviewSpec = (tx: ReadTransaction, spec: Parameters<typeof planReview>[1]) =>
  planReview(reviewAccess(tx), spec);

export const eligibleBasis = (tx: ReadTransaction, spec: TodoSpec, settingsId: FactId) =>
  whenAvailable(() => readEligibleReview(reviewAccess(tx), spec, settingsId));

export async function worksheetView(tx: ReadTransaction, source: FactSnapshot | null, settingsRevision?: number) {
  const worksheet = (source && await readWorksheet(tx, source))?.worksheet ?? null;
  if (worksheet || !source?.purpose.includes(researchPurpose) || settingsRevision === undefined) return { worksheet };
  const reason = await readLatestTodoUnavailable(
    tx,
    reviewDedupKey({ id: source.ref.id, revision: source.ref.rev, accessEpoch: source.accessEpoch }),
    settingsRevision,
  );
  return { worksheet, ...(reason === 'model_unavailable' && { failure: reason }) };
}

const sameAttachmentBasis = (left: readonly FactRevisionBasis[], right: readonly FactRevisionBasis[]) => left.length === right.length
  && left.every((e, i) => e.id === right[i]?.id && e.rev === right[i]?.rev && e.epoch === right[i]?.epoch);

export async function executeWorksheet(
  db: Db,
  companion: LoadedModule,
  ref: WorkRef,
  todoId: FactId,
  settingsId: FactId,
  wake: WorkRequest,
  signal: AbortSignal,
  foregroundIdle: (tx: ReadTransaction) => Promise<boolean>,
) {
  const scope = { learner: learnerId(ref.learner) };
  const prepared = await withLearnerLock(db, scope, async tx => {
    if (!(await readReadyWork(tx, ref))) return null;
    const todo = await readTodo(tx, todoId);
    if (todo?.state !== 'dispatched') return null;
    // Source authorization must succeed before recording a failure for a missing live quote.
    const eligible = await whenAvailable(() => readEligibleReview(reviewAccess(tx), todo.spec, settingsId));
    if (!eligible) return null;
    const { attemptId, revision, accessEpoch } = eligible.basis.source;
    const publication = await worksheetPublication(tx, attemptId, revision, accessEpoch);
    if (!await bindWorkPayload(tx, ref, eligible.sourceIds, publication)) return null;
    return {
      todo,
      publication,
      basis: eligible.basis,
      evidence: eligible.evidence,
      retention: eligible.retention,
      sourceIds: eligible.sourceIds,
      attachmentBasis: eligible.attachmentBasis,
    } as const;
  });
  if (!prepared) {
    await cancelWork(db, ref);
    return true;
  }
  const profile = prepared.todo.spec.workerProfile;
  const { factId: id, commandId } = prepared.publication;
  const liveStill = async (tx: ReadTransaction) => {
    const current = await readTodo(tx, todoId);
    const live = current && await eligibleBasis(tx, current.spec, settingsId);
    return current && live && current.revision === prepared.todo.revision &&
      sameAttachmentBasis(live.attachmentBasis, prepared.attachmentBasis) ? current : null;
  };
  const check = async (tx: ReadTransaction) => {
    if (!await foregroundIdle(tx) || !await liveStill(tx) || !await readReadyWork(tx, ref)) {
      throw new ResearchBasisChanged('教研授权失效或需要让路。');
    }
  };
  const { todo, evidence, retention } = prepared;
  const unavailable = async () => {
    await failWork(db, ref, (tx, tick) => rememberTodoUnavailable(tx, tick, todoId, 'model_unavailable'));
    return true;
  };
  const isProfile = isWorksheetProfile(profile) || profile === 'deterministic_compute';
  if ((!evidence && !retention) || !isProfile || (retention && profile !== 'heavy_tutor_prep' && profile !== 'deterministic_compute')) {
    return unavailable();
  }
  const effectiveProfile = profile === 'question_author' ? profile : 'heavy_tutor_prep';
  const hasModel = !retention && profile !== 'deterministic_compute'
    ? await resolveAuthorizedProvider({ background: true, task: 'preparation' })
    : undefined;
  const call = (stage: string, instructions: string, input: string) => runAuthorizedModelRoute('preparation', async (resolution, audit) => {
    const authorize = async (tx: ReadTransaction) => {
      signal.throwIfAborted();
      await check(tx);
      await resolution.authorize?.();
      for (const sourceId of prepared.sourceIds) {
        const source = await researchReader(tx).fact(sourceId, { mode: 'following' });
        if ((!source.purpose.includes('teaching') && !source.purpose.includes('all')) || !resolution.maySend(source)) {
          throw new ResearchBasisChanged('教研来源未获教学授权。');
        }
      }
    };
    const route = audit(undefined);
    const effect = await runEffect(db, {
      learner: scope.learner,
      ownerKind: 'derivation',
      ownerId: prepared.basis.source.attemptId,
      stepKey: route.fallbackHop ? [todoId, stage, route.servedRouteId].join(':') : todoId + ':' + stage,
      label: 'research-worker-v1',
      input: { stage, instructions, input },
      payloadWork: ref,
    }, (providerEffectId, checkDispatch) => db.tx(scope, async tx => {
      await checkDispatch(tx);
      await authorize(tx);
      const response = invokeBackgroundCompletion(resolution.provider, [
        { role: 'system', content: instructions },
        { role: 'user', content: input },
      ], {
        requestId: providerEffectId,
        requestPrefix: 'research-worksheet',
        maxTokens: 1600,
        timeoutMs: 60_000,
        signal,
      });
      void response.catch(() => {});
      return { response };
    }).then(async ({ response }) => {
      const { content, ...usage } = await response;
      return { content, usage, servedModelAudit: audit(usage.reportedModel) };
    }), authorize);
    if (effect.kind !== 'done' || !effect.result) {
      throw new ResearchBasisChanged('教研模型未给出确定回执。');
    }
    if (typeof effect.result === 'string') return { result: effect.result };
    const saved = effect.result as { content?: unknown; usage?: { reportedModel?: string } };
    if (typeof saved.content !== 'string') throw new ResearchBasisChanged('教研模型未给出确定回执。');
    return { result: saved.content, ...(saved.usage?.reportedModel ? { servedModel: saved.usage.reportedModel } : {}) };
  }, { signal });
  let draft;
  try {
    draft = hasModel
      ? worksheetDraft(await generateResearchDraft(effectiveProfile, JSON.stringify({ source: evidence }), call))
      : {
          title: retention ? '独立后测复习单' : `第 ${evidence?.questionNumber ?? 1} 题复习单`,
          steps: ['遮住参考解答，独立重做一遍。', '对照原作与参考思路，标出最早出现偏差的步骤。', '换一道同类题，再检查这个步骤。'],
        };
  } catch (error) {
    if (error instanceof ResearchBasisChanged) return unavailable();
    throw error;
  }
  const propagation = createPropagationHooks([]);
  const publish = createCommandHandler(db, {
    modules: [companion],
    hooks: {
      async onFactsChanged(tx, tick, changes) {
        await propagation.onFactsChanged(tx, tick, changes);
        const current = await liveStill(tx);
        if (!current || !await foregroundIdle(tx) || !(await readReadyWork(tx, ref)) ||
            !await completeTodo(tx, tick, ref, current, id)) {
          throw new ResearchBasisChanged('工作单已失效。');
        }
        await enqueueWork(tx, tick, wake);
      },
    },
  });
  const receipt = await whenAvailable(() => publish({
    ...scope,
    actor: 'companion',
    purpose: researchPurpose,
    type: publishWorksheet,
    id: commandId,
    input: {
      id,
      todoId,
      basis: prepared.basis,
      draft,
      ...(prepared.attachmentBasis.length ? { attachmentBasis: prepared.attachmentBasis } : {}),
      references: todo.spec.refs.map(({ id: refId, revision, accessEpoch, anchor }) => ({
        id: refId,
        revision,
        accessEpoch,
        anchor: anchor!,
      })),
      method: hasModel ? 'local-agent' : 'deterministic-v1',
      questionNumber: evidence?.questionNumber ?? 1,
    },
  }));
  if (!receipt) await cancelWork(db, ref);
  return true;
}
