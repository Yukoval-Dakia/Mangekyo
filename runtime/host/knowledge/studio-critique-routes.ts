import type { CompletionTransport } from '@mangekyo/executor-llm-transport';
import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import {
  runStudioCritiqueSkill, type StudioCritiqueSkillInput, type StudioCritiqueSkillOutput,
} from '../../../executors/teaching/skills/studio-critique-skill.ts';
import { readCurrentValueDerivations, revalidateManifest } from '../../../kernel/src/derivations/revalidate.ts';
import {
  commandId, factId, listActiveFactsByTypes, listEffectReceipts, parseManifest, readCurrentFactValues, recordCompletedEffect,
  type Db, type DbTransaction, type Json, type ReadTransaction,
} from '../../../kernel/src/host-api.ts';
import { ownWordsClaimType } from '../../../modules/activity/takeaway-values.ts';
import { workbookAttempt, workbookAttemptType } from '../../../modules/activity/views/workbook-values.ts';
import {
  allowedNextCritiqueLayers, applyStudioProjectAction, buildStudioSummaryMarkdown, computeDraftRevisionDiff,
  noFullRewriteGuard, parseStudioProject, recordVoiceHabit,
  type CritiqueLayer, type ReaderLens, type StudioAnchorAnnotation, type StudioProject, type VoiceHabitRecord,
} from '../../../modules/content/views/critique-project.ts';
import {
  buildCraftFirstHelpSlice, createSoloFlightSession, deriveAutonomyReadiness, selectSelfCheckLensItems,
  STUCK_POINT_OPTIONS, type SelfCheckFlawInput,
} from '../../../modules/learner/autonomy-fading.ts';
import {
  assertCuriosityWildernessPure, CURIOSITY_PURPOSE, formatRealityLens, manageOpenQuestionCommand, openQuestionType,
  parseOpenQuestion, selectCuriosityEcho, type CuriosityNote,
} from '../../../modules/learner/curiosity-isolation.ts';
import { playbookType } from '../../../modules/learner/playbook.ts';
import { forecastType, type RetentionForecast } from '../../../modules/learner/views/retention.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { RoutePack } from '../core/context.ts';
import { RequestError, resolveAuthorizedProvider } from '../core/endpoint-kit.ts';
import { stableId, studioHost, studioLearner, studioModule } from '../core/identity.ts';

export interface StudioCritiqueRouteDeps {
  readonly db: Db;
  readonly loadProvider?: () => Promise<ProviderSettings | null>;
  readonly transport?: CompletionTransport;
}

const STUDIO_OWNER = stableId('studio-critique-v1', studioLearner);
const CURIOSITY_OWNER = stableId('curiosity-wilderness-v1', studioLearner);

const appendEffect = (tx: DbTransaction, ownerId: string, stepKey: string, label: string, payload: unknown) =>
  tx.withLearnerWrite(tick =>
    recordCompletedEffect(tx, tick, { ownerKind: 'session', ownerId, stepKey, label, input: payload as Json, result: payload as Json }),
  );
const readEffects = async <T>(tx: ReadTransaction, ownerId: string, label: string): Promise<readonly T[]> =>
  [...(await listEffectReceipts(tx, { ownerKind: 'session', ownerId, labels: [label] }))].reverse().map(row => row.result as T);
const optNum = (params: URLSearchParams, key: string) => (params.has(key) ? Number(params.get(key)) : null);
const splitList = (raw: string | null, sep: string | RegExp) => (raw ?? '').split(sep).map(s => s.trim()).filter(Boolean);
const toStringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(v => String(v).trim()).filter(Boolean) : typeof value === 'string' ? splitList(value, /[\n;；]+/) : [];

const enrichProject = (project: StudioProject) => ({
  ...project,
  summaryMarkdown: buildStudioSummaryMarkdown(project),
  latestDiff: project.drafts.length >= 2 ? computeDraftRevisionDiff(project.drafts.at(-2)!, project.drafts.at(-1)!) : null,
  allowedNextLayers: allowedNextCritiqueLayers(project),
});

async function loadStudioState(tx: ReadTransaction) {
  const [rawProjects, habits] = await Promise.all([
    readEffects<unknown>(tx, STUDIO_OWNER, 'studio-project'),
    readEffects<VoiceHabitRecord>(tx, STUDIO_OWNER, 'voice-habit'),
  ]);
  const byId = new Map(rawProjects.map(raw => {
    const project = parseStudioProject(raw);
    return [project.id, project] as const;
  }));
  return { projects: [...byId.values()].map(enrichProject), habits };
}

