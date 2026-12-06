import { randomUUID } from 'node:crypto';
import {
  commandId, factId, listActiveFactsByTypes, listFactsStatus, stableId,
  type CommandHooks, type CommandId, type Db, type DbTransaction, type DurableJobHandler,
  type FactChange, type FactId, type Json, type ReadTransaction, type Revision, type Tick,
} from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { recordCompletedEffect } from '../../kernel/src/work/index.ts';
import { isLocalZeroCostProvider } from '../../executors/teaching/authoring-shared.ts';
import { buildManualOnboardingPlan, parseOnboardingInput, runOnboardingSkill } from '../../executors/teaching/skills/onboarding-skill.ts';
import { configureResearch, researchPurpose } from '../../modules/companion/research.ts';
import { declarePreferenceCommand } from '../../modules/learner/preference-values.ts';
import { knowledgeNameId, normalizeKnowledgeName } from '../../modules/content/knowledge-entity.ts';
import { setStudyGoal } from '../../modules/plan/goal-values.ts';
import { planRule } from '../../modules/plan/rules.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { clientRequest, RequestError } from './endpoint-kit.ts';
import { parseRequest, purpose, researchSettingsId, studioHost } from './identity.ts';
import { loadSettings, syncWorkspaceRouteAuthorization, type ProviderSettings } from './settings.ts';
import { readOnboardingAssetCounts, readOnboardingGoalAndExamCount } from './studio-reads.ts';

type ManifestEntry = { factId: string; type: string; priorRev: number; priorRetracted?: boolean };
type Options = { hooks?: CommandHooks; loadProvider?: () => Promise<ProviderSettings>; now?: () => Date; authorizeModel?: () => Promise<void> };
type OnboardingFactRow = {
  readonly type: string; readonly current_rev: number; readonly purpose: string[]; readonly sticky: boolean;
  readonly retracted_rev: number | null; readonly rev_data: unknown; readonly rev_purpose: string[] | null; readonly rev_sticky: boolean | null;
};
type RevisionWrite = {
  readonly id: FactId; readonly expectedRev: number; readonly kind: 'value' | 'retraction';
  readonly data: Json; readonly purpose: readonly string[]; readonly sticky: boolean; readonly commandId: CommandId;
};

async function readFactState(tx: ReadTransaction, id: string, rev?: number): Promise<OnboardingFactRow | undefined> {
  const { rows: [row] } = await tx.query<OnboardingFactRow>(
    `SELECT f.type, f.current_rev, f.purpose, f.sticky, f.retracted_rev,
            r.data AS rev_data, r.purpose AS rev_purpose, r.sticky AS rev_sticky
     FROM facts f LEFT JOIN LATERAL (
       SELECT data, purpose, sticky FROM fact_revs
       WHERE learner_id=f.learner_id AND fact_id=f.id
         AND (($3::integer IS NOT NULL AND rev=$3) OR ($3::integer IS NULL AND kind='value'))
       ORDER BY rev DESC LIMIT 1
     ) r ON true WHERE f.learner_id=$1 AND f.id=$2`,
    [tx.learner, id, rev ?? null],
  );
  return row;
}

async function appendFactRevision(tx: DbTransaction, tick: Tick, p: RevisionWrite): Promise<Revision | null> {
  const nextRev = p.expectedRev + 1;
  const updated = await tx.query(
    `UPDATE facts SET current_rev=$3, purpose=$4::text[], sticky=$5, retracted_rev=$6, access_epoch=access_epoch+1, changed_tick=$7
     WHERE learner_id=$1 AND id=$2 AND current_rev=$8`,
    [tx.learner, p.id, nextRev, [...p.purpose], p.sticky, p.kind === 'retraction' ? nextRev : null, tick, p.expectedRev],
  );
  if (updated.rowCount !== 1) return null;
  await tx.insert('fact_revs', {
    learner_id: tx.learner, fact_id: p.id, rev: nextRev, data: JSON.stringify(p.data), purpose: [...p.purpose],
    sticky: p.sticky, source_derivation_id: null, kind: p.kind, author: 'learner', command_id: p.commandId, tick, corrects_rev: p.expectedRev,
  });
  return nextRev as Revision;
}

