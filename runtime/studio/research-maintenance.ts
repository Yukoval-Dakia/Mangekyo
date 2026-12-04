import { randomUUID } from 'node:crypto';
import { commandId, createAuthorizedFactReader, factId, isFactNotFound, listFactIds, stableId, type Db, type FactSnapshot, type Json, type JsonObject, type ReadTransaction } from '../../kernel/src/host-api.ts';
import { EffectIdentityMismatch, expireResearchAnalysis, readActiveEffectStatus, recordCompletedEffect, runEffect } from '../../kernel/src/work/effects.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { extractMaintenanceInputFromFlow, textbookMaintenanceTopics, type TextbookMaintenanceTarget } from '../../modules/plan/maintenance-policy.ts';
import { scanForegroundActive } from '../../modules/companion/living-mine-host.ts';
import { extractAttemptItemDurations, MAINTENANCE_CALL_LABEL, runKnowledgeMaintenanceHost, shouldSkipNeedsReview, skipMaintenance } from '../../modules/companion/maintenance-studio-host.ts';
import { buildAuthoredQuestionCommands } from '../../modules/content/question-authoring.ts';
import { buildQuestionMetaGardeningProposal, selectQuestionsForMetaGardening, type QuestionGardeningCandidate } from '../../modules/plan/question-meta-gardening.ts';
import { checkQuestionTeachingSources, parseAsset, questionPrompt, questionSolutionFields } from '../../modules/content/asset.ts';
import { parseKnowledgeEdge, verifyKnowledgeEdge } from '../../modules/content/knowledge-edge.ts';
import { parseQuestionMetaDraft, questionMetaDraftId, questionVerificationKey, questionVerificationType, readQuestionState } from '../../modules/content/question-state.ts';
import { buildAuthoredTextbookCommands, buildCompanionTextbookRevisionProposal } from '../../modules/content/textbook-authoring.ts';
import { textbookPageFrom, textbookPageType } from '../../modules/content/textbook-page.ts';
import { proposeKnowledgeMaintenanceWithAgent } from '../../executors/teaching/skills/maintenance-skill.ts';
import { authorTextbookWithModel } from '../../executors/teaching/skills/textbook-author-skill.ts';
import { gardenQuestionMetadataWithModel } from '../../executors/teaching/skills/question-meta-garden-skill.ts';
import { verifyAuthoredQuestionDraft } from '../../executors/teaching/skills/question-verifier-skill.ts';
import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import { compressChapterEmergencyCard, runRetroactiveReinterpretation } from '../../executors/teaching/skills/living-mine-skill.ts';
import { buildConceptAuthoringContext } from '../../modules/learner/authoring-context.ts';
import { goalType, studyGoal } from '../../modules/plan/goal-values.ts';
import { turnAllowsBackgroundUnderstanding } from '../../modules/activity/values.ts';
import { workbookAttemptType } from '../../modules/activity/workbook-values.ts';
import { researchPurpose } from '../../modules/companion/research.ts';
import { storageRead, studioHost } from './identity.ts';
import { readCurrentQuestionVerification } from './iqdb-verification.ts';
import { authoringWitnesses, loadAuthorizedRecordFlowSnapshot } from './record-flow.ts';
import { confirmedEndpointCall, resolveAuthorizedProvider, type EndpointFailure } from './endpoint-kit.ts';
import { currentResearchSettings, initialResearchSettings } from './research-sources.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { RequestError } from './sessions.ts';

type Deps = {
  content: LoadedModule; activity: LoadedModule; carePause: { paused: (tx: ReadTransaction, now?: number) => Promise<boolean> };
  loadProvider?: () => Promise<ProviderSettings>; agent?: typeof proposeKnowledgeMaintenanceWithAgent;
  verifyQuestion?: typeof verifyAuthoredQuestionDraft; gardenMeta?: typeof gardenQuestionMetadataWithModel;
  compressEmergencyCard?: typeof compressChapterEmergencyCard; reinterpretAttempts?: typeof runRetroactiveReinterpretation;
  authorTextbook?: typeof authorTextbookWithModel; silentGardening?: (at: Date) => Promise<unknown>;
  now?: () => Date; afterFactsChanged?: import('../../kernel/src/commands/contracts.ts').CommandHooks['onFactsChanged'] | undefined;
};

