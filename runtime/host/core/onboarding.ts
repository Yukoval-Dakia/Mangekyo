import { randomUUID } from 'node:crypto';
import {
  commandId, listFactIds, listFactsStatus, listLiveFactRows, patchEffectResult,
  readEffectReceipt, readFactRevHistory, recordCompletedEffect, stableId,
  type CommandHooks, type Db, type DurableJobHandler,
  type FactId, type Json, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { effortForTask } from '@mangekyo/executor-llm-transport/routing';
import { isLocalZeroCostProvider } from '@mangekyo/teaching/authoring-shared';
import {
  buildManualOnboardingPlan, parseOnboardingInput, runOnboardingSkill,
} from '@mangekyo/teaching/skills/onboarding-skill';
import { researchSettingsType } from '@mangekyo/module-companion/views/research';
import { learnerPreferenceType } from '@mangekyo/module-learner/views/understanding';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import goal from '@mangekyo/module-plan/facts/goal';
import rule from '@mangekyo/module-plan/facts/rule';
import { createStudioCommandHooks } from './command-hooks.ts';
import { authoringTransport, clientRequest, RequestError } from './endpoint-kit.ts';
import { parseRequest, purpose, studioHost } from './identity.ts';
import { loadSettings, syncWorkspaceRouteAuthorization, type ProviderSettings } from './settings.ts';
import { prepareWorkspace, type ManifestEntry, type OnboardingModules } from './onboarding-workspace.ts';

type Options = {
  hooks?: CommandHooks;
  loadProvider?: () => Promise<ProviderSettings>;
  now?: () => Date;
  authorizeModel?: () => Promise<void>;
};

const undoOnboardingCommand = 'plan.undoOnboardingWorkspace';
const unavailableMessage = '请先在设置里连接一个可用的 AI 模型。';
const retryMessage = '暂时没能准备好学习计划。可以再试一次。';
const undoKey = (undoToken: string) => ({
  ownerKind: 'session' as const, ownerId: `onboarding:${undoToken}`, stepKey: 'onboarding-undo', label: 'onboarding-undo',
});

type OnboardingResult = {
  applied: { goalId: FactId; disciplineCount: number; conceptCount: number; questionCount: number };
  undoToken: string; expiresAtMs: number; honestyNote: string;
  links: { today: string; graph: string; bank: string };
};

async function completedSetup(tx: ReadTransaction, undoToken: string) {
  const receipt = await readEffectReceipt(tx, undoKey(undoToken));
  return (receipt?.result as { setup?: OnboardingResult } | undefined)?.setup;
}

async function undoItems(tx: ReadTransaction, manifest: ManifestEntry[]) {
  const items: { id: FactId; expectedRev: number; data?: Json; purpose?: readonly string[]; sticky?: boolean }[] = [];
  const states = await listFactsStatus(tx, manifest.map(entry => entry.factId));
  const byId = new Map(states.map(row => [row.id, row]));
  for (const entry of manifest.toReversed()) {
    const current = byId.get(entry.factId);
    if (!current) continue;
    const { id, currentRev: expectedRev, retractedRev } = current;
    if (entry.priorRev === 0 || entry.priorRetracted) {
      if (retractedRev === null) items.push({ id, expectedRev });
      continue;
    }
    const [revision] = await readFactRevHistory(tx, { factIds: [id], rev: entry.priorRev });
    if (revision && revision.sticky !== null)
      items.push({ id, expectedRev, data: (revision.data ?? null) as Json, purpose: revision.purpose, sticky: revision.sticky });
  }
  return items;
}

const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
const day = (now: Date, tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(now);

const hasConfiguredModel = (p: ProviderSettings | undefined) =>
  Boolean(
    p?.baseUrl &&
      (p.apiKey.trim() ||
        (isLocalZeroCostProvider(p) &&
          !(
            p.activeProviderId === 'default' &&
            p.baseUrl === 'http://127.0.0.1:3425/v1' &&
            !process.env.MANGEKYO_LLM_BASE_URL &&
            p.providers.some(i => i.id === 'default' && !i.credentialRevision)
          ))),
  );

function setupReceipt(requestId: string, usage: NonNullable<Awaited<ReturnType<typeof runOnboardingSkill>>['usage']>) {
  const ownerId = `onboarding:${requestId}`;
  return {
    ownerKind: 'session' as const, ownerId, stepKey: 'onboarding-setup', label: 'onboarding-setup',
    input: { requestId, mode: 'llm' }, providerEffectId: ownerId,
    result: {
      model: usage.model, durationMs: usage.durationMs, route: 'onboarding-setup',
      ...(usage.reportedModel ? { reportedModel: usage.reportedModel } : {}),
      ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
      ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
    },
  };
}

export function openOnboarding(
  db: Db,
  modules: OnboardingModules,
  options: Options = {},
) {
  const host = studioHost(db);
  const hooks = options.hooks ?? createStudioCommandHooks();
  const moduleList = [modules.plan, modules.content, modules.companion, ...(modules.learner ? [modules.learner] : [])];
  const onboardingUndoFacts = [
    assetType, 'content.knowledgeName', 'content.knowledgeEdge', 'content.disciplineContext',
    'content.questionMetaDraft', 'content.questionState', learnerPreferenceType, researchSettingsType,
  ];
  const onboardingUndoWrites = { [undoOnboardingCommand]: { retract: onboardingUndoFacts, restore: onboardingUndoFacts } };
  const loadProvider = options.loadProvider ?? (() => loadSettings('onboarding'));
  const now = options.now ?? (() => new Date());
  const authorize =
    options.authorizeModel ??
    (async () => {
      const [onboardProvider, defaultProvider] = await Promise.all([
        loadProvider().catch(() => undefined),
        loadSettings().catch(() => undefined),
      ]);
      if (hasConfiguredModel(onboardProvider)) await syncWorkspaceRouteAuthorization(onboardProvider!);
      if (hasConfiguredModel(defaultProvider) && defaultProvider?.activeProviderId !== onboardProvider?.activeProviderId) {
        await syncWorkspaceRouteAuthorization(defaultProvider!);
      }
    });

  const prepare = async (raw: Record<string, unknown>, autoRequested = false) => {
    const tz = zone();
    const input = parseRequest(() => parseOnboardingInput(raw, day(now(), tz), tz), '请检查初次设置的内容。');
    const provider = await loadProvider().catch(() => undefined);
    const configured = hasConfiguredModel(provider);
    const automatic = autoRequested || input.mode === 'auto';
    if (input.mode === 'llm' && !automatic && !configured)
      throw new RequestError(503, unavailableMessage, 'model_unavailable');
    const mode: 'llm' | 'offline_manual' = input.mode === 'offline_manual' || !configured ? 'offline_manual' : 'llm';
    const requestId = raw.requestId === undefined ? `onboard-${randomUUID()}` : clientRequest(raw.requestId);
    return { input: { ...input, mode }, automatic, provider, requestId };
  };

  return {
    status: async () => {
      const [counts, provider] = await Promise.all([
        host.snapshot(async tx => {
          const [assets, goals, examIds, memoryIds] = await Promise.all([
            listLiveFactRows(tx, { types: [assetType], purpose: 'storage', order: 'id' }),
            listLiveFactRows(tx, { types: [goal.type], purpose: 'storage', order: 'changed_desc' }),
            listFactIds(tx, { types: [rule.type], purpose: 'storage', jsonField: ['kind', 'exam'] }),
            listFactIds(tx, { types: [learnerPreferenceType, 'companion.claim'], purpose, limit: 500 }),
          ]);
          const byKind = { discipline: 0, concept: 0, question: 0 };
          for (const { data: value } of assets) {
            const k = (value as { kind?: unknown } | null)?.kind;
            if (k === 'discipline' || k === 'concept' || k === 'question') byKind[k] += 1;
          }
          const goalText = (goals[0]?.data as { text?: unknown } | null)?.text;
          return {
            goals: goals.length,
            memories: memoryIds.length,
            disciplines: byKind.discipline,
            concepts: byKind.concept,
            questions: byKind.question,
            goalText: typeof goalText === 'string' ? goalText : '',
            upcomingExamCount: examIds.length,
          };
        }),
        loadProvider().catch(() => undefined),
      ]);
      const tz = zone();
      const completed = counts.disciplines > 0 || counts.concepts > 0;
      return {
        needsOnboarding: !completed,
        completed,
        hasGoal: counts.goals > 0,
        hasDisciplines: counts.disciplines > 0,
        hasConcepts: counts.concepts > 0,
        hasQuestions: counts.questions > 0,
        hasMemory: counts.memories > 0,
        hasModel: hasConfiguredModel(provider),
        currentDate: day(now(), tz),
        timeZone: tz,
        goalText: counts.goalText,
        disciplineCount: counts.disciplines,
        conceptCount: counts.concepts,
        questionCount: counts.questions,
        upcomingExamCount: counts.upcomingExamCount,
        counts,
      };
    },
    durableHandler: (): DurableJobHandler => ({
      prepare: async raw => {
        const { input, automatic, requestId } = await prepare(raw);
        return { requestId, input: { ...input, automatic, requestId } };
      },
      async run(ctx) {
        const reportStage = async (stage: string, label: string, status: 'active' | 'done' = 'active') => {
          await ctx.setStage(stage);
          await ctx.emit('stage', { stage, label, status });
        };
        const { input, automatic, provider, requestId } = await prepare(ctx.input, ctx.input.automatic === true);
        const undoToken = `undo-ob-${requestId}`;
        let result = await host.snapshot(tx => completedSetup(tx, undoToken));
        if (!result) {
          await reportStage('parsing_profile', '正在识别选科、考试日期与每周休整约定');
          const effort = provider?.routeEfforts?.onboarding;
          const onboardingProvider = provider
            ? { ...provider, reasoningEffort: effortForTask('onboarding', effort ?? provider.reasoningEffort, effort !== undefined) }
            : undefined;
          const { plan, usage } =
            input.mode === 'offline_manual'
              ? { plan: buildManualOnboardingPlan(input), usage: undefined }
              : await runOnboardingSkill(input, {
                  provider: onboardingProvider!, signal: ctx.signal, requestId, allowSearch: false, transport: authoringTransport,
                  onStage: (stage, label) => reportStage(stage, label),
                });
          await reportStage('writing_workspace', '正在准备学习档案与起步题');
          result = await host.lockedTx(async tx => {
            const saved = await completedSetup(tx, undoToken);
            if (saved) return saved;
            ctx.signal.throwIfAborted();
            const { commands, prior, goalId, conceptCount } = await prepareWorkspace(host, tx, modules, requestId, plan, automatic);
            const send = host.boundHandler(moduleList, hooks, tx);
            const manifest: ManifestEntry[] = [];
            const seen = new Set<FactId>();
            for (const { command, factType } of commands) {
              ctx.signal.throwIfAborted();
              const receipt = await send(command);
              if (receipt.state !== 'done') throw new Error('Onboarding command did not complete');
              for (const { id, rev } of receipt.wrote) {
                if (seen.has(id)) continue;
                seen.add(id);
                const primary = id === command.input.id;
                manifest.push(prior.get(id) ?? {
                  factId: id, type: primary ? factType : `${factType}:side`, priorRev: primary ? 0 : rev - 1,
                });
              }
            }
            const expiresAtMs = now().getTime() + 10_000;
            const setup: OnboardingResult = {
              applied: { goalId, disciplineCount: plan.disciplines.length, conceptCount, questionCount: plan.starterQuestions.length },
              undoToken, expiresAtMs, honestyNote: plan.honestyNote,
              links: { today: '/today', graph: '/materials?tab=graph', bank: '/materials?tab=bank' },
            };
            ctx.signal.throwIfAborted();
            await tx.withLearnerWrite(async tick => {
              if (usage) await recordCompletedEffect(tx, tick, setupReceipt(requestId, usage));
              await recordCompletedEffect(tx, tick, {
                ...undoKey(undoToken), input: { requestId, undoToken, expiresAtMs },
                result: { manifest, undoneAtMs: null, expiresAtMs, setup },
              });
            });
            return setup;
          });
        }
        if (!automatic || input.mode === 'llm') {
          await reportStage('authorizing_model', '正在同步模型授权并准备首日计划');
          await authorize().catch(() => {});
        }
        await reportStage('done', '第一天的学习计划准备好了', 'done');
        return result;
      },
      classifyError: (err, stage) => {
        const unavailable = err instanceof RequestError && err.responseCode === 'model_unavailable';
        return {
          code: unavailable ? 'model_unavailable' : 'model_failed',
          status: err instanceof RequestError ? err.status : 502,
          message: unavailable ? unavailableMessage : retryMessage,
          ...(stage ? { stage } : {}),
          ...(unavailable && { next: 'settings' }),
        };
      },
    }),
    undo: async (raw: Record<string, unknown>) => {
      const undoToken = typeof raw.undoToken === 'string' ? raw.undoToken.trim() : '';
      if (!undoToken) throw new RequestError(400, '请选择要撤回的改动。');
      const ownerId = `onboarding:${undoToken}`;
      return host.lockedTx(async tx => {
        const row = await readEffectReceipt(tx, undoKey(undoToken));
        const result = row?.result as { manifest: ManifestEntry[]; undoneAtMs: number | null; expiresAtMs?: number } | undefined;
        if (!result) throw new RequestError(404, '未找到可撤回的初始化记录。');
        const receipt = { ok: true, status: 'undone', revertedCount: result.manifest.length } as const;
        if (result.undoneAtMs !== null) return receipt;
        if (result.expiresAtMs !== undefined && now().getTime() > Number(result.expiresAtMs))
          throw new RequestError(409, '撤回时限（10 秒）已过，请在图谱或「我」页面中调整。', 'undo_expired');
        const undoCmdId = commandId(stableId('ob-undo', undoToken));
        const items = await undoItems(tx, result.manifest);
        if (items.length) {
          const handle = host.commandHandler(moduleList, hooks, tx, { crossModuleWrites: onboardingUndoWrites });
          await host.runCommand(handle, {
            actor: 'learner', purpose: 'storage', type: undoOnboardingCommand, id: undoCmdId, input: { items },
          });
        }
        await patchEffectResult(tx, { ownerKind: 'session', ownerId, stepKey: 'onboarding-undo' }, { undoneAtMs: now().getTime() });
        return receipt;
      });
    },
  };
}
