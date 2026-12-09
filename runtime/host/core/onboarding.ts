import { randomUUID } from 'node:crypto';
import {
  appendDirectFactRevision, commandId, factId, listFactIds, listFactsStatus, patchEffectResult, readCurrentFactValues,
  readEffectReceipt, readFactRevHistory, readFactsWithRevs, recordCompletedEffect, stableId,
  type CommandHooks, type Db, type DbTransaction, type DirectFactRevisionSpec, type DurableJobHandler,
  type FactChange, type FactId, type Json, type ReadTransaction, type Revision, type Tick,
} from '../../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { effortForTask } from '@mangekyo/executor-llm-transport/routing';
import { isLocalZeroCostProvider } from '../../../executors/teaching/authoring-shared.ts';
import { buildManualOnboardingPlan, parseOnboardingInput, runOnboardingSkill } from '../../../executors/teaching/skills/onboarding-skill.ts';
import { configureResearch, researchPurpose } from '../../../modules/companion/research.ts';
import { declarePreferenceCommand } from '../../../modules/learner/preference-values.ts';
import { knowledgeNameId, normalizeKnowledgeName } from '../../../modules/content/views/knowledge-entity.ts';
import { setStudyGoal } from '../../../modules/plan/goal-values.ts';
import { planRule } from '../../../modules/plan/views/rules.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { clientRequest, RequestError } from './endpoint-kit.ts';
import { parseRequest, purpose, researchSettingsId, studioHost } from './identity.ts';
import { loadSettings, syncWorkspaceRouteAuthorization, type ProviderSettings } from './settings.ts';

type ManifestEntry = { factId: string; type: string; priorRev: number; priorRetracted?: boolean };
type Options = {
  hooks?: CommandHooks;
  loadProvider?: () => Promise<ProviderSettings>;
  now?: () => Date;
  authorizeModel?: () => Promise<void>;
};
type FactStateRow = {
  readonly type: string;
  readonly current_rev: number;
  readonly purpose: string[];
  readonly sticky: boolean;
  readonly retracted_rev: number | null;
  readonly rev_data: unknown;
  readonly rev_purpose: string[] | null;
  readonly rev_sticky: boolean | null;
};

const readFactState = async (tx: ReadTransaction, id: string, rev?: number): Promise<FactStateRow | undefined> => {
  const [fact] = await readFactsWithRevs(tx, { ids: [id], includeRetracted: true, includeTombstoned: true, limit: 1 });
  if (!fact) return undefined;
  const [r] = await readFactRevHistory(tx, {
    factIds: [id], ...(rev !== undefined ? { rev } : { kind: 'value' }), order: 'rev_desc', limit: 1,
  });
  return {
    type: fact.type, current_rev: fact.currentRev, purpose: [...fact.purpose], sticky: fact.sticky, retracted_rev: fact.retractedRev,
    rev_data: r?.data ?? null, rev_purpose: r ? [...r.purpose] : null, rev_sticky: r ? r.sticky : null,
  };
};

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

const saveSessionEffect = (
  tx: DbTransaction, tick: Tick, ownerId: string, stepKey: string, label: string, input: Json, result: Json, providerEffectId?: string,
) =>
  recordCompletedEffect(tx, tick, {
    ownerKind: 'session', ownerId, stepKey, label, input, result, ...(providerEffectId ? { providerEffectId } : {}),
  });

