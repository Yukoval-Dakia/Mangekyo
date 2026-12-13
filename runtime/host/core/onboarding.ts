import { randomUUID } from 'node:crypto';
import {
  commandId, factId, listFactIds, listFactsStatus, listLiveFactRows, patchEffectResult,
  readEffectReceipt, readFactRevHistory, readFactsWithRevs, recordCompletedEffect, stableId,
  type CommandHooks, type Db, type DurableJobHandler, type LoadedModule,
  type FactId, type Json, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { effortForTask } from '@mangekyo/executor-llm-transport/routing';
import { isLocalZeroCostProvider } from '@mangekyo/teaching/authoring-shared';
import {
  buildManualOnboardingPlan, parseOnboardingInput, runOnboardingSkill, type OnboardingExam, type OnboardingPlan,
} from '@mangekyo/teaching/skills/onboarding-skill';
import {
  configureResearch, researchPurpose, researchSettingsType, restoreResearchSettingsCommand,
} from '@mangekyo/module-companion/views/research';
import { declarePreferenceCommand, learnerPreferenceType } from '@mangekyo/module-learner/views/understanding';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeNameId } from '@mangekyo/module-content/views/knowledge-entity';
import goal from '@mangekyo/module-plan/facts/goal';
import rule from '@mangekyo/module-plan/facts/rule';
import { createStudioCommandHooks } from './command-hooks.ts';
import { clientRequest, RequestError } from './endpoint-kit.ts';
import { parseRequest, purpose, researchSettingsId, studioHost } from './identity.ts';
import { loadSettings, syncWorkspaceRouteAuthorization, type ProviderSettings } from './settings.ts';

type ManifestEntry = { factId: FactId; type: string; priorRev: number; priorRetracted?: boolean };
type Options = {
  hooks?: CommandHooks;
  loadProvider?: () => Promise<ProviderSettings>;
  now?: () => Date;
  authorizeModel?: () => Promise<void>;
};

const undoOnboardingCommand = 'plan.undoOnboardingWorkspace';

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

function examRule(exam: OnboardingExam, disciplines: OnboardingPlan['disciplines']) {
  const subjects = [...new Set(exam.subjects.filter(Boolean))];
  const scope = subjects.length ? subjects : disciplines.map(d => d.title);
  const base = scope.length ? Math.floor(100 / scope.length) : 0;
  const weights = scope.map((topic, i) => ({ topic, weight: i === scope.length - 1 ? 100 - base * i : base }));
  return { kind: 'exam', date: exam.date, title: exam.title, scope, weights };
}

const use = (id: FactId, rev?: Revision) => ({ id, rev: rev ?? (1 as Revision), accessEpoch: '0' });
type SourceUse = ReturnType<typeof use>;