const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
const day = (now: Date, tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(now);
const hasConfiguredModel = (p: ProviderSettings | undefined) => Boolean(
  p && p.baseUrl && (p.apiKey.trim() || (
    isLocalZeroCostProvider(p) &&
    !(p.activeProviderId === 'default' && p.baseUrl === 'http://127.0.0.1:3425/v1' && !process.env.MANGEKYO_LLM_BASE_URL && p.providers.some(i => i.id === 'default' && !i.credentialRevision))
  )),
);

export function openOnboarding(db: Db, modules: { plan: LoadedModule; content: LoadedModule; companion: LoadedModule; learner?: LoadedModule }, options: Options = {}) {
  const host = studioHost(db);
  const hooks = options.hooks ?? createStudioCommandHooks();
  const send = host.boundHandler([modules.plan, modules.content, modules.companion, ...(modules.learner ? [modules.learner] : [])], hooks);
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
          listActiveFactsByTypes(tx, { types: ['learner.preference', 'companion.claim'], purpose, limit: 500 }),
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
          const nameId = await knowledgeNameId('concept', c.title);
          const lookup = await host.snapshot(async tx => {
            const { rows: [row] } = await tx.query<{
              name_rev: number;
              name_retracted: number | null;
              asset_id: FactId | null;
              asset_rev: Revision | null;
              asset_epoch: string | null;
            }>(
              `SELECT n.current_rev AS name_rev, n.retracted_rev AS name_retracted,
                      CASE WHEN n.retracted_rev IS NULL AND a.retracted_rev IS NULL AND a.purpose && ARRAY['teaching','all'] THEN a.id END AS asset_id,
                      a.current_rev AS asset_rev, a.access_epoch::text AS asset_epoch
               FROM facts n
               LEFT JOIN fact_revs nr ON nr.learner_id=n.learner_id AND nr.fact_id=n.id AND nr.rev=n.current_rev
               LEFT JOIN facts a ON a.learner_id=n.learner_id AND a.id=nr.data->>'entityId'
               WHERE n.learner_id=$1 AND n.id=$2`,
              [tx.learner, nameId],
            );
            if (row?.asset_id && row.asset_rev !== null && row.asset_epoch !== null) {
              return { kind: 'active' as const, active: { id: row.asset_id, rev: row.asset_rev, epoch: row.asset_epoch } };
            }
            return row && row.name_retracted !== null
              ? { kind: 'retracted' as const, nameRev: row.name_rev }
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
            const restored = await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
              const [existingAsset] = await listFactsStatus(tx, [id]);
              if (existingAsset) return { rev: existingAsset.currentRev as Revision, epoch: existingAsset.accessEpoch, namePriorRev: lookup.nameRev };
              const nameRow = await readFactState(tx, nameId);
              if (!nameRow || nameRow.retracted_rev === null) return null;
              const allowedPurpose = ['storage', 'teaching'];
              const cmdId = commandId(stableId('ob-cmd', requestId, 'content.restoreKnowledgeEntity', `c:${i}`));
              const assetData = {
                kind: 'concept', title: c.title, aliases: [], merged_into: null,
                blocks: summary ? [{ id: 'summary', parentId: null, body: { kind: 'text', text: summary } }] : [],
                basis: [{ id: src.id, rev: src.rev, epoch: src.accessEpoch, type: 'content.asset' }],
              };
              await tx.insert('facts', {
                learner_id: tx.learner, id, type: 'content.asset', current_rev: 1, access_epoch: 0,
                purpose: allowedPurpose, sticky: false, retracted_rev: null, created_tick: tick, changed_tick: tick,
              });
              await tx.insert('fact_revs', {
                learner_id: tx.learner, fact_id: id, rev: 1, data: JSON.stringify(assetData), purpose: allowedPurpose,
                sticky: false, source_derivation_id: null, kind: 'value', author: 'learner', command_id: cmdId, tick, corrects_rev: null,
              });
              const nextNameRev = await appendFactRevision(tx, tick, {
                id: nameId, expectedRev: nameRow.current_rev, kind: 'value',
                data: { kind: 'concept', normalized: normalizeKnowledgeName(c.title), entityId: id },
                purpose: allowedPurpose, sticky: nameRow.sticky, commandId: cmdId,
              });
              if (nextNameRev === null) throw new Error('Fact update conflict');
              await hooks.onFactsChanged(tx, tick, [
                { ref: { learner: tx.learner, id, rev: 1 as Revision }, factType: 'content.asset', kind: 'create' },
                { ref: { learner: tx.learner, id: nameId, rev: nextNameRev }, factType: 'content.knowledgeName', kind: 'correct' },
              ]);
              return { rev: 1 as Revision, epoch: '0', namePriorRev: nameRow.current_rev };
            }));
            if (restored) {
              if (!seen.has(id)) {
                seen.add(id);
                manifest.push({ factId: id, type: 'content.knowledgeEntity', priorRev: 0 });
              }
              if (!seen.has(nameId)) {
                seen.add(nameId);
                manifest.push({ factId: nameId, type: 'content.knowledgeName', priorRev: restored.namePriorRev, priorRetracted: true });
              }
              concepts.set(c.key, { id, rev: restored.rev, accessEpoch: restored.epoch });
            }
            continue;
          }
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
        const res = await host.snapshot(async tx => {
          const [status] = await listFactsStatus(tx, [researchSettingsId]);
          return { rev: status?.currentRev ?? 0, retracted: Boolean(status && status.retractedRev !== null) };
        });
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
          const priorRev = await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
            const current = await readFactState(tx, researchSettingsId);
            if (!current || current.retracted_rev === null) return null;
            const restoredPurpose = current.rev_purpose?.length ? current.rev_purpose : (current.purpose.length ? current.purpose : [researchPurpose]);
            const restoredSticky = current.rev_sticky ?? current.sticky;
            const restoredData: Json = current.rev_data && typeof current.rev_data === 'object' && !Array.isArray(current.rev_data)
              ? { ...(current.rev_data as Record<string, Json>), enabled: true }
              : { enabled: true, coordinatorRef: randomUUID() };
            const nextRev = await appendFactRevision(tx, tick, {
              id: researchSettingsId, expectedRev: current.current_rev, kind: 'value', data: restoredData,
              purpose: restoredPurpose, sticky: restoredSticky, commandId: commandId(stableId('ob-restore-research', requestId)),
            });
            if (nextRev === null) throw new Error('Fact update conflict');
            await hooks.onFactsChanged(tx, tick, [
              { ref: { learner: tx.learner, id: researchSettingsId, rev: nextRev }, factType: 'companion.researchSettings', kind: 'correct' },
            ]);
            return current.current_rev;
          }));
          if (priorRev !== null && !seen.has(researchSettingsId)) {
            seen.add(researchSettingsId);
            manifest.push({ factId: researchSettingsId, type: 'companion.researchSettings', priorRev, priorRetracted: true });
          }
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
      return host.lockedTx(tx => tx.withLearnerWrite(async tick => {
        const { rows: [row] } = await tx.query<{ input: { expiresAtMs: number }; result: { manifest: ManifestEntry[]; undoneAtMs: number | null } }>(
          `SELECT input, result FROM effects WHERE learner_id=$1 AND owner_kind='session' AND owner_id=$2 AND step_key='onboarding-undo'`,
          [tx.learner, `onboarding:${undoToken}`],
        );
        if (!row) throw new RequestError(404, '未找到可撤回的初始化记录。');
        if (row.result.undoneAtMs !== null) return { ok: true as const, status: 'undone' as const, revertedCount: row.result.manifest.length };
        if (now().getTime() > Number(row.input.expiresAtMs)) throw new RequestError(409, '撤回时限（10 秒）已过，请在图谱或「我」页面中调整。', 'undo_expired');
        const undoCmdId = commandId(stableId('ob-undo', undoToken));
        const changes: FactChange[] = [];
        for (const item of [...row.result.manifest].reverse()) {
          const retract = item.priorRev === 0 || item.priorRetracted;
          const current = await readFactState(tx, item.factId, retract ? undefined : item.priorRev);
          if (!current) continue;
          const targetId = factId(item.factId);
          if (retract) {
            if (current.retracted_rev !== null) continue;
            const nextRev = await appendFactRevision(tx, tick, {
              id: targetId, expectedRev: current.current_rev, kind: 'retraction',
              data: null, purpose: current.purpose, sticky: current.sticky, commandId: undoCmdId,
            });
            if (nextRev !== null) {
              changes.push({ ref: { learner: tx.learner, id: targetId, rev: nextRev }, factType: current.type, kind: 'retract' });
            }
          } else if (current.rev_purpose !== null && current.rev_sticky !== null) {
            const nextRev = await appendFactRevision(tx, tick, {
              id: targetId, expectedRev: current.current_rev, kind: 'value',
              data: current.rev_data as Json, purpose: current.rev_purpose, sticky: current.rev_sticky, commandId: undoCmdId,
            });
            if (nextRev !== null) {
              changes.push({ ref: { learner: tx.learner, id: targetId, rev: nextRev }, factType: current.type, kind: 'correct' });
            }
          }
        }
        if (changes.length) await hooks.onFactsChanged(tx, tick, changes);
        await tx.query(`UPDATE effects SET result=jsonb_set(result,'{undoneAtMs}',to_jsonb($3::bigint)) WHERE learner_id=$1 AND owner_kind='session' AND owner_id=$2 AND step_key='onboarding-undo'`, [tx.learner, `onboarding:${undoToken}`, now().getTime()]);
        return { ok: true as const, status: 'undone' as const, revertedCount: row.result.manifest.length };
      }));
    },
  };
}
