import { randomUUID } from 'node:crypto';
import { commandId, isFactNotFound, stableId, type Db, type FactSnapshot, type Json, type ReadTransaction } from '../../kernel/src/host-api.ts';
import { recordCompletedEffect } from '../../kernel/src/work/index.ts';
import { EffectBudgetExceeded, EffectIdentityMismatch, runEffect, type EffectBudget } from '../../kernel/src/work/effects.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { extractMaintenanceInputFromFlow } from '../../modules/companion/maintenance-policy.ts';
import { scanForegroundActive } from '../../modules/companion/living-mine-host.ts';
import {
  extractAttemptItemDurations,
  MAINTENANCE_CALL_LABEL,
  MAINTENANCE_LABEL,
  runKnowledgeMaintenanceHost,
  shouldSkipNeedsReview,
  skipMaintenance,
} from '../../modules/companion/maintenance-studio-host.ts';
import { buildAuthoredQuestionCommands } from '../../modules/content/question-authoring.ts';
import { buildQuestionMetaGardeningProposal, selectQuestionsForMetaGardening, type QuestionGardeningCandidate } from '../../modules/content/question-meta-gardening.ts';
import { parseAsset, questionPrompt, questionSolutionFields } from '../../modules/content/asset.ts';
import { parseQuestionMetaDraft, questionMetaDraftId, questionVerificationKey, questionVerificationType, readQuestionState } from '../../modules/content/question-state.ts';
import { buildAuthoredTextbookCommands, buildCompanionTextbookRevisionProposal } from '../../modules/content/textbook-authoring.ts';
import { textbookPageFrom, textbookPageType } from '../../modules/content/textbook-page.ts';
import { isLocalZeroCostProvider, proposeKnowledgeMaintenanceWithAgent } from '../../executors/teaching/background-llm.ts';
import { gardenQuestionMetadataWithModel } from '../../executors/teaching/question-meta-gardener.ts';
import { verifyAuthoredQuestionDraft } from '../../executors/teaching/question-verifier.ts';
import type { ProviderSettings } from '../../executors/teaching/provider-settings.ts';
import { compressChapterEmergencyCard, runRetroactiveReinterpretation } from '../../executors/teaching/living-mine-worker.ts';
import { turnAllowsBackgroundUnderstanding } from '../../modules/activity/values.ts';
import { independentlyAuthoredPaper, workbookAttemptType, workbookPaper, workbookPaperType } from '../../modules/activity/workbook-values.ts';
import { studioHost } from './identity.ts';
import { readCurrentQuestionVerification } from './iqdb-verification.ts';
import { authoringWitnesses, loadAuthorizedRecordFlowSnapshot } from './record-flow.ts';
import { confirmedEndpointCall, resolveAuthorizedProvider, type EndpointFailure } from './endpoint-kit.ts';
import { currentResearchSettings, independentScoutSource } from './research-sources.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { RequestError } from './sessions.ts';
import { loadSettings } from './settings.ts';

type Deps = {
  content: LoadedModule; activity: LoadedModule; carePause: { paused: (tx: ReadTransaction, now?: number) => Promise<boolean> };
  loadProvider?: () => Promise<ProviderSettings>; agent?: typeof proposeKnowledgeMaintenanceWithAgent;
  verifyQuestion?: typeof verifyAuthoredQuestionDraft; gardenMeta?: typeof gardenQuestionMetadataWithModel;
  compressEmergencyCard?: typeof compressChapterEmergencyCard; reinterpretAttempts?: typeof runRetroactiveReinterpretation;
  retentionDays?: number; now?: () => Date; afterFactsChanged?: import('../../kernel/src/commands/contracts.ts').CommandHooks['onFactsChanged'] | undefined;
};

async function backgroundGate(tx: ReadTransaction, fact: FactSnapshot): Promise<boolean> {
  if (fact.type === 'activity.studyTurn') return turnAllowsBackgroundUnderstanding(fact);
  if (fact.type === workbookAttemptType) return independentScoutSource(tx, fact);
  if (fact.type === workbookPaperType) {
    try { return independentlyAuthoredPaper(workbookPaper(fact.value)); } catch { return false; }
  }
  return true;
}