function starterQuestion(q: OnboardingPlan['starterQuestions'][number], concepts: ReadonlyMap<string, SourceUse>) {
  const boundIds = [...new Set(q.conceptKeys.map(ck => concepts.get(ck)?.id).filter((v): v is FactId => Boolean(v)))];
  const base = boundIds.length ? Math.floor(1000 / boundIds.length) / 1000 : 0;
  const kcLinks = boundIds.map((kcId, idx) => ({
    kcId, role: 'target' as const, source: 'authored' as const,
    weight: Number((idx === boundIds.length - 1 ? 1 - base * idx : base).toFixed(4)),
  }));
  return {
    kind: 'question',
    title: q.title,
    promptBlockId: 'prompt',
    blocks: [
      { id: 'prompt', parentId: null, body: { kind: 'text', text: q.prompt } },
      { id: 'answer', parentId: null, body: { kind: 'text', text: `参考答案：${q.answer}\n评分要点：${q.rubric}` } },
    ],
    response_schema: [{ slotId: 'answer', schemaVersion: '1', fields: [{ kind: 'text', path: '' }] }],
    assessment_contract: [
      {
        criterionId: 'rubric',
        inputs: [{ slotId: 'answer', path: '' }],
        maximum: 1,
        missingEvidence: 'insufficient-evidence',
        evaluator: { id: 'workbook-text-rubric', version: '1' },
        parameters: { rubric: q.rubric, referenceAnswer: q.answer },
        ...(kcLinks.length ? { kcLinks } : {}),
      },
    ],
  };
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
  modules: { plan: LoadedModule; content: LoadedModule; companion: LoadedModule; learner?: LoadedModule },
  options: Options = {},
) {
  const host = studioHost(db);
  const hooks = options.hooks ?? createStudioCommandHooks();
  const moduleList = [modules.plan, modules.content, modules.companion, ...(modules.learner ? [modules.learner] : [])];
  const send = host.boundHandler(moduleList, hooks);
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
      throw new RequestError(503, '请先在设置里连接一个可用的 AI 模型。', 'model_unavailable');
    const mode: 'llm' | 'offline_manual' = input.mode === 'offline_manual' || !configured ? 'offline_manual' : 'llm';
    const requestId = raw.requestId === undefined ? `onboard-${randomUUID()}` : clientRequest(raw.requestId);
    return { input: { ...input, mode }, automatic, provider, requestId };
  };

  const lookupConcept = (nameId: string) => host.snapshot(async tx => {
    const [name] = await readFactsWithRevs(tx, { ids: [nameId], includeRetracted: true });
    if (!name) return 'missing' as const;
    if (name.retractedRev !== null) return 'retracted' as const;
    const entityId = (name.data as { entityId?: unknown } | null)?.entityId;
    if (typeof entityId !== 'string') return 'missing' as const;
    const asset = await host.readOrNull(tx, purpose, factId(entityId), { mode: 'following' });
    return asset ? { id: asset.ref.id, rev: asset.ref.rev, accessEpoch: asset.accessEpoch } : 'missing' as const;
  });

  const writeWorkspace = async (requestId: string, plan: OnboardingPlan, automatic: boolean) => {
    const manifest = new Map<string, ManifestEntry>();
    const track = (entry: ManifestEntry) => {
      if (!manifest.has(entry.factId)) manifest.set(entry.factId, entry);
    };
    const mkId = (s: string, k = '') => factId(stableId('onboarding', requestId, s, k));
    const write = async (type: string, key: string, input: Json & { id: FactId }, factType: string, cmdPurpose = purpose) => {
      const id = commandId(stableId('ob-cmd', requestId, type, key));
      const receipt = await send({ purpose: cmdPurpose, type, id, input });
      let rev: Revision | undefined;
      for (const w of receipt.wrote) {
        if (w.id === input.id) {
          rev ??= w.rev;
          track({ factId: w.id, type: factType, priorRev: 0 });
        } else {
          track({ factId: w.id, type: `${factType}:side`, priorRev: w.rev > 1 ? w.rev - 1 : 0 });
        }
      }
      return use(input.id, rev);
    };
    const addEdge = (
      key: string, id: FactId, kind: string, scope: string, fromKind: 'concept' | 'question', from: SourceUse, to: SourceUse,
    ) =>
      write('content.createKnowledgeEdge', key, {
        id, purpose,
        edge: {
          kind, scope,
          from: { kind: fromKind, sourceUse: from },
          to: { kind: 'concept', sourceUse: to },
          sourceUses: [from, to],
        },
      }, 'content.knowledgeEdge');
    const writeSchedule = async () => {
      const saveRule = (key: string, data: Json, suffix = key) =>
        write('plan.saveRule', key, { id: mkId('rule', suffix), expectedRev: null, data: rule.schema.parse(data) }, rule.type, 'storage');

      const goalId = mkId('goal');
      const data = goal.schema.parse({ text: plan.goalText, status: 'active' });
      await write('activity.setStudyGoal', 'goal', { id: goalId, data }, goal.type, 'storage');
      if (plan.campaign !== 'steady') await saveRule('r0', { kind: 'campaign', campaign: plan.campaign }, '0');
      await saveRule('r1', { kind: 'daily_budget', minutes: plan.dailyMinutes }, '1');
      for (const [i, exam] of (plan.exams ?? []).entries()) {
        await saveRule(`exam:${i}`, examRule(exam, plan.disciplines));
      }
      for (const wd of plan.restWeekdays ?? []) {
        await saveRule(`rest:${wd}`, { kind: 'rest_weekday', weekday: wd });
      }
      return goalId;
    };
    const discs = new Map<string, SourceUse>();
    const concepts = new Map<string, SourceUse>();
    const resolveConcept = async (c: OnboardingPlan['concepts'][number], i: number) => {
      const nameId = await knowledgeNameId('concept', c.title);
      const lookup = await lookupConcept(nameId);
      if (typeof lookup !== 'string') return lookup;

      const id = mkId('concept', c.key || String(i));
      const src = discs.get(c.subject) ?? discs.values().next().value!;
      const summary = c.summary || c.subject;
      const restoring = lookup === 'retracted';
      const reason = { missing: '冷启动初始化', retracted: '冷启动恢复' }[lookup];
      const input = {
        id, purpose, summary: restoring ? summary.trim() : summary,
        entity: { kind: 'concept', canonicalName: c.title, aliases: [], merged_into: null },
        resolution: { decision: 'no-match', reason, candidates: [], sourceUses: [src] },
      };
      if (!restoring) {
        return write('content.createKnowledgeEntity', `c:${i}`, input, 'content.knowledgeEntity')
          .catch(err => (err instanceof Error && err.message.includes('已有同名') ? null : Promise.reject(err)));
      }
      const restored = await host.lockedTx(async tx => {
        const [existing] = await listFactsStatus(tx, [id]);
        const [name] = await readFactsWithRevs(tx, { ids: [nameId], includeRetracted: true, includeTombstoned: true });
        if (!name || name.retractedRev === null) return null;
        const handle = host.commandHandler([modules.content], hooks, tx);
        const receipt = await host.runCommand(handle, {
          purpose, type: 'content.createKnowledgeEntity',
          id: commandId(stableId('ob-cmd', requestId, 'content.restoreKnowledgeEntity', `c:${i}`)),
          input: { ...input, restore: true, assetExists: Boolean(existing), nameSticky: name.sticky },
        });
        if (receipt.state !== 'done') return null;
        const source = existing
          ? { id, rev: existing.currentRev as Revision, accessEpoch: existing.accessEpoch }
          : use(id, receipt.wrote.find(entry => entry.id === id)?.rev);
        return { source, priorRev: name.currentRev };
      });
      if (!restored) return null;
      track({ factId: id, type: 'content.knowledgeEntity', priorRev: 0 });
      track({ factId: nameId, type: 'content.knowledgeName', priorRev: restored.priorRev, priorRetracted: true });
      return restored.source;
    };
    const writeStarterQuestions = async () => {
      for (const [i, q] of plan.starterQuestions.entries()) {
        const id = mkId('q', q.key || String(i));
        const qu = await write('content.saveQuestion', `q:${i}`, { id, purpose, asset: starterQuestion(q, concepts) }, assetType);
        for (const ck of q.conceptKeys) {
          const cu = concepts.get(ck);
          if (cu)
            await addEdge(`t:${i}:${ck}`, mkId('tgt', `${i}:${ck}`), 'targets_concept', `冷启动摸底：${q.difficulty}`, 'question', qu, cu);
        }
      }
    };
    const writePreferences = async () => {
      if (modules.learner && plan.companionMemo.trim()) {
        await write(declarePreferenceCommand, 'pref:memo', {
          id: mkId('pref', 'memo'), data: { text: plan.companionMemo.trim(), tags: ['onboarding'], scope: {} },
          teach: true, research: !automatic,
        }, learnerPreferenceType);
      }
      // 一句话目标只授权教学，不替学习者开通后台研究。旧作业沿用原写入与撤回清单。
      if (automatic) return;
      const [researchStatus] = await host.snapshot(tx => listFactsStatus(tx, [researchSettingsId]));
      if (!researchStatus) {
        await write(configureResearch, 'research', { id: researchSettingsId, revision: 0, enabled: true },
          researchSettingsType, researchPurpose).catch(() => {});
      } else if (researchStatus.retractedRev !== null) {
        const priorRev = await host.lockedTx(async tx => {
          const [cur] = await listFactsStatus(tx, [researchSettingsId]);
          if (!cur || cur.retractedRev === null) return null;
          const [revision] = await readFactRevHistory(tx, { factIds: [researchSettingsId], kind: 'value', order: 'rev_desc', limit: 1 });
          const prior = revision?.data;
          const data: Json = prior && typeof prior === 'object' && !Array.isArray(prior)
            ? { ...(prior as Record<string, Json>), enabled: true }
            : { enabled: true, coordinatorRef: randomUUID() };
          const handle = host.commandHandler([modules.companion], hooks, tx);
          await host.runCommand(handle, {
            purpose: researchPurpose, type: restoreResearchSettingsCommand,
            id: commandId(stableId('ob-restore-research', requestId)), input: { id: researchSettingsId, data },
          });
          return cur.currentRev;
        });
        if (priorRev !== null) track({ factId: researchSettingsId, type: researchSettingsType, priorRev, priorRetracted: true });
      }
    };

    const goalId = await writeSchedule();
    for (const [i, d] of plan.disciplines.entries()) {
      const { learningScope, mastery, assessment, boundaries } = d;
      const source = await write('content.saveDisciplineContext', `d:${i}`, {
        id: mkId('disc', d.key || String(i)), purpose: ['storage', 'teaching'], title: d.title,
        discipline_context: { learningScope, mastery, assessment, boundaries },
      }, 'content.disciplineContext');
      discs.set(d.title, source).set(d.key, source);
    }
    for (const [i, c] of plan.concepts.entries()) {
      const source = await resolveConcept(c, i);
      if (source) concepts.set(c.key, source);
    }
    for (const [i, e] of plan.edges.entries()) {
      const from = concepts.get(e.fromKey);
      const to = concepts.get(e.toKey);
      if (from && to) await addEdge(`e:${i}`, mkId('edge', String(i)), e.kind, e.rationale, 'concept', from, to);
    }
    await writeStarterQuestions();
    await writePreferences();
    return { manifest: [...manifest.values()], goalId, conceptCount: concepts.size };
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
      const completed = counts.goals > 0 || counts.disciplines > 0 || counts.concepts > 0;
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
        await reportStage('parsing_profile', '正在识别选科、考试日期与每周休整约定');
        const effort = provider?.routeEfforts?.onboarding;
        const onboardingProvider = provider
          ? { ...provider, reasoningEffort: effortForTask('onboarding', effort ?? provider.reasoningEffort, effort !== undefined) }
          : undefined;
        const { plan, usage } =
          input.mode === 'offline_manual'
            ? { plan: buildManualOnboardingPlan(input), usage: undefined }
            : await runOnboardingSkill(input, {
                provider: onboardingProvider!, signal: ctx.signal, requestId, allowSearch: false,
                onStage: (stage, label) => reportStage(stage, label),
              });
        await reportStage('writing_workspace', `已识别 ${plan.disciplines.length} 门学科与 ${plan.concepts.length} 个核心概念，正在写入学习档案与起步题`);
        const { manifest, goalId, conceptCount } = await writeWorkspace(requestId, plan, automatic);
        if (!automatic || input.mode === 'llm') {
          await reportStage('authorizing_model', '正在同步模型授权并准备首日计划');
          await authorize().catch(() => {});
        }
        const undoToken = `undo-ob-${requestId}`;
        const expiresAtMs = now().getTime() + 10_000;
        await host.tx(tx =>
          tx.withLearnerWrite(async tick => {
            if (usage) await recordCompletedEffect(tx, tick, setupReceipt(requestId, usage));
            await recordCompletedEffect(tx, tick, {
              ownerKind: 'session', ownerId: `onboarding:${undoToken}`, stepKey: 'onboarding-undo', label: 'onboarding-undo',
              input: { requestId, undoToken, expiresAtMs }, result: { manifest, undoneAtMs: null, expiresAtMs },
            });
          }),
        );
        await reportStage('done', '第一天的学习计划准备好了', 'done');
        return {
          applied: { goalId, disciplineCount: plan.disciplines.length, conceptCount, questionCount: plan.starterQuestions.length },
          undoToken, expiresAtMs, honestyNote: plan.honestyNote,
          links: { today: '/today', graph: '/materials?tab=graph', bank: '/materials?tab=bank' },
        };
      },
      classifyError: (err, stage) => {
        const unavailable = err instanceof RequestError && err.status === 503;
        return {
          code: unavailable ? 'model_unavailable' : 'model_failed',
          status: err instanceof RequestError ? err.status : 502,
          message: err instanceof Error ? err.message : '暂时没能准备好学习计划，请重试。',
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
        const row = await readEffectReceipt(tx, { ownerKind: 'session', ownerId, stepKey: 'onboarding-undo', label: 'onboarding-undo' });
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
