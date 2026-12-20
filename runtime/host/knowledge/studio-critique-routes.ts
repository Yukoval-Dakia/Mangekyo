import type { CompletionTransport } from '@mangekyo/executor-llm-transport';
import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import { AgentError } from '@mangekyo/executor-agent-platform';
import { mapAgentErrorToTeachingError } from '@mangekyo/teaching/authoring-shared';
import {
  anchoredSpan, runStudioCritiqueSkill, type StudioCritiqueSkillInput, type StudioCritiqueSkillOutput,
} from '@mangekyo/teaching/skills/studio-critique-skill';
import {
  canonicalJsonString, classifyTypedKernelError, commandId, factId, isFactUnavailable, isRecord, LifecycleError,
  listLiveFactRows, readRecordedCommand, type Db, type FactId, type Json, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { critiqueRevisionPairs } from '@mangekyo/module-activity/views/process-trace-asset';
import { companionPersonaType, isTemporaryFullSupportActive, normalizeCompanionPersona } from '@mangekyo/module-companion/views/persona';
import { currentTakeaways } from '@mangekyo/module-companion/views/memory-claims';
import { workbookAttempt, workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import {
  allowedNextCritiqueLayers, buildStudioSummaryMarkdown, computeDraftRevisionDiff,
  critiqueOrderMessage, noFullRewriteGuard,
  type CritiqueLayer, type CritiqueSource, type ReaderLens, type StudioAnchorAnnotation, type StudioProject,
  type StudioProjectKind,
} from '@mangekyo/module-content/views/critique-project';
import {
  buildCraftFirstHelpSlice, deriveAutonomyReadiness, selectSelfCheckLensItems, soloFlightAvailability,
  STUCK_POINT_OPTIONS, type SelfCheckFlawInput,
} from '@mangekyo/module-learner/views/autonomy-fading';
import openQuestion from '@mangekyo/module-learner/facts/open-question';
import {
  assertCuriosityFields, assertCuriosityWildernessPure, CURIOSITY_PURPOSE, formatRealityLens, isCuriosityIsolated,
  manageOpenQuestionCommand, openQuestionType,
} from '@mangekyo/module-learner/views/curiosity-isolation';
import { cooldownLabel, curiosityOwner, readCuriosity, readOpenQuestions, readQuietHours } from './curiosity.ts';
import { playbookType } from '@mangekyo/module-learner/views/playbook';
import { safeTimeZone } from '@mangekyo/module-plan/views/validation';
import { localHourAt } from '../core/dialogue-pacing.ts';
import { readAutonomyEvidence } from './autonomy-evidence.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { RoutePack } from '../core/context.ts';
import { undoProjectRevision } from '../core/decisions.ts';
import {
  RequestError, resolveAuthorizedProvider, rethrowEndpointError, submittedWatermark,
} from '../core/endpoint-kit.ts';
import {
  companionPersonaId, loadedCommandSchema, parseRequest, stableId, studioHost, studioModule, ulidExact,
} from '../core/identity.ts';
import { readHabits, readProjects, saveStudioAction } from './studio-projects.ts';
import { bindStudioSessionEffectWriter } from '../core/session-effects.ts';

export interface StudioCritiqueRouteDeps {
  readonly db: Db;
  readonly loadProvider?: () => Promise<ProviderSettings | null>;
  readonly transport?: CompletionTransport;
}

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

export type StudioDegradedCode =
  | 'not_configured'
  | 'not_authorized'
  | 'temporarily_unavailable'
  | 'rewrite_guard'
  | 'unknown';

type SkillMeta = {
  readonly skillSource: CritiqueSource;
  readonly degraded: boolean;
  readonly degradedCode?: StudioDegradedCode;
  readonly degradedReason?: string;
  readonly rewriteGuardDegraded?: true;
};

const DEGRADED_MESSAGES: Readonly<Record<StudioDegradedCode, string>> = {
  not_configured: '尚未配置可用的教学模型，本次先提供本地基础检查（仅作通用结构提示）。',
  not_authorized: '当前模型尚未获准访问学习记录，未发送原稿；本次先提供本地基础检查。',
  temporarily_unavailable: '模型精评暂时不可用，本次先提供本地基础检查（仅作通用结构提示）。',
  rewrite_guard: '模型输出触发了防代写与原稿核对保护，本次先提供本地基础检查。',
  unknown: '暂时未能完成模型精评，本次先提供本地基础检查（仅作通用结构提示）。',
};

const TRANSIENT_SKILL_CODES = new Set([
  'model_unavailable', 'provider_unavailable', 'provider_configuration',
  'provider_timeout', 'provider_response', 'timeout', 'model_failed',
]);

const CRITIQUE_FALLBACK: Record<CritiqueLayer, { obs: string; q: string }> = {
  macro: { obs: '开头和主线的联系还可以更清楚。', q: '读到这里，你希望读者先明白什么？' },
  meso: { obs: '前后两部分的衔接有点快。', q: '要读懂下一部分，读者还需要先知道什么？' },
  micro: { obs: '这里的用词还可以更具体。', q: '怎样说既准确，又像你自己的话？' },
};

const CODE_CRITIQUE_FALLBACK: Record<CritiqueLayer, { obs: string; q: string }> = {
  macro: { obs: '入口和模块目标的对应关系还可以更直接。', q: '读到这一段时，维护者能一眼看出核心输入与边界吗？' },
  meso: { obs: '相邻步骤或模块之间的状态衔接偏快。', q: '在进入下一步前，调用方还需要明确哪些前置条件？' },
  micro: { obs: '这里的命名或局部表达还可以更清晰。', q: '怎样命名或拆行既准确，又便于半年后自己读懂？' },
};

const FALLBACK_LENS_LABELS: Record<StudioProjectKind, Record<ReaderLens, string>> = {
  essay: { reviewer: '审稿人', layperson: '外行读者', future_maintainer: '半年后的自己' },
  code: { reviewer: '代码评审者', layperson: '初次接手者', future_maintainer: '半年后维护者' },
  research: { reviewer: '同行评审', layperson: '跨领域读者', future_maintainer: '半年后的自己' },
  project: { reviewer: '评审者', layperson: '初次使用者', future_maintainer: '半年后的自己' },
};

function degradedMeta(code: StudioDegradedCode, rewriteGuardDegraded?: true): SkillMeta {
  return {
    skillSource: 'fallback',
    degraded: true,
    degradedCode: code,
    degradedReason: DEGRADED_MESSAGES[code],
    ...(rewriteGuardDegraded ? { rewriteGuardDegraded } : {}),
  };
}

function classifyProviderRouteError(error: unknown): StudioDegradedCode {
  if (error instanceof RequestError) {
    if (error.responseCode === 'model_unavailable') return 'not_configured';
    if (error.responseCode === 'provider_not_authorized') return 'not_authorized';
  }
  return 'unknown';
}

function classifySkillRunError(error: unknown): StudioDegradedCode {
  if (error instanceof AgentError) {
    if (error.cause instanceof RequestError && error.cause.responseCode === 'provider_not_authorized') {
      return 'not_authorized';
    }
    if (error.code === 'invalid_input') return 'unknown';
  }
  const normalized = error instanceof AgentError ? mapAgentErrorToTeachingError(error) : error;
  let mapped: unknown = normalized;
  try {
    rethrowEndpointError(normalized);
  } catch (err) {
    mapped = err;
  }
  if (mapped instanceof RequestError) {
    if (mapped.responseCode === 'provider_not_authorized') return 'not_authorized';
    if (
      [408, 429, 502, 503, 504].includes(mapped.status) ||
      (mapped.responseCode !== undefined && TRANSIENT_SKILL_CODES.has(mapped.responseCode))
    ) {
      return 'temporarily_unavailable';
    }
  }
  return 'unknown';
}

function buildSafeAnchor(
  layer: CritiqueLayer, draftBody: string, title: string, id: string,
  preferredQuote?: string, projectKind: StudioProjectKind = 'essay',
): StudioAnchorAnnotation {
  const { obs, q } = (projectKind === 'code' ? CODE_CRITIQUE_FALLBACK : CRITIQUE_FALLBACK)[layer];
  const line = draftBody.split(/\r?\n/).find(l => l.trim())?.trim().slice(0, 60);
  const quote = preferredQuote?.trim().slice(0, 60) || line || title;
  return { id, layer, quote, observation: obs, promptQuestion: q };
}

function buildFallbackSkillOutput(input: StudioCritiqueSkillInput): StudioCritiqueSkillOutput {
  if (input.action === 'pressure_test') {
    return {
      action: input.action,
      counterexampleQuestion: '如果删去一个你默认成立的条件，哪种情况会最先让这句话失效？',
    };
  }
  if (input.action === 'layered_critique') {
    const layer = input.critiqueLayer ?? 'macro';
    const anchor = buildSafeAnchor(
      layer, input.draftBody ?? '', input.title, `fallback-${layer}-1`, undefined, input.projectKind,
    );
    return { action: 'layered_critique', layer, annotations: [anchor] };
  }
  if (input.action === 'specimen_dissection') {
    return {
      action: 'specimen_dissection',
      structuralContrast: '范本先立住具体切面再推进转折，当前卡点段落偏早收束结论。',
      counterfactualPrompt: '若保留你自己的语气，只调整这一处起手顺序，节奏会怎么变？',
    };
  }
  const lens = FALLBACK_LENS_LABELS[input.projectKind][input.readerLens ?? 'reviewer'];
  const spine = input.spineSummary ?? input.briefGoal;
  const note = input.projectKind === 'code'
    ? `从「${lens}」的角度再读一遍，入口和关键实现都能清楚反映「${spine}」这个模块目标吗？`
    : input.projectKind === 'research'
      ? `从「${lens}」的角度再读一遍，研究问题、依据和结论都紧扣「${spine}」吗？`
      : input.projectKind === 'project'
        ? `从「${lens}」的角度再读一遍，核心环节和交付方式都能对齐「${spine}」吗？`
        : `从「${lens}」的角度再读一遍，开头和结尾都能看出「${spine}」这条主线吗？`;
  return { action: 'reader_lens', readerLensNote: note };
}

const wrapProjectOp = <T>(fn: () => Promise<T>): Promise<T> =>
  fn().catch(error => {
    throw error instanceof RequestError
      ? error
      : new RequestError(400, error instanceof Error ? error.message : '作品操作无效。');
  });

async function invokeStudioSkill(deps: StudioCritiqueRouteDeps, input: StudioCritiqueSkillInput) {
  const fallback = (code: StudioDegradedCode) => ({
    output: buildFallbackSkillOutput(input),
    ...degradedMeta(code),
  });
  let route: Awaited<ReturnType<typeof resolveAuthorizedProvider>>;
  try {
    route = await resolveAuthorizedProvider({ task: 'companion', loadProvider: deps.loadProvider });
  } catch (error) {
    return fallback(classifyProviderRouteError(error));
  }
  if (!route) return fallback('not_configured');
  try {
    const output = await runStudioCritiqueSkill(input, {
      provider: route.provider, ...(deps.transport ? { transport: deps.transport } : {}),
    });
    return { output, skillSource: 'llm' as const, degraded: false as const };
  } catch (error) {
    return fallback(classifySkillRunError(error));
  }
}

export async function pressureTest(deps: StudioCritiqueRouteDeps, input: Record<string, unknown>) {
  const { draftBody, projectKind } = input;
  const selectedSpan = anchoredSpan(input.selectedSpan, draftBody);
  if (!selectedSpan || typeof draftBody !== 'string') throw new RequestError(400, '请在原稿中选取 10–240 字。');
  const { output } = await invokeStudioSkill(deps, {
    action: 'pressure_test', selectedSpan, draftBody,
    projectKind: projectKind === 'code' || projectKind === 'research' || projectKind === 'project' ? projectKind : 'essay',
    title: '原稿选段', briefGoal: '检验这句话的隐含前提',
  });
  const question = output.counterexampleQuestion;
  if (!question || !noFullRewriteGuard(draftBody, question).allowed) throw new RequestError(422, '请换一句再试。');
  return { counterexampleQuestion: question };
}

function requiresStudioSkill(op: string, input: Record<string, unknown>, specimen: Record<string, unknown>) {
  switch (op) {
    case 'critique': return !Array.isArray(input.annotations) || !input.annotations.length;
    case 'lens': return input.lens != null;
    case 'specimen': return !specimen.structuralContrast || !specimen.counterfactualPrompt;
    default: return false;
  }
}

function safeAnnotations(
  output: StudioCritiqueSkillOutput, layer: CritiqueLayer, body: string, title: string,
  projectKind: StudioProjectKind,
) {
  const annotations = output.annotations ?? [];
  const feedback = annotations.map(a => `${a.observation} ${a.promptQuestion}`);
  const safe = (text: string) => noFullRewriteGuard(body, text).allowed;
  if (
    feedback.length && annotations.every(a => body.includes(a.quote)) &&
    safe(feedback.join('\n')) && feedback.every(safe)
  ) {
    return { items: annotations.map(a => ({ ...a, layer })), degraded: false };
  }
  const first = annotations[0];
  const quote = first?.quote && body.includes(first.quote) ? first.quote : undefined;
  const anchor = buildSafeAnchor(layer, body, title, first?.id || `anchor-${layer}-1`, quote, projectKind);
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
    if (input.lens !== 'reviewer' && input.lens !== 'layperson' && input.lens !== 'future_maintainer') {
      throw new RequestError(400, '请选择有效的读者视角。');
    }
    const lens: ReaderLens = input.lens;
    const skillInput: StudioCritiqueSkillInput = {
      ...base, action: 'reader_lens', draftBody: draft.body, readerLens: lens, ...spine,
    };
    const { output, ...meta } = await invokeStudioSkill(deps, skillInput);
    const rawNote = output.readerLensNote?.trim() ?? '';
    const allowedNote = Boolean(rawNote) && noFullRewriteGuard(draft.body, rawNote).allowed;
    const readerLensNote = allowedNote ? rawNote : buildFallbackSkillOutput(skillInput).readerLensNote;
    const finalMeta: SkillMeta = !allowedNote && meta.skillSource === 'llm'
      ? degradedMeta('rewrite_guard', true)
      : meta;
    return { ...finalMeta, readerLensNote, readerLensDraftVersion: draft.version, readerLens: lens };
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
  const { items, degraded } = safeAnnotations(output, layer, draft.body, project.title, project.kind);
  const finalMeta: SkillMeta = degraded && meta.skillSource === 'llm'
    ? degradedMeta('rewrite_guard', true)
    : meta;
  input.layer = layer;
  input.annotations = items;
  input.critiqueSource = finalMeta.skillSource;
  return {
    ...finalMeta, ...(degraded ? { rewriteGuardDegraded: true } : {}),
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

async function readRealAutonomyEvidence(tx: ReadTransaction, nowMs: number, timeZone: string) {
  const { validForecasts, streak, recentAccuracy, recentCount, consecutiveFailures } = await readAutonomyEvidence(tx);
  const readFactVals = (types: readonly string[], limit: number) =>
    listLiveFactRows(tx, { types, purpose: 'storage', order: 'id', limit });
  const [{ carePaused, hoursToNearestExam: hoursToExam }, tacticRows, pins, attemptRows, personas] = await Promise.all([
    readQuietHours(tx, nowMs, timeZone), readFactVals([playbookType], 20), currentTakeaways(tx, 'storage'),
    readFactVals([workbookAttemptType], 12),
    listLiveFactRows(tx, { ids: [companionPersonaId], types: [companionPersonaType], purpose: 'storage' }),
  ]);
  const tactics = [...tacticRows, ...pins].sort((a, b) => a.id.localeCompare(b.id)).slice(0, 20).flatMap(r => {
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
    fullSupport: isTemporaryFullSupportActive(normalizeCompanionPersona(personas[0]?.data), new Date(nowMs).toISOString()),
    forecastCount: validForecasts.length, streak, recentAccuracy, recentCount, consecutiveFailures,
    carePaused, hoursToExam, tactics: [...new Set(tactics)].slice(0, 6), flaws,
  };
}

const unavailableOpenQuestion = () =>
  new RequestError(404, '找不到这条随手灵感，可能已移除或当前不可用。', 'open_question_unavailable');
const alreadyArchivedOpenQuestion = () =>
  new RequestError(409, '这条随手灵感已在别处收好。', 'open_question_already_archived');
const revisedOpenQuestion = () =>
  new RequestError(409, '这条随手灵感已在别处更新，请刷新核对最新内容后再操作。', 'revision_conflict');
const duplicateOpenQuestion = () =>
  new RequestError(409, '这次保存的内容与之前的请求不同，请重新确认后再试。', 'duplicate_request_conflict');
const isCuriosityPurposeInput = (purpose: unknown) =>
  purpose === CURIOSITY_PURPOSE ||
  (Array.isArray(purpose) && purpose.length === 1 && purpose[0] === CURIOSITY_PURPOSE);
const withoutNow = (record: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'now'));

function parseOptionalRequestId(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') throw new RequestError(400, '请求标识无效。', 'invalid_field', 'requestId');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new RequestError(400, '请求标识无效。', 'invalid_field', 'requestId');
  }
  return trimmed;
}

function translateOpenQuestionError(error: unknown): never {
  if (error instanceof RequestError || error instanceof LifecycleError) throw error;
  const { kind } = classifyTypedKernelError(error);
  if (kind === 'not_found' || kind === 'denied' || kind === 'retracted' || kind === 'purpose_write_denied') {
    throw unavailableOpenQuestion();
  }
  if (kind === 'revision_conflict') throw revisedOpenQuestion();
  if (kind === 'duplicate_command') throw duplicateOpenQuestion();
  throw error;
}

export function createStudioCritiqueRoutePack(deps: StudioCritiqueRouteDeps): RoutePack {
  const host = studioHost(deps.db);
  return kit => {
    kit.post('/api/commands/:ulid/undo', (input, [id]) => undoProjectRevision(deps.db, id!, submittedWatermark(input)));
    kit.post('/api/studio-critique/pressure-test', input => pressureTest(deps, input));
    kit.get('/api/studio-critique/projects', () => host.snapshot(async tx => {
      const projects = await readProjects(tx);
      const habits = await readHabits(tx, projects);
      return { projects: [...projects.values()].map(enrichProject), habits };
    }));
    kit.post('/api/studio-critique/projects', async input => {
      const nowIso = new Date().toISOString();
      const op = String(input.op ?? 'create');
      if (input.purpose !== undefined && (!Array.isArray(input.purpose) || !input.purpose.includes('storage') ||
          (op !== 'voice_habit' && !input.purpose.includes('teaching')) ||
          input.purpose.some(p => p !== 'storage' && p !== 'teaching'))) throw new RequestError(400, '请核对作品用途。');
      let reviewedRev: number | undefined;
      const currentProject = async (tx: ReadTransaction) => {
        if (typeof input.id !== 'string') return;
        const project = (await readProjects(tx, input.id)).get(input.id);
        if (op !== 'lens') reviewedRev = project?.rev;
        return project && enrichProject(project);
      };
      const normalizedInput: Record<string, unknown> = { ...input, op };
      delete normalizedInput.critiqueSource;
      if (op === 'voice_habit') normalizedInput.evidenceProjectIds = toStringList(input.evidenceProjectIds);
      if (op === 'lock_spine') {
        normalizedInput.thesisOrGoal = String(input.thesisOrGoal ?? input.thesis ?? '');
        normalizedInput.structureNodes = toStringList(input.structureNodes);
        normalizedInput.counterTensions = toStringList(input.counterTensions);
      }
      const skillMeta = await assistProject(deps, op, normalizedInput, nowIso, () => host.snapshot(currentProject));

      // 模型调用期间作品可能已更新，写入时必须在锁内重读。
      return host.lockedTx(tx => wrapProjectOp(async () => {
        const saved = await saveStudioAction(host, tx, input, normalizedInput, nowIso, reviewedRev);
        if (!('project' in saved) || !saved.project) return saved;
        const staleLensMeta = op === 'lens' &&
          'readerLensDraftVersion' in skillMeta && 'readerLens' in skillMeta && (
            saved.project.drafts.at(-1)?.version !== skillMeta.readerLensDraftVersion ||
            saved.project.activeLens !== skillMeta.readerLens
          );
        return {
          ...saved, project: enrichProject(saved.project),
          ...(op === 'lock_spine' ? { spine: saved.project.spine } : {}),
          ...(staleLensMeta ? {} : skillMeta),
        };
      }));
    }, result => (result as { unchanged?: boolean })?.unchanged ? 200 : 201);

    const readVerifiedOpenQuestion = async (tx: ReadTransaction, id: FactId) => {
      let current;
      try {
        current = await host.read(tx, CURIOSITY_PURPOSE).fact(id, { mode: 'following' });
      } catch (error) {
        if (isFactUnavailable(error)) throw unavailableOpenQuestion();
        throw error;
      }
      if (current.type !== openQuestionType || !isCuriosityIsolated(current) ||
          (current.purpose && (current.purpose.length !== 1 || current.purpose[0] !== CURIOSITY_PURPOSE))) {
        throw unavailableOpenQuestion();
      }
      return { current, existing: openQuestion.schema.parse(current.value) };
    };

    const manageQuestion = async (
      input: Record<string, unknown>,
      now = new Date().toISOString(),
      options?: { readonly clientSuppliedId?: boolean },
    ) => {
      const { action, question, domain, notes, tags, expectedRev } = input;
      try { assertCuriosityFields(input); }
      catch { throw new RequestError(400, '随手灵感只收下问题和摘录。'); }
      if (input.purpose !== undefined && !isCuriosityPurposeInput(input.purpose)) {
        throw new RequestError(400, '随手灵感只用于好奇心抽屉。');
      }
      const reqId = parseOptionalRequestId(input.requestId);
      if (input.id !== undefined && typeof input.id !== 'string') {
        throw new RequestError(400, '问题标识无效。');
      }
      const rawId = typeof input.id === 'string' ? input.id.trim() : '';
      if ((!rawId && action !== 'add') || (rawId && !ulidExact.test(rawId))) {
        throw new RequestError(400, '问题标识无效。');
      }
      const clientSuppliedId = options?.clientSuppliedId ?? Boolean(rawId);
      const id = factId(
        rawId || (reqId
          ? stableId('open-q', host.learner, reqId)
          : stableId('open-q', host.learner, now, String(question ?? ''))),
      );
      const cmdId = commandId(
        reqId
          ? stableId('cmd-open-q', host.learner, reqId)
          : stableId('cmd-open-q', id, String(action), now),
      );
      const learnerMod = await studioModule('learner');
      const commandSchema = loadedCommandSchema(learnerMod, manageOpenQuestionCommand).schema;
      const rawPayload = Object.fromEntries(
        Object.entries({ action, id, now, question, domain, notes, tags, expectedRev })
          .filter(([, value]) => value !== undefined),
      );
      const parsedInput = parseRequest(
        () => commandSchema.parse(rawPayload), '随手灵感格式无效。',
      ) as Record<string, unknown>;
      return host.lockedTx(async tx => {
        const translateDispatchError = async (error: unknown): Promise<never> => {
          if (error instanceof LifecycleError && action === 'add' && clientSuppliedId && error.status === 410) {
            throw unavailableOpenQuestion();
          }
          if (classifyTypedKernelError(error).kind === 'already_exists') {
            const { existing } = await readVerifiedOpenQuestion(tx, id);
            if (existing.status === 'archived') throw alreadyArchivedOpenQuestion();
            throw new RequestError(409, '这条随手灵感已存在，请刷新核对。', 'already_exists');
          }
          return translateOpenQuestionError(error);
        };
        const dispatch = (payload: Json) =>
          host.boundHandler([learnerMod], createStudioCommandHooks(), tx)({
            type: manageOpenQuestionCommand, purpose: CURIOSITY_PURPOSE, id: cmdId, input: payload,
          }).catch(translateDispatchError);
        const prior = reqId ? await readRecordedCommand(tx, cmdId) : undefined;
        if (prior) {
          const stored = isRecord(prior.input) && isRecord(prior.input.input) ? prior.input.input : null;
          const samePayload = !!stored &&
            canonicalJsonString(withoutNow(stored) as Json) === canonicalJsonString(withoutNow(parsedInput) as Json);
          if (prior.type !== manageOpenQuestionCommand || prior.state !== 'done' || !samePayload) {
            throw duplicateOpenQuestion();
          }
          const { existing } = await readVerifiedOpenQuestion(tx, id);
          if (action === 'add' && existing.status === 'archived') {
            throw new RequestError(409, '这条随手灵感已归档，不会重新打开。', 'open_question_already_archived');
          }
          return dispatch(stored as Json);
        }
        if (action !== 'add') {
          const { current, existing } = await readVerifiedOpenQuestion(tx, id);
          if (action === 'archive' && existing.status === 'archived') throw alreadyArchivedOpenQuestion();
          if (current.ref.rev !== parsedInput.expectedRev) {
            throw existing.status === 'archived' ? alreadyArchivedOpenQuestion() : revisedOpenQuestion();
          }
        }
        return dispatch(parsedInput as Json);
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
      const reqId = parseOptionalRequestId(input.requestId);
      if (input.id !== undefined && typeof input.id !== 'string') {
        throw new RequestError(400, '问题标识无效。');
      }
      const rawInputId = typeof input.id === 'string' ? input.id.trim() : '';
      const clientSuppliedId = rawInputId.length > 0;
      const raw = clientSuppliedId
        ? rawInputId
        : reqId ? stableId('open-q', host.learner, reqId) : stableId('curiosity', createdAt, String(input.topic));
      const id = ulidExact.test(raw) ? raw : stableId('curiosity', raw);
      const note = await wrapProjectOp(async () => assertCuriosityWildernessPure({ ...input, id, createdAt }));
      await manageQuestion({
        action: 'add', id, question: note.topic, notes: note.excerpt, tags: note.tags,
        ...(reqId ? { requestId: reqId } : {}),
      }, createdAt, { clientSuppliedId });
      return { note };
    }, 201);
    kit.post('/api/curiosity/echo/dismiss', () => host.lockedTx(async tx => {
      const at = new Date().toISOString();
      await bindStudioSessionEffectWriter(tx, curiosityOwner(tx.learner))(at, cooldownLabel, { at }, { at });
      return { at };
    }));
    kit.get('/api/me/open-questions', () => host.snapshot(async tx => ({
      purpose: CURIOSITY_PURPOSE, questions: await readOpenQuestions(tx),
    })));
    kit.post('/api/me/open-questions', input => manageQuestion(input), 201);

    kit.get('/api/learner/autonomy-readiness', (_p, { searchParams: sp }) =>
      host.snapshot(async tx => {
        const domain = sp.get('domain') || 'general';
        const now = Date.now();
        const timeZone = safeTimeZone(sp.get('timeZone') ?? undefined, Intl.DateTimeFormat().resolvedOptions().timeZone);
        const real = await readRealAutonomyEvidence(tx, now, timeZone);
        const guard = {
          localHour: localHourAt(now, timeZone),
          hoursToExam: real.hoursToExam,
          carePaused: real.carePaused,
          consecutiveFailures: real.consecutiveFailures,
        };
        const decision = deriveAutonomyReadiness({
          domain, independentSolveStreak: real.streak, recentIndependentAccuracy: real.recentAccuracy,
          recentAttemptCount: real.recentCount, craftCardTactics: real.tactics,
        }, guard, real.fullSupport ? 'full_support' : 'auto');
        return {
          decision,
          craftFirst: buildCraftFirstHelpSlice(decision, real.tactics),
          selfCheckLens: selectSelfCheckLensItems(real.flaws),
          soloFlight: soloFlightAvailability(guard),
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
