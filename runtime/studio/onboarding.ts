import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CommandHooks, Db, DurableJobHandler, DurableJobManager } from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { recordCompletedEffect } from '../../kernel/src/work/index.ts';
import { buildManualOnboardingProposal, parseOnboardingInput, parseOnboardingProposal } from '../../modules/plan/onboarding.ts';
import { applyOnboardingProposalHost, buildOnboardingStatusView, readOnboardingStatusCounts } from '../../modules/plan/onboarding-host.ts';
import { buildSubQuestionAsset } from '../../modules/content/asset.ts';
import { openKnowledgeName } from '../../modules/content/knowledge-entity.ts';
import { configureResearch, researchPurpose } from '../../modules/companion/research.ts';
import { isLocalZeroCostProvider } from '../../executors/teaching/background-llm.ts';
import { OnboardingAgentError, proposeOnboardingWithAgent, runOnboardingSseStream, type OnboardingAgentResult } from '../../executors/teaching/onboarding-agent.ts';
import { parseRequest, purpose, studioHost, studioLearner } from './identity.ts';
import { memoryId } from './memory.ts';
import { settingsId as researchSettingsId } from './research-sources.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { clientRequest, RequestError } from './sessions.ts';
import { loadSettings, syncWorkspaceRouteAuthorization, type ProviderSettings } from './settings.ts';

type Options = {
  hooks?: CommandHooks; loadProvider?: () => Promise<ProviderSettings>;
  agent?: typeof proposeOnboardingWithAgent; now?: () => Date; authorizeModel?: () => Promise<void>;
  getJobs?: () => DurableJobManager | undefined;
};
type Modules = { plan: LoadedModule; content: LoadedModule; companion: LoadedModule };
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
const day = (now: Date, timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone }).format(now);
const parseInput = (raw: unknown, date: string, zoneName: string) =>
  parseRequest(() => parseOnboardingInput(raw, date, zoneName), '冷启动配置无效。');
const parseProposal = (raw: unknown) => parseRequest(() => parseOnboardingProposal(raw), '冷启动配置无效。');
const hasConfiguredModel = (p: ProviderSettings | undefined) => Boolean(p && p.baseUrl && (p.apiKey.trim()
  || (isLocalZeroCostProvider(p) && !(p.activeProviderId === 'default' && p.baseUrl === 'http://127.0.0.1:3425/v1'
    && !process.env.MANGEKYO_LLM_BASE_URL && p.providers.some(item => item.id === 'default' && !item.credentialRevision)))));