export function openOnboarding(
  db: Db,
  modules: { plan: LoadedModule; content: LoadedModule; companion: LoadedModule; learner?: LoadedModule },
  options: Options = {},
) {
  const host = studioHost(db);
  const hooks = options.hooks ?? createStudioCommandHooks();
  const send = host.boundHandler([modules.plan, modules.content, modules.companion, ...(modules.learner ? [modules.learner] : [])], hooks);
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

  const prepare = async (raw: Record<string, unknown>) => {
    const tz = zone();
    const input = parseRequest(() => parseOnboardingInput(raw, day(now(), tz), tz), '冷启动配置无效。');
    const provider = await loadProvider().catch(() => undefined);
    if (input.mode !== 'offline_manual' && !hasConfiguredModel(provider))
      throw new RequestError(503, '尚未配置可用的 AI 模型，请先前往设置配置模型或使用离线手动配置。', 'model_unavailable');
    return { input, provider, requestId: raw.requestId === undefined ? `onboard-${randomUUID()}` : clientRequest(raw.requestId) };
  };

  const restoreWithHook = async (
    tx: DbTransaction,
    tick: Tick,
    write: DirectFactRevisionSpec,
    factType: string,
    extra: readonly FactChange[] = [],
  ) => {
    const nextRev = await appendDirectFactRevision(tx, tick, write);
    if (nextRev === null) throw new Error('Fact update conflict');
    await hooks.onFactsChanged(tx, tick, [
      ...extra,
      { ref: { learner: tx.learner, id: write.id, rev: nextRev }, factType, kind: 'correct' },
    ]);
    return nextRev;
  };

  return {
    status: async () => {
      const [counts, provider] = await Promise.all([
        host.snapshot(async tx => {
          const [assetIds, goalIds, examIds, memoryIds] = await Promise.all([
            listFactIds(tx, { types: ['content.asset'], purpose: 'storage' }),
            listFactIds(tx, { types: ['activity.studyGoal'], purpose: 'storage', order: 'changed_desc' }),
            listFactIds(tx, { types: ['plan.rule'], purpose: 'storage', jsonField: ['kind', 'exam'] }),
            listFactIds(tx, { types: ['learner.preference', 'companion.claim'], purpose, limit: 500 }),
          ]);
          const [assets, latestGoal] = await Promise.all([
            readCurrentFactValues(tx, assetIds),
            goalIds[0] ? readCurrentFactValues(tx, [goalIds[0]]) : Promise.resolve([]),
          ]);
          const byKind = { discipline: 0, concept: 0, question: 0 };
          for (const { value } of assets) {
            const k = (value as { kind?: unknown } | null)?.kind;
            if (k === 'discipline' || k === 'concept' || k === 'question') byKind[k] += 1;
          }
          const goalText = (latestGoal[0]?.value as { text?: unknown } | null)?.text;
          return {
            goals: goalIds.length,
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
        const { requestId } = await prepare(raw);
        return { requestId, input: { ...raw, requestId } };
      },
      async run(ctx) {
        const reportStage = async (stage: string, label: string, status: 'active' | 'done' = 'active') => {
          await ctx.setStage(stage);
          await ctx.emit('stage', { stage, label, status });
        };
        const { input, provider, requestId } = await prepare(ctx.input);
        await reportStage('parsing_profile', '正在识别选科、考试日期与每周休整约定');
        const onboardingProvider = provider
          ? { ...provider, reasoningEffort: effortForTask('onboarding', provider.routeEfforts?.onboarding ?? provider.reasoningEffort, provider.routeEfforts?.onboarding !== undefined) }
          : undefined;
        const { plan, usage } =
          input.mode === 'offline_manual'
            ? { plan: buildManualOnboardingPlan(input), usage: undefined }
            : await runOnboardingSkill(input, {
                provider: onboardingProvider!, signal: ctx.signal, requestId, allowSearch: false,
                onStage: (stage, label) => reportStage(stage, label),
              });
        await reportStage('writing_workspace', `已识别 ${plan.disciplines.length} 门学科与 ${plan.concepts.length} 个核心概念，正在写入学习档案与起步题`);
        const manifest: ManifestEntry[] = [];
        const seen = new Set<string>();
        const track = (entry: ManifestEntry) => {
          if (seen.has(entry.factId)) return;
          seen.add(entry.factId);
          manifest.push(entry);
        };
        const mkId = (s: string, k = '') => factId(stableId('onboarding', requestId, s, k));

        const run = async (type: string, key: string, payload: Json, factType: string, fid: FactId, priorRev = 0, cmdPurpose = purpose) => {
          const rec = await send({ purpose: cmdPurpose, type, id: commandId(stableId('ob-cmd', requestId, type, key)), input: payload });
          for (const w of rec.wrote)
            track(
              w.id === fid
                ? { factId: fid, type: factType, priorRev }
                : { factId: w.id, type: `${factType}:side`, priorRev: w.rev > 1 ? w.rev - 1 : 0 },
            );
          return rec;
        };
        const use = (id: FactId, rev?: Revision) => ({ id, rev: rev ?? (1 as Revision), accessEpoch: '0' });

        const addEdge = (
          key: string,
          idPrefix: string,
          idKey: string,
          kind: string,
          scope: string,
          fromKind: 'concept' | 'question',
          from: ReturnType<typeof use>,
          to: ReturnType<typeof use>,
        ) => {
          const eid = mkId(idPrefix, idKey);
          return run(
            'content.createKnowledgeEdge',
            key,
            {
              id: eid,
              purpose,
              edge: {
                kind,
                scope,
                from: { kind: fromKind, sourceUse: from },
                to: { kind: 'concept', sourceUse: to },
                sourceUses: [from, to],
              },
            },
            'content.knowledgeEdge',
            eid,
          );
        };
        const saveRule = (key: string, suffix: string, data: Json) => {
          const ruleId = mkId('rule', suffix);
          return run('plan.saveRule', key, { id: ruleId, expectedRev: null, data }, 'plan.rule', ruleId, 0, 'storage');
        };
        const goalId = mkId('goal');
        await run(setStudyGoal, 'goal', { id: goalId, data: { text: plan.goalText, status: 'active' } }, 'activity.studyGoal', goalId, 0, 'storage');
        if (plan.campaign !== 'steady') await saveRule('r0', '0', planRule({ kind: 'campaign', campaign: plan.campaign }));
        await saveRule('r1', '1', planRule({ kind: 'daily_budget', minutes: plan.dailyMinutes }));
        for (const [i, exam] of (plan.exams ?? []).entries()) {
          const scope = [...new Set(exam.subjects.filter(Boolean))];
          const effectiveScope = scope.length ? scope : plan.disciplines.map(d => d.title);
          const baseW = effectiveScope.length ? Math.floor(100 / effectiveScope.length) : 0;
          const weights = effectiveScope.map((topic, idx) => ({
            topic,
            weight: idx === effectiveScope.length - 1 ? 100 - baseW * (effectiveScope.length - 1) : baseW,
          }));
          await saveRule(`exam:${i}`, `exam:${i}`, planRule({ kind: 'exam', date: exam.date, title: exam.title, scope: effectiveScope, weights }));
        }
        for (const wd of plan.restWeekdays ?? []) {
          await saveRule(`rest:${wd}`, `rest:${wd}`, planRule({ kind: 'rest_weekday', weekday: wd }));
        }
        const discs = new Map<string, ReturnType<typeof use>>();
        const concepts = new Map<string, ReturnType<typeof use>>();
        for (const [i, d] of plan.disciplines.entries()) {
          const id = mkId('disc', d.key || String(i));
          const r = await run(
            'content.saveDisciplineContext', `d:${i}`,
            {
              id, purpose: ['storage', 'teaching'], title: d.title,
              discipline_context: { learningScope: d.learningScope, mastery: d.mastery, assessment: d.assessment, boundaries: d.boundaries },
            },
            'content.disciplineContext', id,
          );
          const u = use(id, r.wrote.find(x => x.id === id)?.rev);
          discs.set(d.title, u).set(d.key, u);
        }
        for (const [i, c] of plan.concepts.entries()) {
          const nameId = await knowledgeNameId('concept', c.title);
          const lookup = await host.snapshot(async tx => {
            const [name] = await listFactsStatus(tx, [nameId]);
            if (!name) return { kind: 'missing' as const };
            if (name.retractedRev !== null) return { kind: 'retracted' as const, nameRev: name.currentRev };
            const entityId = ((await readCurrentFactValues(tx, [name.id]))[0]?.value as { entityId?: unknown } | undefined)?.entityId;
            const asset = typeof entityId === 'string' ? await host.readOrNull(tx, purpose, factId(entityId), { mode: 'following' }) : null;
            return asset
              ? { kind: 'active' as const, active: { id: asset.ref.id, rev: asset.ref.rev, epoch: asset.accessEpoch } }
              : { kind: 'missing' as const };
          });
          if (lookup.kind === 'active') {
            concepts.set(c.key, { id: lookup.active.id, rev: lookup.active.rev, accessEpoch: lookup.active.epoch });
            continue;
          }
          const id = mkId('concept', c.key || String(i));
          const src = discs.get(c.subject) ?? discs.values().next().value!;
          if (lookup.kind === 'retracted') {
            const summary = (c.summary || c.subject).trim();
            const restored = await host.lockedTx(tx =>
              tx.withLearnerWrite(async tick => {
                const [existing] = await listFactsStatus(tx, [id]);
                if (existing) return { rev: existing.currentRev as Revision, epoch: existing.accessEpoch, namePriorRev: lookup.nameRev };
                const nameRow = await readFactState(tx, nameId);
                if (!nameRow || nameRow.retracted_rev === null) return null;
                const allowedPurpose = ['storage', 'teaching'];
                const cmdId = commandId(stableId('ob-cmd', requestId, 'content.restoreKnowledgeEntity', `c:${i}`));
                await tx.insert('facts', {
                  learner_id: tx.learner, id, type: 'content.asset', current_rev: 1, access_epoch: 0,
                  purpose: allowedPurpose, sticky: false, retracted_rev: null, created_tick: tick, changed_tick: tick,
                });
                await tx.insert('fact_revs', {
                  learner_id: tx.learner, fact_id: id, rev: 1, purpose: allowedPurpose, sticky: false,
                  source_derivation_id: null, kind: 'value', author: 'learner', command_id: cmdId, tick, corrects_rev: null,
                  data: JSON.stringify({
                    kind: 'concept', title: c.title, aliases: [], merged_into: null,
                    blocks: summary ? [{ id: 'summary', parentId: null, body: { kind: 'text', text: summary } }] : [],
                    basis: [{ id: src.id, rev: src.rev, epoch: src.accessEpoch, type: 'content.asset' }],
                  }),
                });
                await restoreWithHook(
                  tx, tick,
                  {
                    id: nameId, expectedRev: nameRow.current_rev, kind: 'value',
                    data: { kind: 'concept', normalized: normalizeKnowledgeName(c.title), entityId: id },
                    purpose: allowedPurpose, sticky: nameRow.sticky, commandId: cmdId,
                  },
                  'content.knowledgeName',
                  [{ ref: { learner: tx.learner, id, rev: 1 as Revision }, factType: 'content.asset', kind: 'create' }],
                );
                return { rev: 1 as Revision, epoch: '0', namePriorRev: nameRow.current_rev };
              }),
            );
            if (restored) {
              track({ factId: id, type: 'content.knowledgeEntity', priorRev: 0 });
              track({ factId: nameId, type: 'content.knowledgeName', priorRev: restored.namePriorRev, priorRetracted: true });
              concepts.set(c.key, { id, rev: restored.rev, accessEpoch: restored.epoch });
            }
            continue;
          }
          const r = await run(
            'content.createKnowledgeEntity',
            `c:${i}`,
            {
              id,
              purpose,
              summary: c.summary || c.subject,
              entity: { kind: 'concept', canonicalName: c.title, aliases: [], merged_into: null },
              resolution: { decision: 'no-match', reason: '冷启动初始化', candidates: [], sourceUses: [src] },
            },
            'content.knowledgeEntity',
            id,
          ).catch(err => (err instanceof Error && err.message.includes('已有同名') ? null : Promise.reject(err)));
          if (r) concepts.set(c.key, use(id, r.wrote.find(x => x.id === id)?.rev));
        }
        for (const [i, e] of plan.edges.entries()) {
          const from = concepts.get(e.fromKey);
          const to = concepts.get(e.toKey);
          if (from && to) await addEdge(`e:${i}`, 'edge', String(i), e.kind, e.rationale, 'concept', from, to);
        }
        for (const [i, q] of plan.starterQuestions.entries()) {
          const id = mkId('q', q.key || String(i));
          const boundIds = [...new Set(q.conceptKeys.map(ck => concepts.get(ck)?.id).filter((v): v is FactId => Boolean(v)))];
          const kcLinks = boundIds.length
            ? boundIds.map((kcId, idx) => ({
                kcId,
                weight: idx === boundIds.length - 1 ? Number((1 - Math.floor((1000 / boundIds.length)) / 1000 * (boundIds.length - 1)).toFixed(4)) : Number((Math.floor(1000 / boundIds.length) / 1000).toFixed(4)),
                role: 'target' as const,
                source: 'authored' as const,
              }))
            : undefined;
          const r = await run(
            'content.saveQuestion',
            `q:${i}`,
            {
              id,
              purpose,
              asset: {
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
                    ...(kcLinks ? { kcLinks } : {}),
                  },
                ],
              },
            },
            'content.asset',
            id,
          );
          const qu = use(id, r.wrote.find(x => x.id === id)?.rev);
          for (const ck of q.conceptKeys) {
            const cu = concepts.get(ck);
            if (cu)
              await addEdge(`t:${i}:${ck}`, 'tgt', `${i}:${ck}`, 'targets_concept', `冷启动摸底：${q.difficulty}`, 'question', qu, cu);
          }
        }
        if (modules.learner && plan.companionMemo.trim()) {
          const prefId = mkId('pref', 'memo');
          await run(
            declarePreferenceCommand,
            'pref:memo',
            { id: prefId, data: { text: plan.companionMemo.trim(), tags: ['onboarding'], scope: {} }, teach: true, research: true },
            'learner.preference',
            prefId,
            0,
            purpose,
          );
        }
        const [researchStatus] = await host.snapshot(tx => listFactsStatus(tx, [researchSettingsId]));
        if (!researchStatus) {
          await run(
            configureResearch,
            'research',
            { id: researchSettingsId, revision: 0, enabled: true },
            'companion.researchSettings',
            researchSettingsId,
            0,
            researchPurpose,
          ).catch(() => {});
        } else if (researchStatus.retractedRev !== null) {
          const priorRev = await host.lockedTx(tx =>
            tx.withLearnerWrite(async tick => {
              const cur = await readFactState(tx, researchSettingsId);
              if (!cur || cur.retracted_rev === null) return null;
              const data: Json =
                cur.rev_data && typeof cur.rev_data === 'object' && !Array.isArray(cur.rev_data)
                  ? { ...(cur.rev_data as Record<string, Json>), enabled: true }
                  : { enabled: true, coordinatorRef: randomUUID() };
              await restoreWithHook(
                tx,
                tick,
                {
                  id: researchSettingsId,
                  expectedRev: cur.current_rev,
                  kind: 'value',
                  data,
                  purpose: cur.rev_purpose?.length ? cur.rev_purpose : cur.purpose.length ? cur.purpose : [researchPurpose],
                  sticky: cur.rev_sticky ?? cur.sticky,
                  commandId: commandId(stableId('ob-restore-research', requestId)),
                },
                'companion.researchSettings',
              );
              return cur.current_rev;
            }),
          );
          if (priorRev !== null) track({ factId: researchSettingsId, type: 'companion.researchSettings', priorRev, priorRetracted: true });
        }
        await reportStage('authorizing_model', '正在同步模型授权并准备首日计划');
        await authorize().catch(() => {});
        const undoToken = `undo-ob-${requestId}`;
        const expiresAtMs = now().getTime() + 10_000;
        await host.tx(tx =>
          tx.withLearnerWrite(async tick => {
            if (usage) {
              await saveSessionEffect(
                tx, tick, `onboarding:${requestId}`, 'onboarding-setup', 'onboarding-setup', { requestId, mode: 'llm' },
                {
                  model: usage.model, durationMs: usage.durationMs, route: 'onboarding-setup',
                  ...(usage.reportedModel ? { reportedModel: usage.reportedModel } : {}),
                  ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
                  ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
                },
                `onboarding:${requestId}`,
              );
            }
            await saveSessionEffect(
              tx, tick, `onboarding:${undoToken}`, 'onboarding-undo', 'onboarding-undo',
              { requestId, undoToken, expiresAtMs }, { manifest, undoneAtMs: null, expiresAtMs },
            );
          }),
        );
        await reportStage('done', '冷启动完成，已准备好首日学习计划', 'done');
        return {
          applied: { goalId, disciplineCount: plan.disciplines.length, conceptCount: concepts.size, questionCount: plan.starterQuestions.length },
          undoToken, expiresAtMs, honestyNote: plan.honestyNote,
          links: { today: '/today', graph: '/materials?tab=graph', bank: '/materials?tab=bank' },
        };
      },
      classifyError: (err, stage) => ({
        code: err instanceof RequestError && err.status === 503 ? 'model_unavailable' : 'model_failed',
        status: err instanceof RequestError ? err.status : 502,
        message: err instanceof Error ? err.message : '冷启动失败。',
        ...(stage ? { stage } : {}),
        ...(err instanceof RequestError && err.status === 503 ? { next: 'settings' } : {}),
      }),
    }),
    undo: async (raw: Record<string, unknown>) => {
      const undoToken = typeof raw.undoToken === 'string' ? raw.undoToken.trim() : '';
      if (!undoToken) throw new RequestError(400, '缺少撤回凭据。');
      const ownerId = `onboarding:${undoToken}`;
      return host.lockedTx(tx =>
        tx.withLearnerWrite(async tick => {
          const row = await readEffectReceipt(tx, { ownerKind: 'session', ownerId, stepKey: 'onboarding-undo', label: 'onboarding-undo' });
          const result = row?.result as { manifest: ManifestEntry[]; undoneAtMs: number | null; expiresAtMs?: number } | undefined;
          if (!result) throw new RequestError(404, '未找到可撤回的初始化记录。');
          if (result.undoneAtMs !== null) return { ok: true as const, status: 'undone' as const, revertedCount: result.manifest.length };
          if (result.expiresAtMs !== undefined && now().getTime() > Number(result.expiresAtMs))
            throw new RequestError(409, '撤回时限（10 秒）已过，请在图谱或「我」页面中调整。', 'undo_expired');
          const undoCmdId = commandId(stableId('ob-undo', undoToken));
          const changes: FactChange[] = [];
          for (const item of [...result.manifest].reverse()) {
            const retract = item.priorRev === 0 || item.priorRetracted;
            const current = await readFactState(tx, item.factId, retract ? undefined : item.priorRev);
            if (!current) continue;
            const targetId = factId(item.factId);
            const spec = retract
              ? current.retracted_rev === null
                ? { kind: 'retraction' as const, data: null as Json, purpose: current.purpose, sticky: current.sticky, changeKind: 'retract' as const }
                : null
              : current.rev_purpose !== null && current.rev_sticky !== null
                ? { kind: 'value' as const, data: current.rev_data as Json, purpose: current.rev_purpose, sticky: current.rev_sticky, changeKind: 'correct' as const }
                : null;
            if (!spec) continue;
            const nextRev = await appendDirectFactRevision(tx, tick, {
              id: targetId, expectedRev: current.current_rev, kind: spec.kind, data: spec.data,
              purpose: spec.purpose, sticky: spec.sticky, commandId: undoCmdId,
            });
            if (nextRev !== null)
              changes.push({ ref: { learner: tx.learner, id: targetId, rev: nextRev }, factType: current.type, kind: spec.changeKind });
          }
          if (changes.length) await hooks.onFactsChanged(tx, tick, changes);
          await patchEffectResult(tx, { ownerKind: 'session', ownerId, stepKey: 'onboarding-undo' }, { undoneAtMs: now().getTime() });
          return { ok: true as const, status: 'undone' as const, revertedCount: result.manifest.length };
        }),
      );
    },
  };
}
