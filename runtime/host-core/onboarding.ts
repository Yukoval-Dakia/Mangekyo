import { randomUUID } from 'node:crypto';
import {
  commandId, factId, listActiveFactsByTypes, stableId,
  type CommandHooks, type Db, type DurableJobHandler, type FactId, type Json, type Revision,
} from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { recordCompletedEffect } from '../../kernel/src/work/index.ts';
import { isLocalZeroCostProvider } from '../../executors/teaching/authoring-shared.ts';
import { buildManualOnboardingPlan, parseOnboardingInput, runOnboardingSkill } from '../../executors/teaching/skills/onboarding-skill.ts';
import { configureResearch, researchPurpose } from '../../modules/companion/research.ts';
import { declarePreferenceCommand } from '../../modules/learner/preference-values.ts';
import { knowledgeNameId } from '../../modules/content/knowledge-entity.ts';
import { setStudyGoal } from '../../modules/plan/goal-values.ts';
import { planRule } from '../../modules/plan/rules.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { clientRequest, RequestError } from './endpoint-kit.ts';
import { memoryId, parseRequest, purpose, researchSettingsId, studioHost } from './identity.ts';
import { loadSettings, syncWorkspaceRouteAuthorization, type ProviderSettings } from './settings.ts';
import { readOnboardingAssetCounts, readOnboardingGoalAndExamCount } from './studio-reads.ts';

type ManifestEntry = { factId: string; type: string; priorRev: number; priorRetracted?: boolean };
type Options = {
  hooks?: CommandHooks;
  loadProvider?: () => Promise<ProviderSettings>;
  now?: () => Date;
  authorizeModel?: () => Promise<void>;
};