export function openKnowledgeMaintenance(db: Db, deps: Deps) {
  const host = studioHost(db), now = deps.now ?? (() => new Date());
  const agent = deps.agent ?? proposeKnowledgeMaintenanceWithAgent;
  const verifyQuestion = deps.verifyQuestion ?? verifyAuthoredQuestionDraft;
  const gardenMeta = deps.gardenMeta ?? gardenQuestionMetadataWithModel;
  const authorTextbook = deps.authorTextbook ?? authorTextbookWithModel;
  const modules = [deps.content, deps.activity], hooks = createStudioCommandHooks(deps.afterFactsChanged ? { afterFactsChanged: deps.afterFactsChanged } : {});
  const handle = host.boundHandler(modules, hooks);
  let inFlight = false, preparing: TextbookMaintenanceTarget | undefined, providerStamp: string | undefined;
  const resolve = (force: boolean) => resolveAuthorizedProvider({ task: 'background', background: !force, loadProvider: deps.loadProvider });
  const stamp = (resolution: Awaited<ReturnType<typeof resolve>>) => resolution && JSON.stringify([
    resolution.workspaceRevision, resolution.provider.activeProviderId, resolution.provider.baseUrl, resolution.provider.model,
  ]);
  const currentGoal = async (tx: ReadTransaction) => {
    const [id] = await listFactIds(tx, { types: [goalType], order: 'created_desc', limit: 1, includeRetracted: true });
    const fact = id && await storageRead(tx).fact(id, { mode: 'following' }).catch(() => undefined);
    const goal = fact && studyGoal(fact.value);
    return fact && goal && goal.status === 'active' && goal.text ? { id: fact.ref.id, rev: fact.ref.rev, text: goal.text } : undefined;
  };
  const live = async (tx: ReadTransaction, force: boolean, at: number, revision?: number) => {
    if (await deps.carePause.paused(tx, at)) throw new RequestError(409, '正在安心暂停。', 'care_paused');
    if (force) return;
    if (await scanForegroundActive(tx)) throw new RequestError(409, '正在为前台学习让路。', 'yielded_to_foreground');
    const settings = await currentResearchSettings(tx);
    if (settings?.enabled === false || (revision !== undefined && revision !== (settings?.revision ?? 0)))
      throw new RequestError(409, '后台设置已变更。', 'research_disabled');
  };
  const recheckFacts = async (tx: ReadTransaction, facts: Iterable<FactSnapshot>, maySend: (fact: FactSnapshot) => boolean) => {
    const read = createAuthorizedFactReader(tx, 'teaching', maySend);
    for (const original of facts) {
      const current = await read.fact(original.ref.id, { mode: 'following' });
      if (current.ref.rev !== original.ref.rev || current.accessEpoch !== original.accessEpoch)
        throw new RequestError(409, '学习依据已变更。', 'basis_stale');
      if (current.type === 'content.knowledgeEdge') await verifyKnowledgeEdge({ learner: tx.learner, read }, parseKnowledgeEdge(current.value));
      else await checkQuestionTeachingSources(read, { basis: [{ id: current.ref.id, rev: current.ref.rev, epoch: current.accessEpoch, type: current.type }] });
    }
  };

  const run = async (options: { force?: boolean; now?: () => Date } = {}) => {
    const clock = options.now ?? now;
    await host.tx(async tx => expireResearchAnalysis(tx, clock().getTime(), (await currentResearchSettings(tx))?.retentionDays ?? initialResearchSettings().retentionDays));
    await deps.silentGardening?.(clock());
    return runKnowledgeMaintenanceHost({
      learner: host.learner, snapshot: host.snapshot, handle,
      makeRunKey: (d, ms) => `${d}:${ms}:${randomUUID()}`,
      makeError: (s, m, c) => new RequestError(s, m, c),
      resolveProvider: async force => {
        const resolution = await resolve(force);
        providerStamp = stamp(resolution);
        return resolution ?? { skipReason: 'model_unavailable' };
      },
      carePaused: (tx, ms) => deps.carePause.paused(tx, ms),
      currentResearchSettings, currentGoal,
      shelfEmpty: async tx => !(await listFactIds(tx, { types: [textbookPageType], purpose: 'storage', limit: 1 })).length,
      backgroundGate: async (tx, fact, maySend, force) => {
        if (!force && (fact.type === 'activity.studyTurn' && !turnAllowsBackgroundUnderstanding(fact) ||
            fact.type === workbookAttemptType && !fact.purpose.includes(researchPurpose))) return false;
        const read = createAuthorizedFactReader(tx, 'teaching', maySend);
        if (fact.type === 'content.knowledgeEdge') await verifyKnowledgeEdge({ learner: tx.learner, read }, parseKnowledgeEdge(fact.value));
        await checkQuestionTeachingSources(read, {
          basis: [{ id: fact.ref.id, rev: fact.ref.rev, epoch: fact.accessEpoch, type: fact.type }],
        });
        return true;
      },
      loadFlow: loadAuthorizedRecordFlowSnapshot,
      extractFlowInput: extractMaintenanceInputFromFlow,
      collectGardenCandidates: async (tx, snapshots, teachingIds, readPurpose, teachingRead, force) => {
        const out: QuestionGardeningCandidate[] = [], readVer = readCurrentQuestionVerification(tx);
        for (const question of snapshots.values()) {
          if (question.type !== 'content.asset' || (force ? !teachingIds.has(question.ref.id) : !question.purpose.includes(readPurpose))) continue;
          try {
            const asset = parseAsset(question.value);
            if (asset.kind !== 'question' || !questionPrompt(asset).trim()) continue;
            const { state } = await readQuestionState(teachingRead as never, question.ref.id);
            if (state.restrictions.length > 0 || state.arithmeticPractice) continue;
            if (await shouldSkipNeedsReview(readVer as never, tx.learner, questionVerificationType,
                questionVerificationKey({ id: question.ref.id, rev: question.ref.rev, recheck: state.recheck }))) continue;
            const metadata = await teachingRead.fact(await questionMetaDraftId(question.ref), { mode: 'following' })
              .catch(err => (isFactNotFound(err) ? undefined : Promise.reject(err)));
            const metaDraft = metadata ? parseQuestionMetaDraft(metadata.value) : undefined;
            const durations = extractAttemptItemDurations(snapshots.values(), question.ref.id);
            out.push({ id: question.ref.id, rev: question.ref.rev, accessEpoch: question.accessEpoch, purpose: question.purpose,
              title: asset.title, prompt: questionPrompt(asset), ...(metaDraft ? { metaDraft, metaRev: metadata!.ref.rev } : {}),
              ...(durations.length ? { attemptDurationsMs: durations } : {}), ...questionSolutionFields(asset) });
          } catch { /* skip unreadable question */ }
        }
        return out;
      },
      selectForGardening: (c, force) => selectQuestionsForMetaGardening(c, { requireTeaching: force, limit: 2 }),
      runModelEffect: async ({ runKey, step, input, force, settingsRevision, readPurpose, snapshots, maySend, nowMs, invokeModel }) => {
        const authorize = async (tx: ReadTransaction) => {
          await live(tx, force, nowMs(), settingsRevision);
          if (providerStamp !== stamp(await resolve(force))) throw new RequestError(409, '模型接收方已变更。', 'provider_not_authorized');
          await recheckFacts(tx, snapshots.values(), maySend);
        };
        let value: Json | undefined;
        const failure: { current?: EndpointFailure } = {};
        try {
          const ownerId = force ? `maintenance:${runKey}` : `maintenance:idle:${Math.floor(nowMs() / 300_000)}`;
          const target = preparing;
          const status = target ? { expiresAtMs: Date.now() + 90_000, data: { ...target, title: '',
            witnesses: authoringWitnesses(snapshots, [...target.conceptIds, ...target.sourceIds]).map(({ id, rev, accessEpoch }) =>
              ({ id, rev: rev!, accessEpoch: accessEpoch! })) } } : undefined;
          const effect = await runEffect(db, { learner: host.learner, ownerKind: 'session', ownerId, stepKey: step, label: MAINTENANCE_CALL_LABEL, input, ...(status ? { status } : {}) }, async (id, checkDispatch) => {
            value = await confirmedEndpointCall(db, checkDispatch, snapshots.values(), maySend, () => invokeModel(id),
              failure, host.learner, readPurpose, authorize).catch(error => {
              failure.current = { status: 502, message: '后台模型调用未完成。', code: error.responseCode ?? error.code ?? 'model_failed' };
              return undefined;
            });
            return { completed: value !== undefined, code: failure.current?.code ?? null, recordedAtMs: nowMs() };
          }, authorize);
          if (effect.kind === 'done' && value !== undefined) return { outcome: 'ok', value };
        } catch (error) {
          if (error instanceof EffectIdentityMismatch) return undefined;
          failure.current ??= { status: 409, message: '学习依据或后台状态已变更。', code: error instanceof RequestError ? error.responseCode ?? 'basis_stale' : 'basis_stale' };
        }
        const code = failure.current?.code ?? 'effect_outcome_unknown';
        return { outcome: ['model_unavailable', 'provider_unavailable', 'provider_configuration'].includes(code) ? 'unavailable' : 'failed',
          code, message: failure.current?.message ?? '后台模型未给出确定回执。' };
      },
      invokeAgent: (ctx, provider, requestId) => agent(ctx, { provider, requestId }),
      verifyQuestion: (draft, provider, requestId) => verifyQuestion(draft, { provider, requestId }) as never,
      authorTextbookPage: async (creation, provider, requestId, snap) => {
        const conceptId = creation.conceptIds[0];
        const context = buildConceptAuthoringContext({ topic: creation.title, ...(conceptId ? { conceptId } : {}), mode: creation.mode }, snap);
        if (!context.hasSufficientBasis) return undefined;
        const authored = await authorTextbook(context, { mode: creation.mode, provider, requestId });
        const witnessIds = [...new Set([...creation.conceptIds, ...creation.target.sourceIds,
          ...context.witnessFactIds, ...context.sourceSnippets.map(source => source.id)])];
        return { draft: authored.draft as unknown as Json, witnesses: witnessIds };
      },
      buildTextbookCreationCommands: async ({ creation, draft, purpose, witnesses, snapshots }) =>
        (await buildAuthoredTextbookCommands({
          requestId: stableId('background-textbook', creation.dedupKey),
          draft: draft as never,
          purpose,
          context: {
            hasSufficientBasis: true,
            topic: creation.title,
            conceptIds: creation.conceptIds,
            ...(creation.conceptIds[0] ? { conceptId: creation.conceptIds[0] } : {}),
            witnesses: authoringWitnesses(snapshots, witnesses) as never,
          },
        })).commands,
      onTextbookStart: target => { preparing = target; },
      onTextbookEnd: () => { preparing = undefined; },
      publishTextbookCreation: (target, key, commands, snapshots, at) => host.lockedTx(async tx => {
        await live(tx, false, at);
        await recheckFacts(tx, snapshots.values(), () => true);
        const current = target.goalId ? await currentGoal(tx) : undefined;
        if (target.goalId && (current?.id !== target.goalId || current?.rev !== target.goalRevision)) return false;
        const day = new Date(at);
        day.setHours(0, 0, 0, 0);
        const label = 'background-textbook-created-v1';
        const goal = stableId('textbook-goal', target.goalId ?? target.conceptIds[0]!);
        const { rows } = await tx.query<{ goal: string }>(
          `SELECT result->>'goal' AS goal FROM effects WHERE learner_id=$1 AND label=$2 AND (result->>'at')::bigint >= $3`,
          [tx.learner, label, day.getTime()]);
        if (rows.length >= 3 || rows.some(entry => entry.goal === goal)) return false;
        const [create, ...edges] = commands;
        if (!create || create.type !== 'content.createTextbookPage') return false;
        const { page, ...input } = create.input as JsonObject;
        const id = commandId(stableId('knowledge-maintenance-tbc', key));
        const receipt = await host.boundHandler(modules, hooks, tx)({ actor: 'companion', purpose: 'teaching', type: create.type, id,
          input: { ...input, page: { ...page as JsonObject, updateSource: target.reason }, authoredEdges: edges.map(edge => edge.input) } });
        if (receipt.state !== 'done') return false;
        await tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
          ownerKind: 'session', ownerId: id, stepKey: 'create', label, input: {}, result: { goal, at },
        }));
        return true;
      }),
      updateTextbook: (snapshots, update, target) => host.lockedTx(async tx => {
        await live(tx, !target, clock().getTime());
        await recheckFacts(tx, snapshots.values(), () => true);
        const page = snapshots.get(update.pageId);
        if (!page || page.type !== textbookPageType) return;
        const protectedPage = !target || (await tx.query(`SELECT 1 FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND (author='learner' OR sticky) LIMIT 1`,
          [tx.learner, page.ref.id])).rowCount;
        const basisIds = target ? [...target.conceptIds, ...target.sourceIds] : update.basis.map(use => use.id).filter(id => id !== update.pageId);
        const proposal = await buildCompanionTextbookRevisionProposal(
          { id: page.ref.id, rev: page.ref.rev, ...textbookPageFrom(page) },
          { ...update, basis: authoringWitnesses(snapshots, basisIds) });
        const receipt = await host.boundHandler(modules, hooks, tx)({
          actor: 'companion', purpose: 'teaching', type: protectedPage ? proposal.type : 'content.reviseTextbookDraft',
          id: commandId(stableId('knowledge-maintenance-tb', proposal.key)),
          input: { ...proposal.input, ...(target ? { updateSource: target.reason } : {}) },
        });
        return receipt.state === 'done' || receipt.state === 'proposed' ? receipt.state : undefined;
      }),
      buildAuthoredQuestionCmds: async (snapshots, draft, verification, force) =>
        (await buildAuthoredQuestionCommands({ requestId: draft.dedupKey, mode: 'concept_gap', purpose: force ? 'teaching' : 'storage',
          drafts: [{ ...draft, conceptIds: [draft.conceptId], variantRationale: draft.rationale, verification: verification as never }],
          witnesses: authoringWitnesses(snapshots, [draft.conceptId]), conceptIds: [draft.conceptId] })).commands,
      runGardenStep: async (selected, snapshots, provider, modelCall, readPurpose) => {
        const candidate = selected.candidate, sourceAsset = parseAsset(snapshots.get(candidate.id)!.value);
        if (sourceAsset.kind !== 'question') return { proposed: false, inputTokens: 0, outputTokens: 0, durationMs: 0 };
        const sol = questionSolutionFields(sourceAsset);
        const key = stableId('knowledge-maintenance-garden', candidate.id, String(candidate.rev), String(candidate.metaRev ?? 0));
        const eff = await modelCall(`garden:${key}`, { questionId: candidate.id, rev: candidate.rev, metaRev: candidate.metaRev ?? 0 },
          requestId => gardenMeta({ questionId: candidate.id, title: candidate.title, prompt: candidate.prompt,
            ...(sol.answer ? { answer: sol.answer } : {}), ...(sol.rubric ? { explanation: sol.rubric } : {}),
            gaps: selected.gaps, lockedStickyFields: selected.lockedStickyFields,
            sourceRef: JSON.stringify({ v: 1, fact: { id: candidate.id, rev: candidate.rev, type: 'content.asset' }, anchor: { kind: 'block', blockId: 'prompt' } }) },
            { provider, requestId }) as Promise<Json>);
        if (eff?.outcome !== 'ok') return { proposed: false, inputTokens: 0, outputTokens: 0, durationMs: 0 };
        const suggestion = eff.value as Awaited<ReturnType<typeof gardenMeta>>;
        const prop = buildQuestionMetaGardeningProposal(candidate, suggestion.draft, ...(candidate.metaRev === undefined ? [] : [{ expectedMetaRev: candidate.metaRev }]));
        const res = prop ? await handle({ actor: 'companion', purpose: readPurpose, type: 'content.proposeQuestionMeta', id: commandId(stableId(key, prop.key)), input: prop.input }) : undefined;
        return { proposed: res?.state === 'proposed', inputTokens: suggestion.usage.inputTokens ?? 0, outputTokens: suggestion.usage.outputTokens ?? 0, durationMs: suggestion.usage.durationMs };
      },
      compressCard: (c, o) => (deps.compressEmergencyCard ?? compressChapterEmergencyCard)(c, { provider: (o as never), ...o } as never),
      reinterpretAttempts: (e, o) => (deps.reinterpretAttempts ?? runRetroactiveReinterpretation)(e, { provider: (o as never), ...o } as never),
      buildTextbookCommands: opts => buildAuthoredTextbookCommands(opts as never) as never,
      authoringWitnesses,
      recordCompleted: rec => host.tx(tx => tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, rec))),
    }, { force: options.force === true, now: clock });
  };

  return {
    run: (options?: Parameters<typeof run>[0]) => inFlight
      ? Promise.resolve(skipMaintenance('in_progress'))
      : ((inFlight = true), run(options).finally(() => { inFlight = false; preparing = providerStamp = undefined; })),
    shelf: (empty: boolean) => host.snapshot(async tx => {
      const enabled = (await currentResearchSettings(tx))?.enabled ?? true;
      const { snap, snapshots } = await loadAuthorizedRecordFlowSnapshot(tx, { purpose: 'teaching' });
      const flow = extractMaintenanceInputFromFlow(snap, { nowMs: now().getTime(), currentDate: '' });
      const goal = await currentGoal(tx), concepts = textbookMaintenanceTopics(flow, goal);
      const status = await readActiveEffectStatus(tx, MAINTENANCE_CALL_LABEL, Date.now()) as unknown as (TextbookMaintenanceTarget & { witnesses: ReturnType<typeof authoringWitnesses> }) | undefined;
      const current = status?.witnesses.every(witness => snapshots.get(witness.id)?.ref.rev === witness.rev && snapshots.get(witness.id)?.accessEpoch === witness.accessEpoch);
      const target = current ? status : undefined, title = target && snap.factsById.get(target.conceptIds[0]!) && concepts.find(concept => concept.id === target.conceptIds[0])?.title;
      const visible = enabled && title && (!target?.goalId || target.goalId === goal?.id && target.goalRevision === goal?.rev) && !await deps.carePause.paused(tx);
      return { enabled, hasLearningBasis: Boolean(goal || concepts.length || snap.factsById.size ||
          (await listFactIds(tx, { types: ['activity.textMaterial', 'capture.source'], purpose: 'storage', limit: 1 })).length),
        recommendedTopics: empty ? concepts.slice(0, 4).map(({ id, title }) => ({ id, title })) : [],
        preparing: visible ? { title, reason: target!.reason } : null };
    }),
  };
}