const CRITIQUE_FALLBACK_PROMPTS: Record<CritiqueLayer, { obs: string; q: string }> = {
  macro: { obs: '主干与开篇切入的张力还可再明确。', q: '这一段是否直接承接了你的已定主干？' },
  meso: { obs: '段间过渡或模块接口的因果衔接偏紧。', q: '下一段或模块依赖的最小前提是什么？' },
  micro: { obs: '局部措辞或命名还可更贴近读者预期。', q: '有没有更具体而不失个人语气的说法？' },
};

function fitAnnotationsToRewriteGuard(
  draftBody: string,
  layer: CritiqueLayer,
  title: string,
  annotations: readonly StudioAnchorAnnotation[],
): { annotations: StudioAnchorAnnotation[]; degraded: boolean } {
  const combined = annotations.map(a => `${a.observation} ${a.promptQuestion}`).join('\n');
  const allOk =
    annotations.length > 0 &&
    noFullRewriteGuard(draftBody, combined).allowed &&
    annotations.every(a => noFullRewriteGuard(draftBody, `${a.observation} ${a.promptQuestion}`).allowed);
  if (allOk) return { annotations: [...annotations], degraded: false };
  const first = annotations[0];
  const fallback = CRITIQUE_FALLBACK_PROMPTS[layer];
  const quote = first?.quote?.trim().slice(0, 60) || draftBody.split(/\r?\n/).find(l => l.trim())?.trim().slice(0, 60) || title;
  const observation = fallback.obs.slice(0, 22);
  const promptQuestion = fallback.q.slice(0, 24);
  return {
    degraded: true,
    annotations: [{ id: first?.id || `anchor-${layer}-1`, layer, quote, observation, promptQuestion }],
  };
}
const LENS_NAMES: Record<ReaderLens, string> = { reviewer: '审稿人', layperson: '外行读者', future_maintainer: '半年后维护者' };

function buildFallbackSkillOutput(input: StudioCritiqueSkillInput): StudioCritiqueSkillOutput {
  if (input.action === 'pressure_test') {
    const goal = input.briefGoal.slice(0, 60);
    return { action: 'pressure_test', pressureTestQuestions: [`围绕「${goal}」，如果删掉你最依赖的那个论据或模块，主干是否还成立？`] };
  }
  if (input.action === 'layered_critique') {
    const layer = input.critiqueLayer ?? 'macro';
    const quote = (input.draftBody ?? '').split(/\r?\n/).find(l => l.trim())?.trim().slice(0, 60) || input.title;
    const { obs: observation, q: promptQuestion } = CRITIQUE_FALLBACK_PROMPTS[layer];
    return { action: 'layered_critique', layer, annotations: [{ id: `fallback-${layer}-1`, quote, observation, promptQuestion }] };
  }
  if (input.action === 'specimen_dissection') {
    return {
      action: 'specimen_dissection',
      structuralContrast: '范本先立住具体切面再推进转折，当前卡点段落偏早收束结论。',
      counterfactualPrompt: '若保留你自己的语气，只调整这一处起手顺序，节奏会怎么变？',
    };
  }
  const lens = LENS_NAMES[input.readerLens ?? 'reviewer'];
  const spine = input.spineSummary ?? input.briefGoal;
  return { action: 'reader_lens', readerLensNote: `以${lens}视角回读：请重点核对主干目标「${spine}」是否在首尾都能被一眼看懂。` };
}

type SkillCallResult = { output: StudioCritiqueSkillOutput; skillSource: 'llm' | 'fallback'; degraded: boolean; degradedReason?: string };
const skillMetaOf = (res: SkillCallResult, extra?: Record<string, unknown>) => ({
  skillSource: res.skillSource,
  degraded: res.degraded,
  ...(res.degradedReason ? { degradedReason: res.degradedReason } : {}),
  ...extra,
});
const wrapProjectOp = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, error instanceof Error ? error.message : '作品操作无效。');
  }
};