const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
const day = (now: Date, tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(now);
const deterministicTypes = ['content.knowledgeName', 'companion.memory', 'companion.researchSettings'];
const hasConfiguredModel = (p: ProviderSettings | undefined) => Boolean(
  p && p.baseUrl && (p.apiKey.trim() || (
    isLocalZeroCostProvider(p) &&
    !(p.activeProviderId === 'default' && p.baseUrl === 'http://127.0.0.1:3425/v1' && !process.env.MANGEKYO_LLM_BASE_URL && p.providers.some(i => i.id === 'default' && !i.credentialRevision))
  )),
);

export function openOnboarding(db: Db, modules: { plan: LoadedModule; content: LoadedModule; companion: LoadedModule; learner?: LoadedModule }, options: Options = {}) {
  const host = studioHost(db);
  const send = host.boundHandler([modules.plan, modules.content, modules.companion, ...(modules.learner ? [modules.learner] : [])], options.hooks ?? createStudioCommandHooks());
  const loadProvider = options.loadProvider ?? (() => loadSettings('onboarding'));
  const now = options.now ?? (() => new Date());
  const authorize = options.authorizeModel ?? (async () => {
    const p = await loadProvider().catch(() => undefined);
    if (hasConfiguredModel(p)) await syncWorkspaceRouteAuthorization(p!);
  });
  const prepare = async (raw: Record<string, unknown>) => {
    const tz = zone();
    const input = parseRequest(() => parseOnboardingInput(raw, day(now(), tz), tz), '冷启动配置无效。');
    const provider = await loadProvider().catch(() => undefined);
    if (input.mode !== 'offline_manual' && !hasConfiguredModel(provider)) {
      throw new RequestError(503, '尚未配置可用的 AI 模型，请先前往设置配置模型或使用离线手动配置。', 'model_unavailable');
    }
    return { input, provider, requestId: raw.requestId === undefined ? `onboard-${randomUUID()}` : clientRequest(raw.requestId) };
  };
  return {
    status: async () => {
      const [counts, provider] = await Promise.all([host.snapshot(async tx => {
        const [{ rows }, { rows: [goal] }, gs, ms] = await Promise.all([
          readOnboardingAssetCounts(tx, ['discipline', 'concept', 'question']),
          readOnboardingGoalAndExamCount(tx),
          listActiveFactsByTypes(tx, { types: ['activity.studyGoal'], purpose: 'storage', limit: 500 }),
          listActiveFactsByTypes(tx, { types: ['companion.memory', 'learner.preference'], purpose, limit: 500 }),
        ]);
        const m = Object.fromEntries(rows.map(r => [r.kind, r.total]));
        return {
          goals: gs.rows.length, memories: ms.rows.length, disciplines: m.discipline ?? 0,
          concepts: m.concept ?? 0, questions: m.question ?? 0,
          goalText: goal?.text ?? '', upcomingExamCount: Number(goal?.total ?? 0),
        };
      }), loadProvider().catch(() => undefined)]);
      const tz = zone();
      return {
        needsOnboarding: !counts.goals && !counts.disciplines && !counts.concepts,
        completed: counts.goals > 0 || counts.disciplines > 0 || counts.concepts > 0,
        hasGoal: counts.goals > 0, hasDisciplines: counts.disciplines > 0, hasConcepts: counts.concepts > 0,
        hasQuestions: counts.questions > 0, hasMemory: counts.memories > 0, hasModel: hasConfiguredModel(provider),
        currentDate: day(now(), tz), timeZone: tz, goalText: counts.goalText,
        disciplineCount: counts.disciplines, conceptCount: counts.concepts,
        questionCount: counts.questions, upcomingExamCount: counts.upcomingExamCount, counts,
      };
    },
    durableHandler: (): DurableJobHandler => ({
      prepare: async raw => {
        const prepared = await prepare(raw);
        return { requestId: prepared.requestId, input: { ...raw, requestId: prepared.requestId } };
      },
      async run(ctx) {
        const { input, provider, requestId } = await prepare(ctx.input);
        await ctx.emit('stage', { stage: 'thinking', status: 'active' });
        const { plan, usage } = input.mode === 'offline_manual'
          ? { plan: buildManualOnboardingPlan(input), usage: undefined }
          : await runOnboardingSkill(input, {
            provider: provider!, signal: ctx.signal, requestId, allowSearch: Boolean(provider?.allowSearch),
            ...(provider?.exaApiKey ? { exaApiKey: provider.exaApiKey } : {}),
          });
        await ctx.emit('stage', { stage: 'writing', status: 'active' });
        const manifest: ManifestEntry[] = [], seen = new Set<string>();
        const mkId = (s: string, k = '') => factId(stableId('onboarding', requestId, s, k));
        const run = async (type: string, key: string, payload: Json, factType: string, fid: FactId, priorRev = 0, cmdPurpose = purpose, priorRetracted = false) => {
          const rec = await send({ purpose: cmdPurpose, type, id: commandId(stableId('ob-cmd', requestId, type, key)), input: payload });
          for (const w of rec.wrote) {
            if (!seen.has(w.id)) {
              seen.add(w.id);
              manifest.push(w.id === fid
                ? { factId: fid, type: factType, priorRev, ...(priorRetracted ? { priorRetracted: true } : {}) }
                : { factId: w.id, type: `${factType}:side`, priorRev: w.rev > 1 ? w.rev - 1 : 0 });
            }
          }
          return rec;
        };
        const goalId = mkId('goal'), use = (id: FactId, rev?: Revision) => ({ id, rev: rev ?? (1 as Revision), accessEpoch: '0' });
        await run(setStudyGoal, 'goal', { id: goalId, data: { text: plan.goalText, status: 'active' } }, 'activity.studyGoal', goalId, 0, 'storage');
        await run('plan.saveRule', 'r0', { id: mkId('rule', '0'), expectedRev: null, data: planRule({ kind: 'campaign', campaign: plan.campaign }) }, 'plan.rule', mkId('rule', '0'), 0, 'storage');
        await run('plan.saveRule', 'r1', { id: mkId('rule', '1'), expectedRev: null, data: planRule({ kind: 'window', weekday: null, start: 1170, end: Math.min(1439, 1170 + plan.dailyMinutes) }) }, 'plan.rule', mkId('rule', '1'), 0, 'storage');
        const discs = new Map<string, ReturnType<typeof use>>(), concepts = new Map<string, ReturnType<typeof use>>();
        for (const [i, d] of plan.disciplines.entries()) {
          const id = mkId('disc', d.key || String(i));
          const r = await run('content.saveDisciplineContext', `d:${i}`, {
            id, purpose: ['storage', 'teaching'], title: d.title,
            discipline_context: { learningScope: d.learningScope, mastery: d.mastery, assessment: d.assessment, boundaries: d.boundaries },
          }, 'content.disciplineContext', id);
          const u = use(id, r.wrote.find(x => x.id === id)?.rev);
          discs.set(d.title, u).set(d.key, u);
        }
        for (const [i, c] of plan.concepts.entries()) {
          const existing = await host.snapshot(async tx => (await tx.query<{ id: FactId; rev: Revision; epoch: string }>(
            `SELECT a.id, a.current_rev AS rev, a.access_epoch::text AS epoch FROM facts n JOIN fact_revs nr ON nr.learner_id=n.learner_id AND nr.fact_id=n.id AND nr.rev=n.current_rev JOIN facts a ON a.learner_id=n.learner_id AND a.id=nr.data->>'entityId' WHERE n.learner_id=$1 AND n.id=$2 AND n.retracted_rev IS NULL AND a.retracted_rev IS NULL AND a.purpose && ARRAY['teaching','all']`,
            [tx.learner, await knowledgeNameId('concept', c.title)],
          )).rows[0]);
          if (existing) { concepts.set(c.key, { id: existing.id, rev: existing.rev, accessEpoch: existing.epoch }); continue; }
          const id = mkId('concept', c.key || String(i));
          const src = discs.get(c.subject) ?? discs.values().next().value!;
          const r = await run('content.createKnowledgeEntity', `c:${i}`, {
            id, purpose, summary: c.summary || c.subject,
            entity: { kind: 'concept', canonicalName: c.title, aliases: [], merged_into: null },
            resolution: { decision: 'no-match', reason: '冷启动初始化', candidates: [], sourceUses: [src] },
          }, 'content.knowledgeEntity', id).catch(err => {
            if (err instanceof Error && err.message.includes('已有同名')) return null;
            throw err;
          });
          if (r) concepts.set(c.key, use(id, r.wrote.find(x => x.id === id)?.rev));
        }
        for (const [i, e] of plan.edges.entries()) {
          const from = concepts.get(e.fromKey), to = concepts.get(e.toKey);
          if (from && to) {
            await run('content.createKnowledgeEdge', `e:${i}`, {
              id: mkId('edge', String(i)), purpose,
              edge: { kind: e.kind, scope: e.rationale, from: { kind: 'concept', sourceUse: from }, to: { kind: 'concept', sourceUse: to }, sourceUses: [from, to] },
            }, 'content.knowledgeEdge', mkId('edge', String(i)));
          }
        }
        for (const [i, q] of plan.starterQuestions.entries()) {
          const id = mkId('q', q.key || String(i));
          const r = await run('content.saveQuestion', `q:${i}`, {
            id, purpose,
            asset: {
              kind: 'question', title: q.title, promptBlockId: 'prompt',
              blocks: [
                { id: 'prompt', parentId: null, body: { kind: 'text', text: q.prompt } },
                { id: 'answer', parentId: null, body: { kind: 'text', text: `参考答案：${q.answer}\n评分要点：${q.rubric}` } },
              ],
            },
          }, 'content.asset', id);
          const qu = use(id, r.wrote.find(x => x.id === id)?.rev);
          for (const ck of q.conceptKeys) {
            const cu = concepts.get(ck);
            if (cu) {
              await run('content.createKnowledgeEdge', `t:${i}:${ck}`, {
                id: mkId('tgt', `${i}:${ck}`), purpose,
                edge: { kind: 'targets_concept', scope: `冷启动摸底：${q.difficulty}`, from: { kind: 'question', sourceUse: qu }, to: { kind: 'concept', sourceUse: cu }, sourceUses: [qu, cu] },
              }, 'content.knowledgeEdge', mkId('tgt', `${i}:${ck}`));
            }
          }
        }
        const readRev = (id: FactId) => host.tx(tx => tx.query<{ current_rev: number; retracted_rev: number | null }>(
          `SELECT current_rev, retracted_rev FROM facts WHERE learner_id=$1 AND id=$2`, [tx.learner, id],
        ).then(async ({ rows: [r] }) => {
          if (r && r.retracted_rev !== null) await tx.query(`UPDATE facts SET retracted_rev=NULL WHERE learner_id=$1 AND id=$2`, [tx.learner, id]);
          return { rev: r?.current_rev ?? 0, retracted: Boolean(r && r.retracted_rev !== null) };
        }));
        const [mem, res] = await Promise.all([readRev(memoryId), readRev(researchSettingsId)]);
        const routeEndpoint = provider?.baseUrl || 'http://127.0.0.1:3425/v1';
        const routeProviderId = provider?.activeProviderId || 'default';
        const routeProtocol = provider?.protocol === 'anthropic' ? 'anthropic' : 'openai';
        await run('companion.saveMemory', `mem:${mem.rev}`, {
          id: memoryId, revision: mem.rev,
          data: { text: plan.companionMemo, endpoint: routeEndpoint, providerId: routeProviderId, protocol: routeProtocol },
        }, 'companion.memory', memoryId, mem.rev, purpose, mem.retracted);
        if (modules.learner && plan.companionMemo.trim()) {
          const prefId = mkId('pref', 'memo');
          await run(declarePreferenceCommand, 'pref:memo', {
            id: prefId,
            data: { text: plan.companionMemo.trim(), tags: ['onboarding'], scope: {} },
            teach: true,
            research: true,
          }, 'learner.preference', prefId, 0, purpose);
        }
        if (res.rev === 0) {
          await run(configureResearch, 'research', { id: researchSettingsId, revision: 0, enabled: true }, 'companion.researchSettings', researchSettingsId, 0, researchPurpose).catch(() => {});
        } else if (res.retracted) {
          manifest.push({ factId: researchSettingsId, type: 'companion.researchSettings', priorRev: res.rev, priorRetracted: true });
        }
        await authorize().catch(() => {});
        const undoToken = `undo-ob-${requestId}`, expiresAtMs = now().getTime() + 10_000;
        await host.tx(tx => tx.withLearnerWrite(async tick => {
          if (usage) {
            await recordCompletedEffect(tx, tick, {
              ownerKind: 'session', ownerId: `onboarding:${requestId}`, stepKey: 'onboarding-setup', label: 'onboarding-setup',
              providerEffectId: `onboarding:${requestId}`, input: { requestId, mode: 'llm' },
              result: {
                model: usage.model, durationMs: usage.durationMs, route: 'onboarding-setup',
                ...(usage.reportedModel ? { reportedModel: usage.reportedModel } : {}),
                ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
                ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
              },
            });
          }
          await recordCompletedEffect(tx, tick, {
            ownerKind: 'session', ownerId: `onboarding:${undoToken}`, stepKey: 'onboarding-undo', label: 'onboarding-undo',
            input: { requestId, undoToken, expiresAtMs }, result: { manifest, undoneAtMs: null },
          });
        }));
        await ctx.emit('stage', { stage: 'done', status: 'done' });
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
      return host.tx(tx => tx.withLearnerWrite(async tick => {
        const { rows: [row] } = await tx.query<{ input: { expiresAtMs: number }; result: { manifest: ManifestEntry[]; undoneAtMs: number | null } }>(
          `SELECT input, result FROM effects WHERE learner_id=$1 AND owner_kind='session' AND owner_id=$2 AND step_key='onboarding-undo'`,
          [tx.learner, `onboarding:${undoToken}`],
        );
        if (!row) throw new RequestError(404, '未找到可撤回的初始化记录。');
        if (row.result.undoneAtMs !== null) return { ok: true as const, status: 'undone' as const, revertedCount: row.result.manifest.length };
        if (now().getTime() > Number(row.input.expiresAtMs)) throw new RequestError(409, '撤回时限（10 秒）已过，请在图谱或「我」页面中调整。', 'undo_expired');
        const created = row.result.manifest.filter(i => i.priorRev === 0 && !i.priorRetracted).map(i => i.factId);
        if (created.length) {
          await tx.query(`DELETE FROM fact_revs r USING facts f WHERE r.learner_id=$1 AND f.learner_id=$1 AND r.fact_id=f.id AND f.current_rev=1 AND f.type=ANY($3::text[]) AND f.id=ANY($2::text[])`, [tx.learner, created, deterministicTypes]);
          await tx.query(`DELETE FROM facts WHERE learner_id=$1 AND current_rev=1 AND type=ANY($3::text[]) AND id=ANY($2::text[])`, [tx.learner, created, deterministicTypes]);
        }
        for (const item of [...row.result.manifest].reverse()) {
          if (item.priorRev === 0 || item.priorRetracted) {
            await tx.query(
              item.priorRetracted
                ? `UPDATE facts SET retracted_rev=current_rev, access_epoch=access_epoch+1, changed_tick=$3 WHERE learner_id=$1 AND id=$2 AND retracted_rev IS NULL`
                : `UPDATE facts SET retracted_rev=current_rev, access_epoch=access_epoch+1, changed_tick=$3 WHERE learner_id=$1 AND id=$2 AND retracted_rev IS NULL AND (type<>ALL($4::text[]) OR current_rev=1)`,
              item.priorRetracted ? [tx.learner, item.factId, tick] : [tx.learner, item.factId, tick, deterministicTypes],
            );
          } else {
            await tx.query(`UPDATE facts SET current_rev=$3, retracted_rev=NULL, access_epoch=access_epoch+1, changed_tick=$4 WHERE learner_id=$1 AND id=$2`, [tx.learner, item.factId, item.priorRev, tick]);
            await tx.query(`DELETE FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND rev>$3`, [tx.learner, item.factId, item.priorRev]);
          }
        }
        await tx.query(`UPDATE effects SET result=jsonb_set(result,'{undoneAtMs}',to_jsonb($3::bigint)) WHERE learner_id=$1 AND owner_kind='session' AND owner_id=$2 AND step_key='onboarding-undo'`, [tx.learner, `onboarding:${undoToken}`, now().getTime()]);
        return { ok: true as const, status: 'undone' as const, revertedCount: row.result.manifest.length };
      }));
    },
  };
}