export function openKnowledgeMaintenance(db: Db, deps: Deps) {
  const host = studioHost(db), now = deps.now ?? (() => new Date());
  const agent = deps.agent ?? proposeKnowledgeMaintenanceWithAgent;
  const verifyQuestion = deps.verifyQuestion ?? verifyAuthoredQuestionDraft;
  const gardenMeta = deps.gardenMeta ?? gardenQuestionMetadataWithModel;
  const handle = host.boundHandler([deps.content, deps.activity],
    createStudioCommandHooks(deps.afterFactsChanged ? { afterFactsChanged: deps.afterFactsChanged } : {}));

  const run = (options: { force?: boolean; now?: () => Date } = {}) => runKnowledgeMaintenanceHost({
    learner: host.learner, snapshot: host.snapshot, handle,
    makeRunKey: (d, ms) => `${d}:${ms}:${randomUUID()}`,
    makeError: (s, m, c) => new RequestError(s, m, c),
    resolveProvider: async force => {
      const res = await resolveAuthorizedProvider({ background: !force, loadProvider: deps.loadProvider });
      if (res) return res;
      if (force) throw new RequestError(503, '尚未配置可用的 AI 模型，请先前往设置配置模型。', 'model_unavailable');
      const configured = deps.loadProvider ? false : await loadSettings().then(s => s.providers.some(p => p.id === s.activeProviderId && p.baseUrl.trim())).catch(() => false);
      return { skipReason: configured ? 'provider_not_authorized' : 'model_unavailable' };
    },
    isZeroCost: isLocalZeroCostProvider, activeProviderId: p => p.activeProviderId,
    carePaused: (tx, ms) => deps.carePause.paused(tx, ms),
    ...(deps.retentionDays !== undefined ? { retentionDays: deps.retentionDays } : {}),
    currentResearchSettings, backgroundGate, loadFlow: loadAuthorizedRecordFlowSnapshot,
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
    runPricedEffect: async ({ runKey, step, input, slots, force, readPurpose, snapshots, maySend, charge, nowMs, invokeModel }) => {
      const reserve = charge ? charge.maxPerCallMicros * slots : 0;
      const budget: EffectBudget | undefined = charge ? {
        route: charge.route, limitUsdMicros: charge.limitMicros, reserveUsdMicros: reserve,
        actualUsdMicros: r => (r && typeof r === 'object' && 'refund' in r ? 0 : reserve),
      } : undefined;
      const checkLive = async (tx: ReadTransaction) => {
        const t = nowMs();
        if (await deps.carePause.paused(tx, t)) throw new EffectBudgetExceeded('care_paused');
        if (!force && await scanForegroundActive(tx)) throw new EffectBudgetExceeded('yielded_to_foreground');
        if (!charge) return;
        const cur = await currentResearchSettings(tx);
        if (!cur?.enabled || cur.revision !== charge.settingsRevision || !cur.scoutBudget || cur.scoutBudget.route !== charge.route ||
            cur.scoutBudget.maxRetentionDays < (deps.retentionDays ?? Infinity) || cur.scoutBudget.expiresAtMs <= t) {
          throw new EffectBudgetExceeded('research_authorization_changed');
        }
      };
      const authorize = !force ? async (tx: ReadTransaction) => {
        await checkLive(tx);
        if (!charge) return;
        const { rows: [spent] } = await tx.query<{ settled: string; held: string }>(
          `SELECT COALESCE(sum(actual_usd_micros),0)::text AS settled, COALESCE(sum(reserved_usd_micros) FILTER (WHERE actual_usd_micros IS NULL),0)::text AS held
           FROM effects WHERE learner_id=$1 AND label IN ($2,$3) AND reserved_usd_micros IS NOT NULL`,
          [tx.learner, MAINTENANCE_CALL_LABEL, MAINTENANCE_LABEL]);
        if (BigInt(spent?.settled ?? 0) + BigInt(spent?.held ?? 0) + BigInt(reserve) > BigInt(charge.maintenanceLimitMicros)) {
          throw new EffectBudgetExceeded('maintenance_budget_exceeded');
        }
      } : undefined;
      const effect = await runEffect(db, { learner: host.learner, ownerKind: 'session', ownerId: `maintenance:${runKey}`, stepKey: step, label: MAINTENANCE_CALL_LABEL, input },
        async (effectId, checkDispatch) => {
          const failure: { current?: EndpointFailure } = {};
          let blocked = false;
          const value = await confirmedEndpointCall(db, checkDispatch, snapshots.values(), maySend, () => invokeModel(effectId),
            failure, host.learner, readPurpose, !force ? checkLive : undefined).catch((err: unknown) => {
            if (err instanceof EffectBudgetExceeded) {
              blocked = true;
              failure.current = { status: 409, message: err.message, code: err.message };
              return undefined;
            }
            const code = err instanceof RequestError && err.responseCode ? err.responseCode : err && typeof err === 'object' && 'code' in err && typeof err.code === 'string' ? err.code : 'model_failed';
            failure.current ??= { status: 502, message: err instanceof Error ? err.message : '后台模型调用失败。', code };
            return undefined;
          });
          if (value !== undefined) return { value } as unknown as Json;
          const hit = failure.current ?? { code: 'model_failed', message: '后台模型未给出确定回执。' };
          const refundable = blocked || hit.code === 'provider_configuration' || (slots === 1 && (hit.code === 'model_unavailable' || hit.code === 'provider_unavailable'));
          return (refundable ? { refund: hit } : { failure: hit }) as unknown as Json;
        }, authorize, undefined, budget).catch(e => (e instanceof EffectIdentityMismatch || e instanceof EffectBudgetExceeded ? undefined : Promise.reject(e)));
      if (!effect || effect.kind !== 'done') return undefined;
      const out = effect.result as { value?: Json; refund?: { code: string; message: string }; failure?: { code: string; message: string } };
      return out.refund ? { outcome: 'refunded', ...out.refund } : out.failure ? { outcome: 'failed', ...out.failure } : { outcome: 'ok', value: out.value as Json };
    },
    invokeAgent: (ctx, provider, requestId) => agent(ctx, { provider, requestId }),
    verifyQuestion: (draft, provider, requestId) => verifyQuestion(draft, { provider, requestId }) as never,
    buildTextbookRevisionProposal: async (snapshots, update) => {
      const pageSnap = snapshots.get(update.pageId);
      if (pageSnap?.type !== textbookPageType) return undefined;
      const prop = await buildCompanionTextbookRevisionProposal(
        { id: pageSnap.ref.id, rev: pageSnap.ref.rev, ...textbookPageFrom(pageSnap) },
        { ...update, basis: authoringWitnesses(snapshots, update.basis.map(u => u.id).filter(id => id !== update.pageId)) });
      return { type: prop.type, key: prop.key, input: prop.input as Json };
    },
    buildAuthoredQuestionCmds: async (snapshots, draft, verification, force) =>
      (await buildAuthoredQuestionCommands({ requestId: draft.dedupKey, mode: 'concept_gap', purpose: force ? 'teaching' : 'storage',
        drafts: [{ ...draft, conceptIds: [draft.conceptId], variantRationale: draft.rationale, verification: verification as never }],
        witnesses: authoringWitnesses(snapshots, [draft.conceptId]), conceptIds: [draft.conceptId] })).commands,
    runGardenStep: async (selected, snapshots, provider, pricedCall, readPurpose) => {
      const candidate = selected.candidate, sourceAsset = parseAsset(snapshots.get(candidate.id)!.value);
      if (sourceAsset.kind !== 'question') return { proposed: false, inputTokens: 0, outputTokens: 0, durationMs: 0 };
      const sol = questionSolutionFields(sourceAsset);
      const key = stableId('knowledge-maintenance-garden', candidate.id, String(candidate.rev), String(candidate.metaRev ?? 0));
      const eff = await pricedCall(`garden:${key}`, { questionId: candidate.id, rev: candidate.rev, metaRev: candidate.metaRev ?? 0 },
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
  }, { force: options.force === true, now: options.now ?? now });

  let inFlight = false;
  return {
    run: (options?: Parameters<typeof run>[0]) => inFlight
      ? Promise.resolve(skipMaintenance('in_progress'))
      : ((inFlight = true), run(options).finally(() => { inFlight = false; })),
  };
}