async function invokeStudioSkill(deps: StudioCritiqueRouteDeps, input: StudioCritiqueSkillInput): Promise<SkillCallResult> {
  const fallback = (degradedReason: string): SkillCallResult => ({
    output: buildFallbackSkillOutput(input), skillSource: 'fallback', degraded: true, degradedReason,
  });
  const route = await resolveAuthorizedProvider({
    task: 'companion', ...(deps.loadProvider ? { loadProvider: deps.loadProvider } : {}),
  }).catch(() => null);
  if (!route) return fallback('未配置可用教学模型，已干净降级为本地结构检查。');
  try {
    const output = await runStudioCritiqueSkill(input, {
      provider: route.provider, ...(deps.transport ? { transport: deps.transport } : {}),
    });
    return { output, skillSource: 'llm', degraded: false };
  } catch (error) {
    const detail = error instanceof Error ? `（${error.message}）` : '';
    return fallback(`模型精评暂不可用${detail}，已降级为本地结构检查。`);
  }
}

const STAGE_TO_FLAW: Partial<Record<string, { kind: SelfCheckFlawInput['kind']; hint: string }>> = {
  expression: { kind: 'unit', hint: '先快速核对单位、量纲与最终表达格式是否闭合。' },
  execution: { kind: 'sign_check', hint: '回查关键移项与正负号是否前后一致。' },
  reading: { kind: 'dimension', hint: '重看题干条件与量纲限制，确认没有漏读约束。' },
  modeling: { kind: 'extreme_case', hint: '代入极值或特例检验当前模型边界是否合理。' },
  strategy: { kind: 'conceptual', hint: '核对所选方法是否满足题设前提。' },
};

async function readRealAutonomyEvidence(tx: ReadTransaction, nowMs: number) {
  const rawForecasts = await readCurrentValueDerivations<RetentionForecast>(tx, forecastType, 40);
  const validForecasts: RetentionForecast[] = [];
  for (const row of rawForecasts) {
    const method = row.value.kind === 'value' ? `${row.value.value.method.id}@${row.value.value.method.version}` : '';
    if (method !== 'cognition@6.1' && !row.deriver.includes('cognition@6.1')) continue;
    try {
      const verdict = await revalidateManifest(tx, parseManifest(row.manifest));
      if (verdict.kind === 'valid' && row.value.kind === 'value') validForecasts.push(row.value.value);
    } catch {
      continue;
    }
  }
  const indepObs = new Map<string, { at: string; result: 'correct' | 'incorrect'; errorStage?: string }>();
  for (const fc of validForecasts) {
    for (const obs of fc.input.observations ?? []) {
      if (obs.exposure.kind !== 'independent' || (obs.result !== 'correct' && obs.result !== 'incorrect')) continue;
      const key = `${obs.submission.id}:${obs.submission.rev}:${fc.input.target.itemId}`;
      if (!indepObs.has(key)) {
        indepObs.set(key, { at: obs.submittedAt, result: obs.result, ...(obs.errorStage ? { errorStage: obs.errorStage } : {}) });
      }
    }
  }
  const sortedObs = [...indepObs.values()].sort((a, b) => a.at.localeCompare(b.at));
  let [streak, consecutiveFailures] = [0, 0];
  for (let i = sortedObs.length - 1; i >= 0; i -= 1) {
    if (sortedObs[i]!.result === 'correct') {
      if (consecutiveFailures === 0) streak += 1;
      else break;
    } else if (streak === 0) consecutiveFailures += 1;
    else break;
  }
  const recent = sortedObs.slice(-12);
  let recentCount = recent.length;
  let recentAccuracy = recentCount > 0 ? recent.filter(o => o.result === 'correct').length / recentCount : 0;

  if (recentCount === 0 && validForecasts.length > 0) {
    const probs = validForecasts.flatMap(fc =>
      fc.estimate.kind === 'probabilistic' && (fc.estimate.controlState?.n_indep ?? 0) > 0
        ? [{ n: fc.estimate.controlState!.n_indep, p: fc.estimate.masteryProb ?? fc.estimate.probability }]
        : [],
    );
    if (probs.length > 0) {
      recentCount = probs.reduce((sum, item) => sum + item.n, 0);
      recentAccuracy = probs.reduce((sum, item) => sum + item.p, 0) / probs.length;
      if (recentAccuracy >= 0.75) streak = Math.min(recentCount, Math.round(recentCount * recentAccuracy));
    }
  }

  const readFactVals = async (types: readonly string[], limit = 20) => {
    const { rows } = await listActiveFactsByTypes(tx, { types, purpose: 'storage', limit });
    return rows.length ? readCurrentFactValues(tx, rows.map(r => r.id)) : [];
  };
  const [careRows, goalRows, tacticRows, attemptRows] = await Promise.all([
    readFactVals(['companion.carePause'], 5), readFactVals(['plan.goal', 'activity.studyGoal'], 10),
    readFactVals([playbookType, ownWordsClaimType], 20), readFactVals([workbookAttemptType], 12),
  ]);
  const carePaused = careRows.some(r => {
    const d = r.value as { active?: unknown; resumedAt?: unknown } | null;
    return d?.active !== false && !d?.resumedAt;
  });
  let hoursToExam: number | null = null;
  for (const r of goalRows) {
    const d = r.value as { deadline?: unknown; targetDate?: unknown; examDate?: unknown } | null;
    const raw = [d?.examDate, d?.deadline, d?.targetDate].find((v): v is string => typeof v === 'string' && Boolean(v.trim()));
    const ts = raw ? Date.parse(raw) : Number.NaN;
    if (Number.isFinite(ts) && ts > nowMs) {
      const hrs = (ts - nowMs) / 3_600_000;
      hoursToExam = hoursToExam === null ? hrs : Math.min(hoursToExam, hrs);
    }
  }
  const tactics = tacticRows.flatMap(r => {
    const d = r.value as { strategy_steps?: unknown; text?: unknown } | null;
    const step = Array.isArray(d?.strategy_steps) && typeof d.strategy_steps[0] === 'string' ? d.strategy_steps[0].trim() : '';
    const txt = step || (typeof d?.text === 'string' ? d.text.trim() : '');
    return txt ? [txt] : [];
  });
  const flaws: SelfCheckFlawInput[] = [];
  const pushFlaw = (stage: string | undefined, id: string, location: string) => {
    const mapped = stage ? STAGE_TO_FLAW[stage] : undefined;
    if (mapped) flaws.push({ id, kind: mapped.kind, location, promptHint: mapped.hint });
  };
  for (const fc of validForecasts) {
    const stage = fc.estimate.kind === 'probabilistic' ? fc.estimate.controlState?.dominant_error_stage : undefined;
    pushFlaw(stage, `c61-${fc.input.target.itemId}`, `高频易错点（${fc.input.target.itemId}）`);
  }
  for (const r of attemptRows) {
    let parsed: ReturnType<typeof workbookAttempt>;
    try {
      parsed = workbookAttempt(r.value);
    } catch {
      continue;
    }
    for (const fb of parsed.feedback) {
      if (fb.result === 'incorrect' || fb.result === 'partial') {
        pushFlaw(fb.errorStage, `${r.id}:${fb.questionId}`, `${parsed.paper.title} · ${fb.questionId}`);
      }
    }
  }
  return {
    forecastCount: validForecasts.length, streak, recentAccuracy, recentCount, consecutiveFailures,
    carePaused, hoursToExam, tactics: [...new Set(tactics)].slice(0, 6), flaws,
  };
}

