import type { CompletionTransport } from '@mangekyo/executor-llm-transport';
import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import {
  runStudioCritiqueSkill, type StudioCritiqueSkillInput, type StudioCritiqueSkillOutput,
} from '@mangekyo/teaching/skills/studio-critique-skill';
import {
  commandId, factId, listLiveFactRows, listEffectReceipts, parseManifest, readCurrentValueDerivations,
  recordCompletedEffect, revalidateManifest,
  type Db, type DbTransaction, type Json, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { critiqueRevisionPairs, isProcessTracePurposeAllowed } from '@mangekyo/module-activity/views/process-trace-asset';
import { ownWordsClaimType } from '@mangekyo/module-activity/views/takeaway-values';
import { workbookAttempt, workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import {
  allowedNextCritiqueLayers, applyStudioProjectAction, buildStudioSummaryMarkdown, computeDraftRevisionDiff,
  critiqueOrderMessage, noFullRewriteGuard, parseStudioProject, recordVoiceHabit,
  type CritiqueLayer, type ReaderLens, type StudioAnchorAnnotation, type StudioProject, type VoiceHabitRecord,
} from '@mangekyo/module-content/views/critique-project';
import {
  buildCraftFirstHelpSlice, createSoloFlightSession, deriveAutonomyReadiness, selectSelfCheckLensItems,
  STUCK_POINT_OPTIONS, type SelfCheckFlawInput,
} from '@mangekyo/module-learner/views/autonomy-fading';
import {
  assertCuriosityFields, assertCuriosityWildernessPure, CURIOSITY_PURPOSE, formatRealityLens, isCuriosityIsolated,
  manageOpenQuestionCommand,
} from '@mangekyo/module-learner/views/curiosity-isolation';
import { cooldownLabel, curiosityOwner, readCuriosity, readOpenQuestions, readQuietHours } from './curiosity.ts';
import { playbookType } from '@mangekyo/module-learner/views/playbook';
import { forecastType, type RetentionForecast } from '@mangekyo/module-learner/views/retention';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { RoutePack } from '../core/context.ts';
import { RequestError, resolveAuthorizedProvider } from '../core/endpoint-kit.ts';
import { stableId, studioHost, studioLearner, studioModule, ulidExact } from '../core/identity.ts';

export interface StudioCritiqueRouteDeps {
  readonly db: Db;
  readonly loadProvider?: () => Promise<ProviderSettings | null>;
  readonly transport?: CompletionTransport;
}

const STUDIO_OWNER = stableId('studio-critique-v1', studioLearner);

const appendEffect = (tx: DbTransaction, ownerId: string, stepKey: string, label: string, payload: unknown) =>
  tx.withLearnerWrite(tick =>
    recordCompletedEffect(tx, tick, {
      ownerKind: 'session', ownerId, label, input: payload as Json, result: payload as Json,
      // Project revisions can share a wall-clock millisecond. Each committed edit owns a learner tick.
      stepKey: label === 'studio-project' ? `${stepKey}:${tick}` : stepKey,
    }),
  );
const readEffects = async <T>(tx: ReadTransaction, ownerId: string, label: string): Promise<readonly T[]> =>
  [...(await listEffectReceipts(tx, { ownerKind: 'session', ownerId, labels: [label] }))].reverse().map(row => row.result as T);
const optNum = (params: URLSearchParams, key: string) => (params.has(key) ? Number(params.get(key)) : null);
const splitList = (raw: string | null, sep: string | RegExp) => (raw ?? '').split(sep).map(s => s.trim()).filter(Boolean);
const toStringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(v => String(v).trim()).filter(Boolean) : typeof value === 'string' ? splitList(value, /[\n;；]+/) : [];

const enrichProject = (project: StudioProject) => ({
  ...project,
  revisionPairs: critiqueRevisionPairs(project, project.drafts.length),
  summaryMarkdown: buildStudioSummaryMarkdown(project),
  latestDiff: project.drafts.length >= 2 ? computeDraftRevisionDiff(project.drafts.at(-2)!, project.drafts.at(-1)!) : null,
  allowedNextLayers: allowedNextCritiqueLayers(project),
});

export async function readProjects(tx: ReadTransaction) {
  const history = await readEffects<unknown>(tx, STUDIO_OWNER, 'studio-project');
  const projects = new Map<string, StudioProject>();
  for (const raw of history) {
    const project = parseStudioProject(raw);
    if (isProcessTracePurposeAllowed((raw as StudioProject).purpose)) projects.set(project.id, project);
    else projects.delete(project.id);
  }
  return projects;
}

const CRITIQUE_FALLBACK: Record<CritiqueLayer, { obs: string; q: string }> = {
  macro: { obs: '主干与开篇切入的张力还可再明确。', q: '这一段是否直接承接了你的已定主干？' },
  meso: { obs: '段间过渡或模块接口的因果衔接偏紧。', q: '下一段或模块依赖的最小前提是什么？' },
  micro: { obs: '局部措辞或命名还可更贴近读者预期。', q: '有没有更具体而不失个人语气的说法？' },
};

function buildSafeAnchor(
  layer: CritiqueLayer, draftBody: string, title: string, id: string, preferredQuote?: string,
): StudioAnchorAnnotation {
  const { obs, q } = CRITIQUE_FALLBACK[layer];
  const quote = preferredQuote?.trim().slice(0, 60) || draftBody.split(/\r?\n/).find(l => l.trim())?.trim().slice(0, 60) || title;
  return { id, layer, quote, observation: obs, promptQuestion: q };
}

const LENS_NAMES: Record<ReaderLens, string> = { reviewer: '审稿人', layperson: '外行读者', future_maintainer: '半年后维护者' };

function buildFallbackSkillOutput(input: StudioCritiqueSkillInput): StudioCritiqueSkillOutput {
  if (input.action === 'pressure_test') {
    const goal = input.briefGoal.slice(0, 60);
    return { action: 'pressure_test', pressureTestQuestions: [`围绕「${goal}」，如果删掉你最依赖的那个论据或模块，主干是否还成立？`] };
  }
  if (input.action === 'layered_critique') {
    const layer = input.critiqueLayer ?? 'macro';
    const anchor = buildSafeAnchor(layer, input.draftBody ?? '', input.title, `fallback-${layer}-1`);
    return { action: 'layered_critique', layer, annotations: [anchor] };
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

const wrapProjectOp = <T>(fn: () => Promise<T>): Promise<T> =>
  fn().catch(error => {
    throw error instanceof RequestError ? error : new RequestError(400, error instanceof Error ? error.message : '作品操作无效。');
  });

async function invokeStudioSkill(deps: StudioCritiqueRouteDeps, input: StudioCritiqueSkillInput) {
  const fallback = (degradedReason: string) => ({
    output: buildFallbackSkillOutput(input), skillSource: 'fallback', degraded: true, degradedReason,
  });
  const route = await resolveAuthorizedProvider({ task: 'companion', loadProvider: deps.loadProvider }).catch(() => null);
  if (!route) return fallback('未配置可用的教学模型，这次先在本地检查文章结构。');
  try {
    const output = await runStudioCritiqueSkill(input, {
      provider: route.provider, ...(deps.transport ? { transport: deps.transport } : {}),
    });
    return { output, skillSource: 'llm', degraded: false };
  } catch (error) {
    const detail = error instanceof Error ? `（${error.message}）` : '';
    return fallback(`模型精评暂不可用${detail}，这次先在本地检查文章结构。`);
  }
}

function requiresStudioSkill(op: string, input: Record<string, unknown>, specimen: Record<string, unknown>) {
  switch (op) {
    case 'pressure_test': return !input.question || !String(input.question).trim();
    case 'critique': return !Array.isArray(input.annotations) || !input.annotations.length;
    case 'lens': return input.lens != null;
    case 'specimen': return !specimen.structuralContrast || !specimen.counterfactualPrompt;
    default: return false;
  }
}

function safeAnnotations(output: StudioCritiqueSkillOutput, layer: CritiqueLayer, body: string, title: string) {
  const annotations = output.annotations ?? [];
  const feedback = annotations.map(a => `${a.observation} ${a.promptQuestion}`);
  const safe = (text: string) => noFullRewriteGuard(body, text).allowed;
  if (feedback.length && annotations.every(a => body.includes(a.quote)) && safe(feedback.join('\n')) && feedback.every(safe)) {
    return { items: annotations.map(a => ({ ...a, layer })), degraded: false };
  }
  const first = annotations[0];
  const quote = first?.quote && body.includes(first.quote) ? first.quote : undefined;
  const anchor = buildSafeAnchor(layer, body, title, first?.id || `anchor-${layer}-1`, quote);
  return { items: [anchor], degraded: true };
}

async function assistProject(
  deps: StudioCritiqueRouteDeps, op: string, input: Record<string, unknown>, now: string,
  load: () => Promise<ReturnType<typeof enrichProject> | undefined>,
) {
  const spec = (input.specimen ?? {}) as Record<string, unknown>;
  if (typeof input.id !== 'string' || !requiresStudioSkill(op, input, spec)) return {};
  const project = await load();
  if (!project) return {};
  const base = { projectKind: project.kind, title: project.title, briefGoal: project.brief.goal, now };
  const draft = project.drafts.at(-1);
  if (op === 'pressure_test') {
    const { output, ...meta } = await invokeStudioSkill(deps, { ...base, action: 'pressure_test' });
    input.question = output.pressureTestQuestions?.[0] ?? '';
    return meta;
  }
  if (op === 'specimen') {
    const mentorExcerpt = String(spec.mentorExcerpt ?? input.mentorExcerpt ?? '');
    const learnerStuckExcerpt = String(spec.learnerStuckExcerpt ?? input.learnerStuckExcerpt ?? draft?.body ?? '');
    const { output, ...meta } = await invokeStudioSkill(deps, {
      ...base, action: 'specimen_dissection', mentorExcerpt, learnerStuckExcerpt,
    });
    input.specimen = {
      specimenId: String(spec.specimenId ?? stableId('specimen', now)),
      specimenTitle: String(spec.specimenTitle ?? '范本解剖'),
      mentorExcerpt, learnerStuckExcerpt, tag: 'mentor_specimen',
      structuralContrast: output.structuralContrast ?? '', counterfactualPrompt: output.counterfactualPrompt ?? '',
    };
    return meta;
  }
  if (!draft) {
    if (op === 'lens') return {};
    throw new RequestError(400, '请先保存草稿，再请求红笔批注。');
  }
  const spine = project.spine?.thesisOrGoal ? { spineSummary: project.spine.thesisOrGoal } : {};
  if (op === 'lens') {
    const { output, ...meta } = await invokeStudioSkill(deps, {
      ...base, action: 'reader_lens', draftBody: draft.body, readerLens: String(input.lens) as ReaderLens, ...spine,
    });
    return { ...meta, readerLensNote: output.readerLensNote };
  }
  const allowed = project.allowedNextLayers;
  const layer = (typeof input.layer === 'string' ? input.layer : allowed[0] ?? 'macro') as CritiqueLayer;
  if (!allowed.includes(layer)) {
    throw new RequestError(400, critiqueOrderMessage(allowed));
  }
  const { output, ...meta } = await invokeStudioSkill(deps, {
    ...base, action: 'layered_critique', draftBody: draft.body, critiqueLayer: layer, ...spine,
    ...(draft.codeSandbox ? { codeSandboxReport: draft.codeSandbox } : {}),
  });
  const { items, degraded } = safeAnnotations(output, layer, draft.body, project.title);
  input.layer = layer;
  input.annotations = items;
  return {
    ...meta, ...(degraded ? { rewriteGuardDegraded: true } : {}),
    ...(output.codeSandboxSummary ? { codeSandboxSummary: output.codeSandboxSummary } : {}),
    ...(output.readabilityNotes ? { readabilityNotes: output.readabilityNotes } : {}),
  };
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
    if (row.value.kind !== 'value') continue;
    const { method } = row.value.value;
    if (`${method.id}@${method.version}` !== 'cognition@6.1' && !row.deriver.includes('cognition@6.1')) continue;
    const verdict = await revalidateManifest(tx, parseManifest(row.manifest)).catch(() => null);
    if (verdict?.kind === 'valid') validForecasts.push(row.value.value);
  }
  const indepObs = new Map<string, { at: string; result: 'correct' | 'incorrect' }>();
  for (const fc of validForecasts) {
    for (const obs of fc.input.observations ?? []) {
      if (obs.exposure.kind !== 'independent' || (obs.result !== 'correct' && obs.result !== 'incorrect')) continue;
      const key = `${obs.submission.id}:${obs.submission.rev}:${fc.input.target.itemId}`;
      if (!indepObs.has(key)) indepObs.set(key, { at: obs.submittedAt, result: obs.result });
    }
  }
  const sortedObs = [...indepObs.values()].sort((a, b) => a.at.localeCompare(b.at));
  const runLength = (target: 'correct' | 'incorrect') =>
    sortedObs.length - 1 - sortedObs.findLastIndex(o => o.result !== target);
  let streak = runLength('correct');
  const consecutiveFailures = runLength('incorrect');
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

  const readFactVals = (types: readonly string[], limit: number) =>
    listLiveFactRows(tx, { types, purpose: 'storage', order: 'id', limit });
  const [{ carePaused, hoursToNearestExam: hoursToExam }, tacticRows, attemptRows] = await Promise.all([
    readQuietHours(tx, nowMs), readFactVals([playbookType, ownWordsClaimType], 20), readFactVals([workbookAttemptType], 12),
  ]);
  const tactics = tacticRows.flatMap(r => {
    const d = r.data as { strategy_steps?: unknown; text?: unknown } | null;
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
    let parsed: ReturnType<typeof workbookAttempt> | null = null;
    try { parsed = workbookAttempt(r.data); } catch { continue; }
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
    kit.get('/api/studio-critique/projects', () => host.snapshot(async tx => {
      const [projects, habits] = await Promise.all([readProjects(tx), readEffects<VoiceHabitRecord>(tx, STUDIO_OWNER, 'voice-habit')]);
      return { projects: [...projects.values()].map(enrichProject), habits };
    }));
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

      const currentProject = async (tx: ReadTransaction) => {
        if (typeof input.id !== 'string') return;
        const project = (await readProjects(tx)).get(input.id);
        return project && enrichProject(project);
      };
      const normalizedInput = { ...input };
      if (op === 'lock_spine') {
        normalizedInput.thesisOrGoal = String(input.thesisOrGoal ?? input.thesis ?? '');
        normalizedInput.structureNodes = toStringList(input.structureNodes);
        normalizedInput.counterTensions = toStringList(input.counterTensions);
      }
      const skillMeta = await assistProject(deps, op, normalizedInput, nowIso, () => host.snapshot(currentProject));

      // 模型调用期间作品可能已更新，写入时必须在锁内重读。
      return host.lockedTx(tx => wrapProjectOp(async () => {
        const current = await currentProject(tx);
        const updated = applyStudioProjectAction(
          current, normalizedInput, nowIso, stableId('studio-proj', nowIso, String(input.title ?? '')),
        );
        await appendEffect(tx, STUDIO_OWNER, `proj:${updated.id}`, 'studio-project', updated);
        return { project: enrichProject(updated), ...(op === 'lock_spine' ? { spine: updated.spine } : {}), ...skillMeta };
      }));
    }, 201);

    const manageQuestion = async (input: Record<string, unknown>, now = new Date().toISOString()) => {
      const { action, question, domain, notes, tags, expectedRev } = input;
      try { assertCuriosityFields(input); }
      catch { throw new RequestError(400, '随手灵感只收下问题和摘录。'); }
      if (input.purpose !== undefined && !isCuriosityIsolated({ value: input })) {
        throw new RequestError(400, '随手灵感只用于好奇心抽屉。');
      }
      const rawId = typeof input.id === 'string' ? input.id.trim() : '';
      if ((!rawId && action !== 'add') || (rawId && !ulidExact.test(rawId))) throw new RequestError(400, '问题标识无效。');
      const id = factId(rawId || stableId('open-q', now, String(question ?? '')));
      return host.boundHandler([await studioModule('learner')], createStudioCommandHooks())({
        type: manageOpenQuestionCommand, purpose: CURIOSITY_PURPOSE,
        id: commandId(stableId('cmd-open-q', id, String(action), now)),
        input: Object.fromEntries(Object.entries({ action, id, now, question, domain, notes, tags, expectedRev })
          .filter(([, value]) => value !== undefined)) as Json,
      });
    };
    kit.get('/api/curiosity/wilderness', (_p, { searchParams: sp }) =>
      host.snapshot(async tx => {
        const keywords = splitList(sp.get('keywords') || sp.get('concept'), /[,，]/);
        if (!keywords.length) {
          const recent = [...(await readProjects(tx)).values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
          if (recent) keywords.push(recent.title, recent.brief.goal);
        }
        const { active, legacy, echo } = await readCuriosity(tx, keywords, optNum(sp, 'hoursToExam'));
        const notes = active.map(q => ({
          id: q.id, rev: q.rev, topic: q.question, excerpt: q.notes ?? '', tags: q.tags ?? [],
          purpose: q.purpose, curiosityWilderness: true, createdAt: q.createdAt,
        }));
        return {
          purpose: CURIOSITY_PURPOSE, isolatedFromCognition: true, notes: [...notes, ...legacy], echo,
          realityLens: formatRealityLens({ concept: sp.get('concept') ?? '', everydayContact: sp.get('contact') }),
        };
      }),
    );
    kit.post('/api/curiosity/wilderness', async input => {
      const createdAt = new Date().toISOString();
      const raw = typeof input.id === 'string' && input.id ? input.id : stableId('curiosity', createdAt, String(input.topic));
      const id = ulidExact.test(raw) ? raw : stableId('curiosity', raw);
      const note = await wrapProjectOp(async () => assertCuriosityWildernessPure({ ...input, id, createdAt }));
      await manageQuestion({ action: 'add', id, question: note.topic, notes: note.excerpt, tags: note.tags }, createdAt);
      return { note };
    }, 201);
    kit.post('/api/curiosity/echo/dismiss', () => host.lockedTx(async tx => {
      const at = new Date().toISOString();
      await appendEffect(tx, curiosityOwner(tx.learner), at, cooldownLabel, { at });
      return { at };
    }));
    kit.get('/api/me/open-questions', () => host.snapshot(async tx => ({
      purpose: CURIOSITY_PURPOSE, questions: await readOpenQuestions(tx),
    })));
    kit.post('/api/me/open-questions', input => manageQuestion(input), 201);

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
