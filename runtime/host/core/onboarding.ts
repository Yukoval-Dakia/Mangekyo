import { onboardingUndoKey, undoOnboarding } from './decisions.ts';
import { randomUUID } from 'node:crypto';
import {
  countCatalogSubkinds, createSseWriter, listFactIds, listFactsStatus, listLiveFactRows, listObjectCatalogHeads,
  commandId, factId, readEffectReceipt, readFactRevHistory, recordCompletedEffect, stableId,
  type CommandHooks, type Db, type DurableJobHandler,
  type FactId, type Json, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { effortForTask } from '@mangekyo/executor-llm-transport/routing';
import type { CompletionTransport } from '@mangekyo/executor-llm-transport';
import { isLocalZeroCostProvider } from '@mangekyo/teaching/authoring-shared';
import {
  buildManualOnboardingPlan, manualDisciplines, onboardingSubjects, parseOnboardingInput, parseOnboardingInterviewInput,
  runOnboardingInterview, runOnboardingSkill, type OnboardingInterviewOutput,
} from '@mangekyo/teaching/skills/onboarding-skill';
import { researchSettingsType } from '@mangekyo/module-companion/views/research';
import { learnerPreferenceType } from '@mangekyo/module-learner/views/understanding';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import goal from '@mangekyo/module-plan/facts/goal';
import rule from '@mangekyo/module-plan/facts/rule';
import { examClock } from '@mangekyo/module-plan/views/campaign-and-micro';
import { readCarePauseStatus } from './care-pause.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import type { RoutePack } from './context.ts';
import { authoringTransport, clientRequest, readJsonBody, RequestError } from './endpoint-kit.ts';
import { parseRequest, purpose, studioHost } from './identity.ts';
import {
  loadSettings, readWorkspaceAccess, syncWorkspaceRouteAuthorization, workspaceGrantRevision,
  type ProviderSettings,
} from './settings.ts';
import { disciplineInput, prepareWorkspace, type ManifestEntry, type OnboardingModules } from './onboarding-workspace.ts';

type Options = {
  hooks?: CommandHooks;
  loadProvider?: () => Promise<ProviderSettings>;
  now?: () => Date;
  authorizeModel?: () => Promise<void>;
  transport?: CompletionTransport;
};

const undoOnboardingCommand = 'plan.undoOnboardingWorkspace';
const unavailableMessage = '请先在设置里连接一个可用的 AI 模型。';
const unauthorizedMessage = '此模型尚未获准访问学习记录，请先在设置中授权。';
const retryMessage = '暂时没能准备好学习计划。可以再试一次。';
const interviewRetryMessage = '教研团暂时没能回复，可以再试一次。';
const EXISTING_RECORD_FACT_TYPES = [
  learnerPreferenceType, 'companion.claim', rule.type,
  'activity.material', 'capture.source', 'activity.studyTurn', 'activity.workspaceEntry',
] as const;
type OnboardingResult = {
  applied: {
    goalId: FactId; disciplineCount: number; conceptCount: number; questionCount: number;
    subjects: string[]; awaitingQuestions: string[];
  };
  undoToken: string; expiresAtMs: number; honestyNote: string;
  links: { today: string; graph: string; bank: string };
};

async function completedSetup(tx: ReadTransaction, undoToken: string) {
  const receipt = await readEffectReceipt(tx, onboardingUndoKey(undoToken));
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
function resolveTimeZone(raw: unknown): string {
  if (typeof raw === 'string') {
    const candidate = raw.trim();
    if (candidate.length > 0 && candidate.length <= 64) {
      try {
        new Intl.DateTimeFormat('en-CA', { timeZone: candidate }).format(new Date());
        return candidate;
      } catch {
        // Ignore invalid timezone strings and fall back to host timezone.
      }
    }
  }
  return zone();
}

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

async function subjectTitles(tx: ReadTransaction) {
  const rows = await listLiveFactRows(tx, {
    types: [assetType], purpose: 'storage', jsonField: ['kind', 'discipline'],
  });
  return rows.flatMap(({ data }) => {
    const title = (data as { title?: unknown }).title;
    return typeof title === 'string' ? [title] : [];
  });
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
  const transport = options.transport ?? authoringTransport;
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
    const tz = resolveTimeZone(raw.timeZone);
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
    interview: async (
      raw: Record<string, unknown>,
      opts?: {
        signal?: AbortSignal;
        onBeforeRun?: () => void | Promise<void>;
        onStage?: (stage: string, label: string) => void | Promise<void>;
        onDelta?: (delta: string) => void | Promise<void>;
      },
    ): Promise<OnboardingInterviewOutput> => {
      const tz = resolveTimeZone(raw.timeZone);
      const currentDate = day(now(), tz);
      const baseInput = parseRequest(
        () => parseOnboardingInterviewInput(raw, currentDate, tz),
        '请检查建档对话内容。',
      );
      const requestId = raw.requestId === undefined ? `onboard-iv-${randomUUID()}` : clientRequest(raw.requestId);
      const provider = await loadProvider().catch(() => undefined);
      if (!hasConfiguredModel(provider)) throw new RequestError(503, unavailableMessage, 'model_unavailable');
      const access = await readWorkspaceAccess().catch(() => undefined);
      if (!access) throw new RequestError(403, unauthorizedMessage, 'provider_not_authorized');
      const active = provider!.providers.find(p => p.id === provider!.activeProviderId);
      const storedRoute = access.routes[provider!.activeProviderId];
      const authorized = Boolean(active && workspaceGrantRevision(access.routes, active));
      if (!authorized && storedRoute !== undefined) {
        throw new RequestError(403, unauthorizedMessage, 'provider_not_authorized');
      }
      const existing = await host.snapshot(async tx => {
        if (authorized) {
          const carePause = await readCarePauseStatus(tx, now().getTime());
          if (carePause.active) return {};
          const [byKind, goalHeads] = await Promise.all([
            countCatalogSubkinds(tx, assetType, ['discipline', 'concept'], 'storage'),
            listObjectCatalogHeads(tx, { types: [goal.type], purpose: 'storage', order: 'changed_desc' }),
          ]);
          const latestGoal = goalHeads[0]
            ? (await listLiveFactRows(tx, { ids: [goalHeads[0].id], purpose: 'storage' }))[0]
            : undefined;
          const goalText = (latestGoal?.data as { text?: unknown } | null)?.text;
          return {
            ...(typeof goalText === 'string' && goalText.trim() ? { existingGoal: goalText.trim() } : {}),
            ...(byKind.discipline ? { existingDisciplineCount: byKind.discipline } : {}),
            ...(byKind.concept ? { existingConceptCount: byKind.concept } : {}),
          };
        }
        const [byKind, goalHeads, extraIds] = await Promise.all([
          countCatalogSubkinds(tx, assetType, ['discipline', 'concept', 'question'], 'storage'),
          listObjectCatalogHeads(tx, { types: [goal.type], purpose: 'storage', order: 'changed_desc' }),
          listFactIds(tx, { types: [...EXISTING_RECORD_FACT_TYPES], purpose: 'storage', limit: 1 }),
        ]);
        const hasRecords = goalHeads.length > 0
          || extraIds.length > 0
          || (byKind.discipline ?? 0) > 0
          || (byKind.concept ?? 0) > 0
          || (byKind.question ?? 0) > 0;
        if (hasRecords) throw new RequestError(403, unauthorizedMessage, 'provider_not_authorized');
        return {};
      });
      const input = Object.keys(existing).length
        ? parseRequest(() => parseOnboardingInterviewInput(raw, currentDate, tz, existing), '请检查建档对话内容。')
        : baseInput;
      const effort = provider!.routeEfforts?.onboarding;
      const onboardingProvider = {
        ...provider!,
        reasoningEffort: effortForTask('onboarding', effort ?? provider!.reasoningEffort, effort !== undefined),
      };
      await opts?.onBeforeRun?.();
      try {
        const { result } = await runOnboardingInterview(input, {
          provider: onboardingProvider,
          allowSearch: provider!.allowSearch === true,
          ...(provider!.exaApiKey ? { exaApiKey: provider!.exaApiKey } : {}),
          transport,
          requestId,
          ...(opts?.signal ? { signal: opts.signal } : {}),
          ...(opts?.onStage ? { onStage: opts.onStage } : {}),
          ...(opts?.onDelta ? { onDelta: opts.onDelta } : {}),
        });
        return result;
      } catch (error) {
        if (opts?.signal?.aborted) throw error;
        if (error instanceof RequestError) throw error;
        throw new RequestError(502, interviewRetryMessage, 'model_failed');
      }
    },
    addSubjects: async (raw: Record<string, unknown>) => {
      const requestId = clientRequest(raw.requestId);
      const subjects = parseRequest(() => onboardingSubjects(raw.subjects), '请核对学科名称和数量。');
      if (!subjects.length || raw.confirmed !== true || typeof raw.deletionWatermark !== 'string')
        throw new RequestError(400, '请确认要补充的学科。');
      const deletionWatermark = raw.deletionWatermark;
      return host.lockedTx(async tx => {
        const existing = new Set((await subjectTitles(tx)).map(title => title.normalize('NFKC').trim().toLowerCase()));
        const send = host.boundHandler(moduleList, hooks, tx);
        for (const d of manualDisciplines(subjects)) {
          const key = d.title.normalize('NFKC').trim().toLowerCase();
          if (existing.has(key)) continue;
          const receipt = await send({
            purpose, type: 'content.saveDisciplineContext', deletionWatermark,
            id: commandId(stableId('add-subject', requestId, key)),
            input: disciplineInput(factId(stableId('extra-subject', requestId, key)), d),
          });
          if (receipt.state !== 'done') throw new RequestError(409, '学科尚未保存，请重新核对。');
          existing.add(key);
        }
        return { subjects: await subjectTitles(tx) };
      });
    },
    status: async () => {
      const tz = zone();
      const currentDate = day(now(), tz);
      const [counts, provider] = await Promise.all([
        host.snapshot(async tx => {
          const [byKind, goalHeads, exams, memoryIds, subjects] = await Promise.all([
            countCatalogSubkinds(tx, assetType, ['discipline', 'concept', 'question'], 'storage'),
            listObjectCatalogHeads(tx, { types: [goal.type], purpose: 'storage', order: 'changed_desc' }),
            listLiveFactRows(tx, { types: [rule.type], purpose: 'storage', jsonField: ['kind', 'exam'] }),
            listFactIds(tx, { types: [learnerPreferenceType, 'companion.claim'], purpose, limit: 500 }),
            subjectTitles(tx),
          ]);
          const latestGoal = goalHeads[0]
            ? (await listLiveFactRows(tx, { ids: [goalHeads[0].id], purpose: 'storage' }))[0]
            : undefined;
          const goalText = (latestGoal?.data as { text?: unknown } | null)?.text;
          return {
            goals: goalHeads.length,
            memories: memoryIds.length,
            disciplines: byKind.discipline ?? 0,
            concepts: byKind.concept ?? 0,
            questions: byKind.question ?? 0,
            goalText: typeof goalText === 'string' ? goalText : '',
            subjects,
            upcomingExamCount: exams.filter(({ data }) => {
              const exam = rule.schema.parse(data);
              return exam.kind === 'exam' && examClock([exam], currentDate).upcoming !== undefined;
            }).length,
          };
        }),
        loadProvider().catch(() => undefined),
      ]);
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
        currentDate,
        subjects: counts.subjects,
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
                  provider: onboardingProvider!,
                  signal: ctx.signal,
                  requestId,
                  allowSearch: provider?.allowSearch === true,
                  ...(provider?.exaApiKey ? { exaApiKey: provider.exaApiKey } : {}),
                  transport,
                  onStage: (stage, label) => reportStage(stage, label),
                });
          await reportStage('writing_workspace', '正在准备学习档案与起步题');
          result = await host.lockedTx(async tx => {
            const saved = await completedSetup(tx, undoToken);
            if (saved) return saved;
            ctx.signal.throwIfAborted();
            const workspace = automatic && input.profileText.length <= 4000 ? { ...plan, goalText: input.profileText } : plan;
            const { commands, prior, goalId, conceptCount } = await prepareWorkspace(host, tx, modules, requestId, workspace, {
              automatic, currentDate: input.currentDate, explicitCampaign: input.quickPrefs?.campaign,
            });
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
              applied: {
                goalId, disciplineCount: plan.disciplines.length, conceptCount, questionCount: plan.starterQuestions.length,
                subjects: plan.disciplines.map(d => d.title),
                awaitingQuestions: plan.disciplines.filter(d => !plan.starterQuestions.some(q => q.subject === d.key))
                  .map(d => d.title),
              },
              undoToken, expiresAtMs, honestyNote: plan.honestyNote,
              links: { today: '/today', graph: '/materials?tab=graph', bank: '/materials?tab=bank' },
            };
            ctx.signal.throwIfAborted();
            await tx.withLearnerWrite(async tick => {
              if (usage) await recordCompletedEffect(tx, tick, setupReceipt(requestId, usage));
              await recordCompletedEffect(tx, tick, {
                ...onboardingUndoKey(undoToken), input: { requestId, undoToken, expiresAtMs },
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
    undo: (raw: Record<string, unknown>) => host.lockedTx(tx =>
      undoOnboarding(tx, raw.undoToken, now, async (id, manifest) => {
        const items = await undoItems(tx, manifest);
        if (!items.length) return;
        const handle = host.commandHandler(moduleList, hooks, tx, { crossModuleWrites: onboardingUndoWrites });
        await host.runCommand(handle, {
          actor: 'learner', purpose: 'storage', type: undoOnboardingCommand, id, input: { items },
        });
      })),
  };
}

export function onboardingInterviewRoutePack(onboarding: ReturnType<typeof openOnboarding>): RoutePack {
  return kit => {
    kit.post('/api/onboarding/subjects', input => onboarding.addSubjects(input));
    kit.raw('POST', '/api/onboarding/interview', async (req, res) => {
      const input = await readJsonBody(req);
      const wantsSse = (req.headers.accept ?? '').toLowerCase().includes('text/event-stream');
      if (!wantsSse) {
        await kit.runAbortable(res, signal => onboarding.interview(input, { signal }));
        return;
      }
      const controller = new AbortController();
      res.once('close', () => {
        if (!res.writableEnded) controller.abort();
      });
      let writer: ReturnType<typeof createSseWriter> | undefined;
      const openStream = () => {
        if (!writer) {
          writer = createSseWriter(undefined, res, {
            headers: { 'Cache-Control': 'no-store, no-transform' },
            keepaliveMs: 15_000,
            onClose: () => controller.abort(),
          });
        }
        return writer;
      };
      try {
        const result = await onboarding.interview(input, {
          signal: controller.signal,
          onBeforeRun: () => {
            openStream();
          },
          onStage: async (stage, label) => {
            const sse = openStream();
            if (!sse.isClosed()) await sse.writeFrame({ event: 'stage', data: { stage, label } });
          },
          onDelta: async delta => {
            const sse = openStream();
            if (!sse.isClosed()) await sse.writeFrame({ event: 'delta', data: { delta } });
          },
        });
        if (!controller.signal.aborted) {
          const sse = openStream();
          if (!sse.isClosed()) {
            await sse.writeFrame({ event: 'result', data: result });
            sse.end();
          }
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        if (!writer) throw error;
        if (!writer.isClosed()) {
          const status = error instanceof RequestError ? error.status : 502;
          const code = error instanceof RequestError ? error.responseCode ?? 'model_failed' : 'model_failed';
          const message = error instanceof RequestError ? error.message : interviewRetryMessage;
          await writer.writeFrame({
            event: 'error',
            data: {
              error: message,
              code,
              status,
              ...(code === 'model_unavailable' || code === 'provider_not_authorized' ? { next: 'settings' } : {}),
            },
          });
          writer.end();
        }
      }
    });
  };
}