export function createStudioCritiqueRoutePack(deps: StudioCritiqueRouteDeps): RoutePack {
  const host = studioHost(deps.db);
  return kit => {
    kit.get('/api/studio-critique/projects', () => host.snapshot(loadStudioState));
    kit.post('/api/studio-critique/projects', async input => {
      const nowIso = new Date().toISOString();
      const op = String(input.op ?? 'create');
      if (op === 'voice_habit') {
        return host.lockedTx(tx => wrapProjectOp(async () => {
          const habits = await readEffects<VoiceHabitRecord>(tx, STUDIO_OWNER, 'voice-habit');
          const latest = recordVoiceHabit(habits, {
            id: typeof input.id === 'string' && input.id.trim() ? input.id.trim() : stableId('habit', nowIso),
            trait: String(input.trait ?? ''), guardrailNote: String(input.guardrailNote ?? ''),
            evidenceProjectIds: toStringList(input.evidenceProjectIds), observedAt: nowIso,
          }).at(-1)!;
          await appendEffect(tx, STUDIO_OWNER, `habit:${latest.id}:${nowIso}`, 'voice-habit', latest);
          return { habit: latest };
        }));
      }

      const existing = typeof input.id === 'string'
        ? await host.snapshot(async tx => (await loadStudioState(tx)).projects.find(p => p.id === input.id))
        : undefined;
      let normalizedInput: Record<string, unknown> = { ...input };
      let skillMeta: Record<string, unknown> = {};
      const base = existing ? { projectKind: existing.kind, title: existing.title, briefGoal: existing.brief.goal, now: nowIso } : null;

      if (op === 'lock_spine') {
        normalizedInput = {
          ...input, op: 'lock_spine', thesisOrGoal: String(input.thesisOrGoal ?? input.thesis ?? ''),
          structureNodes: toStringList(input.structureNodes), counterTensions: toStringList(input.counterTensions),
        };
      } else if (op === 'pressure_test' && existing && base && (!input.question || !String(input.question).trim())) {
        const res = await invokeStudioSkill(deps, { ...base, action: 'pressure_test' });
        normalizedInput = { ...input, question: res.output.pressureTestQuestions?.[0] ?? '' };
        skillMeta = skillMetaOf(res);
      } else if (op === 'critique' && existing && base && (!Array.isArray(input.annotations) || input.annotations.length === 0)) {
        const latestDraft = existing.drafts.at(-1);
        if (!latestDraft) throw new RequestError(400, '尚无草稿版本，无法附加分层红笔批注。');
        const allowed = allowedNextCritiqueLayers(existing);
        const layer = (typeof input.layer === 'string' ? input.layer : allowed[0] ?? 'macro') as CritiqueLayer;
        if (!allowed.includes(layer)) {
          throw new RequestError(400, `分层红笔须遵循 Macro → Meso → Micro 顺序，当前可选：${allowed.join(' / ')}。`);
        }
        const res = await invokeStudioSkill(deps, {
          ...base, action: 'layered_critique', draftBody: latestDraft.body, critiqueLayer: layer,
          ...(existing.spine?.thesisOrGoal ? { spineSummary: existing.spine.thesisOrGoal } : {}),
          ...(latestDraft.codeSandbox ? { codeSandboxReport: latestDraft.codeSandbox } : {}),
        });
        const rawAnnotations: StudioAnchorAnnotation[] = (res.output.annotations ?? []).map(a => ({ ...a, layer }));
        const fitted = fitAnnotationsToRewriteGuard(latestDraft.body, layer, existing.title, rawAnnotations);
        normalizedInput = { ...input, layer, annotations: fitted.annotations };
        skillMeta = skillMetaOf(res, {
          ...(fitted.degraded ? { rewriteGuardDegraded: true } : {}),
          ...(res.output.codeSandboxSummary ? { codeSandboxSummary: res.output.codeSandboxSummary } : {}),
          ...(res.output.readabilityNotes ? { readabilityNotes: res.output.readabilityNotes } : {}),
        });
      } else if (op === 'lens' && existing && base && input.lens != null && existing.drafts.length > 0) {
        const res = await invokeStudioSkill(deps, {
          ...base, action: 'reader_lens', draftBody: existing.drafts.at(-1)!.body, readerLens: String(input.lens) as ReaderLens,
          ...(existing.spine?.thesisOrGoal ? { spineSummary: existing.spine.thesisOrGoal } : {}),
        });
        skillMeta = skillMetaOf(res, { readerLensNote: res.output.readerLensNote });
      } else if (op === 'specimen' && existing && base) {
        const spec = (input.specimen ?? {}) as Record<string, unknown>;
        if (!spec.structuralContrast || !spec.counterfactualPrompt) {
          const mentorExcerpt = String(spec.mentorExcerpt ?? input.mentorExcerpt ?? '');
          const learnerStuckExcerpt = String(spec.learnerStuckExcerpt ?? input.learnerStuckExcerpt ?? existing.drafts.at(-1)?.body ?? '');
          const res = await invokeStudioSkill(deps, { ...base, action: 'specimen_dissection', mentorExcerpt, learnerStuckExcerpt });
          normalizedInput = {
            ...input,
            specimen: {
              specimenId: String(spec.specimenId ?? stableId('specimen', nowIso)),
              specimenTitle: String(spec.specimenTitle ?? '范本解剖'),
              mentorExcerpt, learnerStuckExcerpt, tag: 'mentor_specimen',
              structuralContrast: res.output.structuralContrast ?? '', counterfactualPrompt: res.output.counterfactualPrompt ?? '',
            },
          };
          skillMeta = skillMetaOf(res);
        }
      }

      return host.lockedTx(tx => wrapProjectOp(async () => {
        const current = typeof input.id === 'string' ? (await loadStudioState(tx)).projects.find(p => p.id === input.id) : undefined;
        const updated = applyStudioProjectAction(
          current, normalizedInput, nowIso, stableId('studio-proj', nowIso, String(input.title ?? '')),
        );
        await appendEffect(tx, STUDIO_OWNER, `proj:${updated.id}:${nowIso}`, 'studio-project', updated);
        return { project: enrichProject(updated), ...(op === 'lock_spine' ? { spine: updated.spine } : {}), ...skillMeta };
      }));
    }, 201);

    kit.get('/api/curiosity/wilderness', (_p, { searchParams: sp }) =>
      host.snapshot(async tx => {
        const notes = await readEffects<CuriosityNote>(tx, CURIOSITY_OWNER, 'curiosity-note');
        const keywords = splitList(sp.get('keywords'), ',');
        const echo = keywords.length
          ? selectCuriosityEcho(notes, { keywords, nowIso: new Date().toISOString(), hoursToNearestExam: optNum(sp, 'hoursToExam') })
          : null;
        return {
          purpose: CURIOSITY_PURPOSE, isolatedFromCognition: true, notes, echo,
          realityLens: formatRealityLens({ concept: sp.get('concept') ?? '', everydayContact: sp.get('contact') }),
        };
      }),
    );
    kit.post('/api/curiosity/wilderness', input =>
      host.lockedTx(async tx => {
        const nowIso = new Date().toISOString();
        const note = assertCuriosityWildernessPure({
          ...input, id: typeof input.id === 'string' && input.id ? input.id : stableId('curiosity', nowIso), createdAt: nowIso,
        });
        await appendEffect(tx, CURIOSITY_OWNER, `note:${note.id}`, 'curiosity-note', note);
        return { note };
      }), 201,
    );

    kit.get('/api/me/open-questions', () =>
      host.snapshot(async tx => {
        const { rows } = await listActiveFactsByTypes(tx, { types: [openQuestionType], purpose: CURIOSITY_PURPOSE, limit: 20 });
        const values = await readCurrentFactValues(tx, rows.map(row => row.id));
        return { purpose: CURIOSITY_PURPOSE, questions: values.map(row => ({ id: row.id, ...parseOpenQuestion(row.value) })) };
      }),
    );
    kit.post('/api/me/open-questions', async input => {
      const now = new Date().toISOString();
      const id = factId(
        typeof input.id === 'string' && input.id.trim() ? input.id.trim() : stableId('open-q', now, String(input.question ?? '')),
      );
      return host.boundHandler([await studioModule('learner')], createStudioCommandHooks())({
        type: manageOpenQuestionCommand, purpose: CURIOSITY_PURPOSE,
        id: commandId(stableId('cmd-open-q', id, now)), input: { ...input, id, now },
      });
    }, 201);

    kit.get('/api/learner/autonomy-readiness', (_p, { searchParams: sp }) =>
      host.snapshot(async tx => {
        const domain = sp.get('domain') || 'general';
        const now = new Date();
        const real = await readRealAutonomyEvidence(tx, now.getTime());
        const guard = {
          localHour: optNum(sp, 'hour') ?? now.getHours() + now.getMinutes() / 60,
          hoursToExam: optNum(sp, 'hoursToExam') ?? real.hoursToExam,
          carePaused: real.carePaused || sp.get('carePaused') === '1',
          consecutiveFailures: real.consecutiveFailures,
        };
        const decision = deriveAutonomyReadiness({
          domain, independentSolveStreak: real.streak, recentIndependentAccuracy: real.recentAccuracy,
          recentAttemptCount: real.recentCount, craftCardTactics: real.tactics,
        }, guard, sp.get('override') === 'full_support' ? 'full_support' : 'auto');
        return {
          decision,
          craftFirst: buildCraftFirstHelpSlice(decision, real.tactics),
          selfCheckLens: selectSelfCheckLensItems(real.flaws),
          soloFlight: createSoloFlightSession({ domain, durationMinutes: 25, nowIso: now.toISOString(), guard }),
          stuckPointOptions: STUCK_POINT_OPTIONS,
          cognition: {
            methodVersion: 'cognition@6.1' as const, forecastCount: real.forecastCount, independentAttemptCount: real.recentCount,
            independentSolveStreak: real.streak, recentIndependentAccuracy: real.recentAccuracy,
            source: real.forecastCount > 0 ? ('cognition@6.1' as const) : ('insufficient_evidence' as const),
          },
        };
      }),
    );
  };
}