export function openOnboarding(db: Db, modules: Modules, options: Options = {}) {
  const host = studioHost(db), hooks = options.hooks ?? createStudioCommandHooks();
  const send = host.boundHandler([modules.plan, modules.content, modules.companion], hooks);
  const loadProvider = options.loadProvider ?? (() => loadSettings('onboarding'));
  const agent = options.agent ?? proposeOnboardingWithAgent, now = options.now ?? (() => new Date());
  const authorizeModel = options.authorizeModel ?? (async () => {
    const full = await loadProvider().catch(() => undefined);
    if (hasConfiguredModel(full)) await syncWorkspaceRouteAuthorization(full!);
  });
  const recordSetup = (requestId: string, input: { currentDate: string; timeZone: string }, { usage }: OnboardingAgentResult) =>
    host.tx(tx => tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
      ownerKind: 'session' as const, ownerId: `onboarding:${requestId}`, stepKey: 'onboarding-setup',
      label: 'onboarding-setup', providerEffectId: `onboarding:${requestId}`,
      input: { requestId, currentDate: input.currentDate, timeZone: input.timeZone, mode: 'llm' },
      result: {
        model: usage.model, durationMs: usage.durationMs, route: 'onboarding-setup',
        ...(usage.reportedModel ? { reportedModel: usage.reportedModel } : {}),
        ...(usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
        ...(usage.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
      },
    })));
  async function prepareProposal(rawBody: Record<string, unknown>, missingModel: () => never) {
    const at = now(), timeZone = zone(), input = parseInput(rawBody, day(at, timeZone), timeZone);
    if (input.mode === 'offline_manual') return { manual: true as const, input, timeZone };
    const provider = await loadProvider().catch(() => undefined);
    if (!hasConfiguredModel(provider)) missingModel();
    const requestId = rawBody.requestId === undefined ? `onboard-${randomUUID()}` : clientRequest(rawBody.requestId);
    return { manual: false as const, input, provider: provider!, requestId };
  }
  const allowSearchFor = (provider: ProviderSettings) =>
    provider.allowSearch && !provider.mcpServers.some(s => s.id === 'exa-search' && !s.enabled);

  return {
    status: async () => {
      const [counts, provider] = await Promise.all([
        host.snapshot(tx => readOnboardingStatusCounts(tx, purpose)),
        loadProvider().catch(() => undefined),
      ]);
      const timeZone = zone();
      return buildOnboardingStatusView(counts, { hasModel: hasConfiguredModel(provider), currentDate: day(now(), timeZone), timeZone });
    },
    propose: async (rawBody: Record<string, unknown>) => {
      const prep = await prepareProposal(rawBody, () => {
        throw new RequestError(503, '尚未配置可用的 AI 模型，请先前往设置配置模型或使用离线手动配置。', 'model_unavailable');
      });
      if (prep.manual) return { proposal: buildManualOnboardingProposal(prep.input), mode: 'offline_manual' };
      const result = await agent(prep.input, {
        provider: prep.provider, requestId: prep.requestId, allowSearch: allowSearchFor(prep.provider),
        ...(prep.provider.exaApiKey ? { exaApiKey: prep.provider.exaApiKey } : {}),
      }).catch(error => {
        if (!(error instanceof OnboardingAgentError)) throw error;
        throw new RequestError(error.code === 'model_unavailable' ? 503 : error.code === 'timeout' ? 504 : 502, error.message, error.code);
      }) as OnboardingAgentResult;
      const proposal = parseProposal(result.proposal);
      await recordSetup(prep.requestId, prep.input, result);
      return { proposal };
    },
    durableHandler: (): DurableJobHandler => ({
      prepare: async rawBody => {
        const prep = await prepareProposal(rawBody, () => {
          throw new RequestError(503, '尚未配置可用的 AI 模型，请先前往设置配置模型或使用离线手动配置。', 'model_unavailable');
        });
        if (prep.manual) {
          const requestId = typeof rawBody.requestId === 'string' && rawBody.requestId.trim() ? clientRequest(rawBody.requestId) : `onboard-manual-${randomUUID()}`;
          return { requestId, input: rawBody, immediateResult: { proposal: buildManualOnboardingProposal(prep.input), mode: 'offline_manual' } };
        }
        return { requestId: prep.requestId, input: { ...rawBody, requestId: prep.requestId } };
      },
      run: async ctx => {
        const prep = await prepareProposal(ctx.input, () => {
          throw new OnboardingAgentError('model_unavailable', '尚未配置可用的 AI 模型，请先前往设置配置模型或使用离线手动配置。');
        });
        if (prep.manual) return { proposal: buildManualOnboardingProposal(prep.input), mode: 'offline_manual' };
        const result = await agent(prep.input, {
          provider: prep.provider, requestId: prep.requestId, signal: ctx.signal, allowSearch: allowSearchFor(prep.provider),
          ...(prep.provider.exaApiKey ? { exaApiKey: prep.provider.exaApiKey } : {}),
          ...(ctx.checkpoint && typeof ctx.checkpoint === 'object' ? { initialState: ctx.checkpoint as never } : {}),
          onCheckpoint: state => ctx.saveCheckpoint(state),
          onEvent: ev => ctx.emit(ev.event, ev.data, { transient: ev.event === 'thinking' }),
        });
        const proposal = parseProposal(result.proposal);
        if (!ctx.signal.aborted) await recordSetup(prep.requestId, prep.input, result);
        await ctx.emit('stage', { stage: 'verify', status: 'done' });
        return { proposal, mode: 'llm' };
      },
      classifyError: (error, stage) => {
        const code = error instanceof OnboardingAgentError ? error.code : error instanceof RequestError && error.status === 400 ? 'invalid_input' : 'model_failed';
        const status = code === 'model_unavailable' ? 503 : code === 'timeout' ? 504 : code === 'invalid_input' ? 400 : 502;
        return { code, status, message: error instanceof Error ? error.message : '冷启动推演失败。', ...(stage ? { stage } : {}), ...(code === 'model_unavailable' ? { next: 'settings' } : {}) };
      },
    }),
    proposeStream: async (rawBody: Record<string, unknown>, req: IncomingMessage, res: ServerResponse) => {
      const jobs = options.getJobs?.();
      if (jobs) {
        const job = await jobs.start('onboarding', rawBody);
        await jobs.streamEvents(job.id, req, res, 0);
        return;
      }
      await runOnboardingSseStream(res, req, async ({ signal, emit, trackStage }) => {
        const prep = await prepareProposal(rawBody, () => {
          throw new OnboardingAgentError('model_unavailable', '尚未配置可用的 AI 模型，请先前往设置配置模型或使用离线手动配置。');
        });
        if (prep.manual) {
          emit('meta', { model: 'offline_manual', currentDate: prep.input.currentDate, timeZone: prep.timeZone });
          return { proposal: buildManualOnboardingProposal(prep.input), mode: 'offline_manual' as const };
        }
        const result = await agent(prep.input, {
          provider: prep.provider, requestId: prep.requestId, signal, allowSearch: allowSearchFor(prep.provider),
          ...(prep.provider.exaApiKey ? { exaApiKey: prep.provider.exaApiKey } : {}),
          onEvent: ev => { if (ev.event === 'stage') trackStage(ev.data.stage); emit(ev.event, ev.data); },
        });
        const proposal = parseProposal(result.proposal);
        if (!signal.aborted) await recordSetup(prep.requestId, prep.input, result);
        return { proposal, mode: 'llm' as const };
      }, error => ({
        code: error instanceof OnboardingAgentError ? error.code : error instanceof RequestError && error.status === 400 ? 'invalid_input' : 'model_failed',
        message: error instanceof Error ? error.message : '冷启动推演失败。',
      }));
    },
    apply: (rawBody: Record<string, unknown>) => applyOnboardingProposalHost({
      requestId: clientRequest(rawBody.requestId),
      proposal: parseProposal(rawBody.proposal),
      learner: studioLearner,
      teachingPurpose: purpose,
      researchPurpose,
      configureResearchCommand: configureResearch,
      memoryId,
      researchSettingsId,
      send,
      snapshot: run => host.snapshot(run),
      openConceptByName: (read, title) => openKnowledgeName(read, 'concept', title),
      buildSubQuestionAsset: input => buildSubQuestionAsset(input) as never,
      authorizeModel,
    }),
  };
}
