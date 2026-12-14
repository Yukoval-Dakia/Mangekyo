import { api, ApiError, requestId, submissionId } from '../api';
import { safeInternalHref } from '../shared/safe-navigation';
import { notifyTakeawayChange } from '../shared/takeaway-changes';
import { isRecord, isUlid } from '../shared/safe-values';
import { interferenceReader } from '../shared/interference';
import type {
  CalibrationCurveBinView, CalibrationSummary, ConceptBeliefProfile, ConceptBeliefState, ExamDecayView,
  FireFreshnessEdgeView, GardeningHealth, MemoryActionSpec, MemoryItemActions, MemoryNetworkView,
  MemoryOverviewResponse, MetacognitivePatternsView, NetworkDirective, NetworkThread,
  QuietMasteryMirrorView, RebuttalKind, RetentionComparisonReport, ThresholdAnthologyEntryView, ThresholdAnthologyView,
  WeaknessEvidenceRefView, WeaknessSummaryView,
} from './types';

const ACTION_KEYS = ['correct', 'forget', 'undo', 'toggleSticky', 'masteredMute'] as const;
const CLAIM_PATH_RE = /^\/api\/memory\/claims\/[0-9A-HJKMNP-TV-Z]{26}(?:\/undo)?$/;

const asArray = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
const str = (v: unknown, fallback = '') => (typeof v === 'string' ? v : fallback);
const num = (v: unknown, fallback = 0) => Number(v) || fallback;
const finiteNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const sanitizeHref = (href: unknown) => safeInternalHref(href) ?? undefined;
const beliefStateOf = (v: unknown): ConceptBeliefState => (v === 'observed' || v === 'prior_belief' ? v : 'unknown');

const isActionSpec = (v: unknown): v is MemoryActionSpec =>
  isRecord(v) && v.method === 'POST' && typeof v.path === 'string' && CLAIM_PATH_RE.test(v.path) && isRecord(v.body);

function sanitizeActions(value: unknown): MemoryItemActions {
  if (!isRecord(value)) return {};
  const actions: MemoryItemActions = {};
  for (const key of ACTION_KEYS) if (isActionSpec(value[key])) actions[key] = value[key];
  return actions;
}

function sanitizeThread(raw: NetworkThread): NetworkThread {
  const attempts = asArray<NetworkThread['attempts'][number]>(raw.attempts)
    .map((a, i) => ({ ...a, ordinal: a.ordinal ?? i + 1, href: sanitizeHref(a.href) }));
  const rhythm = raw.recoveryRhythm;
  const fallIndex = rhythm ? attempts.findIndex(a => a.ordinal === rhythm.fellOrdinal &&
    (a.verdict === 'incorrect' || a.verdict === 'partial')) : -1;
  const recoveryRhythm = rhythm && typeof rhythm.text === 'string' && rhythm.text.trim() && fallIndex >= 0 &&
    attempts.slice(fallIndex + 1).some(a => a.ordinal === rhythm.recoveredOrdinal && a.verdict === 'correct') ? rhythm : undefined;
  return {
    ...raw,
    holdTargetId: isUlid(raw.holdTargetId) ? raw.holdTargetId : undefined,
    held: typeof raw.held === 'boolean' ? raw.held : undefined,
    status: raw.status === 'fragile' || raw.status === 'shaky' || raw.status === 'steady' ? raw.status : 'unknown',
    companionHref: sanitizeHref(raw.companionHref),
    studyMarks: asArray<{ text: string; href: string }>(raw.studyMarks).flatMap(m => {
      const href = sanitizeHref(m?.href);
      return href && typeof m.text === 'string' ? [{ text: m.text, href }] : [];
    }),
    attempts,
    recoveryRhythm,
    misconceptions: asArray<NetworkThread['misconceptions'][number]>(raw.misconceptions).map(m => ({ ...m, held: Boolean(m.held), href: sanitizeHref(m.href) })),
    neighbors: asArray<NetworkThread['neighbors'][number]>(raw.neighbors).map(n => ({ ...n, href: sanitizeHref(n.href) })),
    evidenceHrefs: asArray<string>(raw.evidenceHrefs).filter(h => typeof h === 'string'),
  };
}

function sanitizeNetwork(raw: unknown): MemoryNetworkView | undefined {
  if (!isRecord(raw)) return undefined;
  const dirs = isRecord(raw.directives) ? raw.directives : {};
  const graph = isRecord(raw.graph) ? raw.graph : {};
  const unknowns = isRecord(raw.unknowns) ? raw.unknowns : {};
  const activity = isRecord(raw.recentActivity) ? raw.recentActivity : {};
  return {
    heldIds: asArray<string>(raw.heldIds).filter(id => typeof id === 'string'),
    keypoints: asArray<MemoryNetworkView['keypoints'][number]>(raw.keypoints)
      .filter(k => isRecord(k) && typeof k.text === 'string' && (k.lane === 'hard' || k.lane === 'soft'))
      .map(k => ({ ...k, sourceRefs: asArray(k.sourceRefs), truncated: Boolean(k.truncated) })),
    keypointOmissions: asArray(raw.keypointOmissions),
    graph: { nodeCount: num(graph.nodeCount), edgeCount: num(graph.edgeCount), capped: Boolean(graph.capped) },
    manageActions: asArray<{ id: string; actions?: unknown }>(raw.manageActions)
      .filter(e => isRecord(e) && typeof e.id === 'string')
      .map(e => ({ id: e.id, actions: sanitizeActions(e.actions) })),
    threads: asArray<NetworkThread>(raw.threads).filter(t => isRecord(t) && t.conceptId && t.title).map(sanitizeThread),
    directives: {
      goal: isRecord(dirs.goal) && typeof dirs.goal.text === 'string'
        ? { text: dirs.goal.text, witnessId: String(dirs.goal.witnessId ?? '') } : null,
      items: asArray<NetworkDirective>(dirs.items)
        .filter(d => isRecord(d) && d.id && (d.kind === 'goal' || d.kind === 'preference' || d.kind === 'refusal'))
        .map(d => ({ ...d, held: Boolean(d.held), correct: isActionSpec(d.correct) ? d.correct : undefined, forget: isActionSpec(d.forget) ? d.forget : undefined })),
    },
    unknowns: { count: num(unknowns.count), items: asArray(unknowns.items) },
    recentActivity: { corrections: num(activity.corrections), forgotten: num(activity.forgotten) },
  };
}

const sanitizeWeakRefs = (raw: unknown): WeaknessEvidenceRefView[] =>
  asArray<WeaknessEvidenceRefView>(raw)
    .filter(r => isRecord(r) && typeof r.id === 'string' && typeof r.rev === 'number')
    .map(r => {
      const href = sanitizeHref(r.href);
      return { id: r.id, rev: r.rev, ...(typeof r.itemId === 'string' ? { itemId: r.itemId } : {}), ...(href ? { href } : {}) };
    });

const sanitizeConceptProfiles = (raw: unknown, interference: ReturnType<typeof interferenceReader>): ConceptBeliefProfile[] =>
  asArray<ConceptBeliefProfile>(raw)
    .filter(p => isRecord(p) && typeof p.conceptId === 'string' && typeof p.title === 'string')
    .map(p => {
      const prob = isRecord(p.priorBelief) ? finiteNum(p.priorBelief.probability) : null;
      const { fitStatus } = p;
      const validFitStatus = fitStatus === 'prior_locked' || fitStatus === 'intercept_adapted' ||
        fitStatus === 'regularized_map' || fitStatus === 'individualized_map' || fitStatus === 'unknown';
      return {
        conceptId: p.conceptId, title: p.title, beliefState: beliefStateOf(p.beliefState),
        ...(p.beliefState === 'observed' && p.crammingRisk === true ? { crammingRisk: true } : {}),
        ...interference(p.conceptId, p),
        priorBelief: isRecord(p.priorBelief) && typeof p.priorBelief.priorReason === 'string'
          ? { priorReason: p.priorBelief.priorReason, ...(prob !== null ? { probability: prob } : {}) } : null,
        stabilityDays: finiteNum(p.stabilityDays), retrievability: finiteNum(p.retrievability),
        ...(validFitStatus ? { fitStatus } : {}),
        crossingAt: typeof p.crossingAt === 'string' ? p.crossingAt : null,
        independentCount: num(p.independentCount), fireBadge: typeof p.fireBadge === 'string' ? p.fireBadge : null,
        examProjectedRetrievability: finiteNum(p.examProjectedRetrievability),
        examWillCrossBeforeTarget: typeof p.examWillCrossBeforeTarget === 'boolean' ? p.examWillCrossBeforeTarget : null,
        evidenceRefs: sanitizeWeakRefs(p.evidenceRefs).map(({ id, rev, href }) => ({ id, rev, ...(href ? { href } : {}) })),
      };
    });

function sanitizeWeaknessSummary(raw: unknown): WeaknessSummaryView | undefined {
  if (!isRecord(raw) || (raw.status !== 'ready' && raw.status !== 'insufficient_evidence')) return undefined;
  return {
    asOf: str(raw.asOf), status: raw.status, sampleCount: num(raw.sampleCount),
    neededCount: num(raw.neededCount, 2), summary: str(raw.summary),
    topErrorStages: asArray<WeaknessSummaryView['topErrorStages'][number]>(raw.topErrorStages)
      .filter(s => isRecord(s) && typeof s.label === 'string')
      .map(s => ({ ...s, count: num(s.count), evidenceRefs: sanitizeWeakRefs(s.evidenceRefs) })),
    priorityConcepts: asArray<WeaknessSummaryView['priorityConcepts'][number]>(raw.priorityConcepts)
      .filter(c => isRecord(c) && typeof c.conceptId === 'string' && typeof c.title === 'string')
      .map(c => ({ ...c, retrievability: finiteNum(c.retrievability), evidenceRefs: sanitizeWeakRefs(c.evidenceRefs) })),
  };
}

function sanitizeMetacognitive(value: Record<string, unknown>): MetacognitivePatternsView | undefined {
  const nested = isRecord(value.metacognitivePatterns) ? value.metacognitivePatterns : null;
  if (!nested && !Array.isArray(value.metacognitiveHabits) && !Array.isArray(value.masteryIllusionAlerts)) return undefined;
  const pick = <K extends 'metacognitiveHabits' | 'masteryIllusionAlerts'>(key: K) =>
    asArray<MetacognitivePatternsView[K][number]>(Object.hasOwn(value, key) ? value[key] : nested?.[key]);
  return {
    metacognitiveHabits: pick('metacognitiveHabits')
      .filter(h => isRecord(h) && typeof h.label === 'string' && typeof h.confidenceNote === 'string' && str(h.preStartHint).trim()),
    masteryIllusionAlerts: pick('masteryIllusionAlerts')
      .filter(a => isRecord(a) && typeof a.counterexampleTarget === 'string'),
    suppressedSingletonsCount: num(value.suppressedSingletonsCount ?? nested?.suppressedSingletonsCount),
  };
}

function sanitizeMirror(raw: unknown): QuietMasteryMirrorView | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.status === 'cooldown' && typeof raw.nextEligibleAt === 'string') {
    return { status: 'cooldown', nextEligibleAt: raw.nextEligibleAt, remainingDays: num(raw.remainingDays, 1) };
  }
  if (raw.status === 'no_eligible_pair') {
    const reason = raw.reason === 'gap_too_short' || raw.reason === 'not_unprompted' ? raw.reason : 'missing_witness';
    return { status: 'no_eligible_pair', reason };
  }
  if (raw.status !== 'ready' || !isRecord(raw.card)) return undefined;
  const c = raw.card;
  if (!isRecord(c.past) || !isRecord(c.present)) return undefined;
  const { past, present } = c;
  const pHref = sanitizeHref(past.href);
  const nHref = sanitizeHref(present.href);
  return {
    status: 'ready',
    card: {
      id: String(c.id ?? ''), conceptId: String(c.conceptId ?? ''), conceptTitle: String(c.conceptTitle ?? ''),
      generatedAt: String(c.generatedAt ?? ''), weeksAgo: num(c.weeksAgo, 2),
      past: {
        workRefId: String(past.workRefId ?? ''), occurredAt: String(past.occurredAt ?? ''),
        weeksAgoLabel: String(past.weeksAgoLabel ?? ''), stuckExcerpt: String(past.stuckExcerpt ?? ''),
        ...(pHref ? { href: pHref } : {}),
      },
      present: {
        workRefId: String(present.workRefId ?? ''), occurredAt: String(present.occurredAt ?? ''),
        independentStepExcerpt: String(present.independentStepExcerpt ?? ''), ...(nHref ? { href: nHref } : {}),
      },
      badges: [], toneVerified: true,
    },
  };
}

function sanitizeAnthology(raw: unknown): ThresholdAnthologyView | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.quarters)) return undefined;
  const side = (v: Record<string, unknown>) => {
    const href = sanitizeHref(v.href);
    return { workRefId: str(v.workRefId), occurredAt: str(v.occurredAt), monthLabel: str(v.monthLabel), ...(href ? { href } : {}) };
  };
  const quarters = asArray<unknown>(raw.quarters).flatMap(q => {
    if (!isRecord(q)) return [];
    const key = str(q.key);
    const label = str(q.label);
    const entries = asArray<unknown>(q.entries).flatMap((e): ThresholdAnthologyEntryView[] => {
      if (!isRecord(e) || !str(e.id) || !isRecord(e.past) || !isRecord(e.present) || e.toneVerified !== true) return [];
      const kind = e.present.kind;
      if (kind !== 'independent' && kind !== 'inhibited_under_load') return [];
      const stuckExcerpt = str(e.past.stuckExcerpt);
      const excerpt = str(e.present.excerpt);
      if (!stuckExcerpt.trim() || !excerpt.trim()) return [];
      const pin = isRecord(e.pin) && typeof e.pin.text === 'string' ? { text: e.pin.text } : null;
      const playbook = isRecord(e.playbook) && typeof e.playbook.id === 'string'
        ? { id: e.playbook.id, strategyId: str(e.playbook.strategyId) } : null;
      return [{
        id: str(e.id), conceptId: str(e.conceptId), conceptTitle: str(e.conceptTitle), quarterKey: key, quarterLabel: label,
        past: { ...side(e.past), stuckExcerpt }, present: { ...side(e.present), excerpt, kind },
        pin, playbook, note: str(e.note) || null, toneVerified: true,
      }];
    }).slice(0, 5);
    return entries.length ? [{ key, label, entries }] : [];
  });
  return { asOf: str(raw.asOf), totalEntries: quarters.reduce((n, q) => n + q.entries.length, 0), quarters };
}

export function normalizeOverview(value: unknown): MemoryOverviewResponse {
  if (!isRecord(value)) throw new Error('记忆总览格式无效。');
  const cal = isRecord(value.calibration) ? value.calibration : {};
  const recentCal = asArray<CalibrationSummary['recent'][number]>(cal.recent);
  const total = Number.isSafeInteger(cal.totalReconciliations) ? Number(cal.totalReconciliations) : recentCal.length;
  const confirmed = Number.isSafeInteger(cal.confirmed) ? Number(cal.confirmed) : recentCal.filter(r => r.status === 'confirmed').length;
  const rawG = isRecord(value.gardening) ? value.gardening : null;
  const gardening: GardeningHealth | undefined = rawG ? {
    hotCount: num(rawG.hotCount), weeklyCount: num(rawG.weeklyCount), pendingConflicts: num(rawG.pendingConflicts),
    recent: asArray<GardeningHealth['recent'][number]>(rawG.recent)
      .filter(r => r?.actionId && r?.undoToken)
      .map(r => ({ ...r, title: r.title || '自动整理', undone: Boolean(r.undone), canUndo: Boolean(r.canUndo) && !r.undone })),
  } : undefined;
  type Playbook = NonNullable<MemoryOverviewResponse['lanes']>['playbooks'][number];
  return {
    asOf: str(value.asOf) || new Date().toISOString(),
    carePaused: typeof value.carePaused === 'boolean' ? value.carePaused : undefined,
    calmShieldActive: typeof value.calmShieldActive === 'boolean' ? value.calmShieldActive : undefined,
    calibration: {
      status: cal.status === 'available' ? 'available' : 'unknown', totalReconciliations: total, confirmed,
      missed: Number.isSafeInteger(cal.missed) ? Number(cal.missed) : Math.max(0, total - confirmed), recent: recentCal,
    },
    lanes: isRecord(value.lanes) ? { rules: asArray(value.lanes.rules), playbooks: asArray<Playbook>(value.lanes.playbooks) } : undefined,
    memoryNetwork: sanitizeNetwork(value.memoryNetwork),
    gardening,
    conceptProfiles: Array.isArray(value.conceptProfiles)
      ? sanitizeConceptProfiles(value.conceptProfiles, interferenceReader(value)) : undefined,
    beliefState: isRecord(value.beliefState)
      ? Object.fromEntries(Object.entries(value.beliefState).map(([k, v]) => [k, beliefStateOf(v)])) : undefined,
    stabilityDays: isRecord(value.stabilityDays)
      ? Object.fromEntries(Object.entries(value.stabilityDays).flatMap(([k, v]) => (finiteNum(v) !== null ? [[k, Number(v)]] : [])))
      : undefined,
    weaknessSummary: sanitizeWeaknessSummary(value.weaknessSummary),
    metacognitivePatterns: sanitizeMetacognitive(value),
    examDecay: isRecord(value.examDecay) && Array.isArray(value.examDecay.nodes) ? (value.examDecay as ExamDecayView) : undefined,
    fireEdges: Array.isArray(value.fireEdges)
      ? asArray<FireFreshnessEdgeView>(value.fireEdges).filter(e => isRecord(e) && typeof e.prereqConceptId === 'string') : undefined,
    quietMasteryMirror: sanitizeMirror(value.quietMasteryMirror),
    thresholdAnthology: sanitizeAnthology(value.thresholdAnthology),
  };
}

export function memoryOverviewPath(path = '/memory/overview', dismissedIds = readDismissedAnthologyIds()): string {
  if (path !== '/memory/overview') return path;
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const params = new URLSearchParams({ timeZone });
  for (const id of dismissedIds.slice(0, 100)) params.append('dismissedAnthologyId', id);
  return `${path}?${params.toString()}`;
}

export const fetchMemoryOverview = async (path = '/memory/overview', signal?: AbortSignal): Promise<MemoryOverviewResponse> =>
  normalizeOverview(await api<unknown>(memoryOverviewPath(path), { cache: 'no-store', ...(signal ? { signal } : {}) }));

export async function fetchRetentionComparisons(path = '/retention/comparisons'): Promise<RetentionComparisonReport | null> {
  try {
    const raw = await api<unknown>(path, { cache: 'no-store' });
    if (!isRecord(raw)) return null;
    const card = (v: unknown) => {
      const r = isRecord(v) ? v : {};
      return {
        eligible: num(r.eligible), scored: num(r.scored),
        brier: finiteNum(r.brier), calibrationError: finiteNum(r.calibrationError),
      };
    };
    return {
      verdict: str(raw.verdict, 'insufficient_sample'), verdictReason: str(raw.verdictReason),
      calibrationCurve: asArray<CalibrationCurveBinView>(raw.calibrationCurve).filter(b => isRecord(b) && typeof b.label === 'string'),
      nextEvidenceNeeded: num(raw.nextEvidenceNeeded), recorded: card(raw.recorded), shadow: card(raw.shadow),
    };
  } catch {
    return null;
  }
}

export type CalibrationScorecardSummary = {
  state: 'ready' | 'reconciled_only' | 'empty'; headline: string; sampleCount: number;
  meanPredictedPct: number | null; observedRatePct: number | null; ecePct: number | null; brier: number | null;
  bars: readonly { label: string; predictedPct: number; observedPct: number; count: number }[];
};

export function summarizeCalibrationScorecard(
  report: RetentionComparisonReport | null | undefined,
  fallback?: CalibrationSummary,
): CalibrationScorecardSummary {
  const bins = report?.calibrationCurve ?? [];
  const useRec = bins.some(b => b.recordedCount > 0 && b.recordedMeanPredicted !== null && b.recordedObservedRate !== null);
  const bars = bins.flatMap(b => {
    const [count, pred, obs] = useRec
      ? [b.recordedCount, b.recordedMeanPredicted, b.recordedObservedRate]
      : [b.shadowCount, b.shadowMeanPredicted, b.shadowObservedRate];
    return count && pred !== null && obs !== null
      ? [{ label: b.label, predictedPct: Math.round(pred * 100), observedPct: Math.round(obs * 100), count }] : [];
  });
  const totalCount = bars.reduce((sum, b) => sum + b.count, 0);
  if (totalCount > 0) {
    const meanPredictedPct = Math.round(bars.reduce((s, b) => s + b.predictedPct * b.count, 0) / totalCount);
    const observedRatePct = Math.round(bars.reduce((s, b) => s + b.observedPct * b.count, 0) / totalCount);
    const card = useRec ? report?.recorded : report?.shadow;
    return {
      state: 'ready', sampleCount: totalCount, meanPredictedPct, observedRatePct, bars,
      headline: `过去一段时间，系统说有 ${meanPredictedPct}% 把握的地方，你实际做对了 ${observedRatePct}%。`,
      ecePct: card?.calibrationError != null ? Number((card.calibrationError * 100).toFixed(1)) : null,
      brier: card?.brier != null ? Number(card.brier.toFixed(3)) : null,
    };
  }
  const n = fallback?.status === 'available' ? fallback.confirmed + fallback.missed : 0;
  if (n > 0 && fallback) {
    const hitPct = Math.round((fallback.confirmed / n) * 100);
    return {
      state: 'reconciled_only', sampleCount: n, meanPredictedPct: null, observedRatePct: hitPct, ecePct: null, brier: null, bars: [],
      headline: `过去 ${n} 次独立复测对账中，系统判断命中 ${fallback.confirmed} 次（${hitPct}%），落空 ${fallback.missed} 次。`,
    };
  }
  return {
    state: 'empty', sampleCount: 0, meanPredictedPct: null, observedRatePct: null, ecePct: null, brier: null, bars: [],
    headline: '做完几轮复测后，这里会公开我预测得准不准。',
  };
}

export async function runActionSpec(spec: MemoryActionSpec): Promise<unknown> {
  const apiPath = spec.path.startsWith('/api') ? spec.path.slice(4) : spec.path;
  try { return await api<unknown>(apiPath, { method: spec.method, body: spec.body }); }
  catch (err) {
    if (err instanceof ApiError && err.status === 404) throw new ApiError(404, '该记忆已不存在。');
    throw err;
  }
}

const postSpec = (path: string, body: Record<string, unknown>) => runActionSpec({ method: 'POST', path, body }).then(() => {});
export const postGardeningUndo = (actionId: string, undoToken: string) =>
  postSpec('/api/kb/gardening/undo', { actionId, undo_token: undoToken, requestId: submissionId() });
export async function postMemoryHold(id: string, held: boolean) {
  if (!isUlid(id)) throw new Error('暂时找不到这条记忆，请刷新后再试。');
  await postSpec(`/api/memory/claims/${id}`, { action: held ? 'hold' : 'unhold', requestId: requestId() });
  notifyTakeawayChange();
}
export const postMasteredMute = (id: string) =>
  postSpec(`/api/memory/claims/${encodeURIComponent(id)}`, { action: 'mastered_mute', requestId: requestId() });
export const postMemoryPreference = (body: Record<string, unknown>, id?: string) =>
  postSpec(id ? `/api/memory/preferences/${encodeURIComponent(id)}` : '/api/memory/preferences', body);
type ApiRebuttalKind = 'lucky_guess' | 'execution_slip' | 'feel_shaky' | 'feel_solid_verify';
const REBUTTAL_COPY: Record<ApiRebuttalKind, (title: string) => string> = {
  lucky_guess: t => `已记录「这题是蒙的」：降低这次作答对「${t}」的证据权重。`,
  execution_slip: t => `已记录「只是粗心手滑」：保留原判错记录，并降低对「${t}」掌握度的惩罚权重。`,
  feel_shaky: t => `已记录「体感还虚」：已提高「${t}」的不确定度，后续将优先温和巩固。`,
  feel_solid_verify: t => `已记录「我其实会了·待验真」：不直接抬高「${t}」掌握度，将在下次练习优先出 1 道独立题验真。`,
};
export const postCognitiveRebuttal = (body: { kind: ApiRebuttalKind; conceptId: string; targetSubmissionId?: string; note?: string }) =>
  runActionSpec({ method: 'POST', path: '/api/memory/rebuttals', body: { requestId: requestId(), ...body } }) as Promise<{
    status: 'recorded'; ref: { id: string; rev: number }; undo_token: string;
  }>;
type RebuttalUndo = { readonly id: string; readonly undoToken: string };
export const undoCognitiveRebuttal = ({ id, undoToken }: RebuttalUndo) =>
  postSpec(`/api/memory/rebuttals/${encodeURIComponent(id)}/undo`, { undo_token: undoToken });

export async function submitCognitiveRebuttal(input: {
  kind: RebuttalKind; conceptId: string; title: string; targetSubmissionId?: string | undefined; note?: string | undefined;
  holdTargetId?: string | undefined; held?: boolean | undefined;
}): Promise<{ readonly message: string; readonly undo: RebuttalUndo | { id: string; held: boolean } }> {
  if (input.kind === 'exclude_for_now') {
    const id = input.holdTargetId ?? input.conceptId;
    const nextHeld = !input.held;
    await postMemoryHold(id, nextHeld);
    const message = nextHeld
      ? `已暂不计入「${input.title}」：已移出当前提醒与复习安排，随时可恢复。`
      : `已恢复计入「${input.title}」：已恢复计入当前安排。`;
    return { message, undo: { id, held: !nextHeld } };
  }
  const apiKind: ApiRebuttalKind = input.kind === 'already_mastered' ? 'feel_solid_verify'
    : input.kind === 'guessed_downgrade' ? 'lucky_guess' : input.kind === 'careless_slip' ? 'execution_slip' : input.kind;
  const { ref, undo_token } = await postCognitiveRebuttal({
    kind: apiKind, conceptId: input.conceptId,
    ...(input.targetSubmissionId ? { targetSubmissionId: input.targetSubmissionId } : {}),
    ...(input.note ? { note: input.note } : {}),
  });
  return { message: REBUTTAL_COPY[apiKind](input.title), undo: { id: ref.id, undoToken: undo_token } };
}

export const memoryOverviewDefaults = { fetchOverview: fetchMemoryOverview, fetchComparisons: fetchRetentionComparisons };

/** 「收起这条」：旧卡壳的隐去只存本机，不上云、不删原件；随时可由学习者在本机清空。 */
const ANTHOLOGY_DISMISSED_KEY = 'mangekyo.memory-overview.anthology.dismissed';
export function readDismissedAnthologyIds(): readonly string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(ANTHOLOGY_DISMISSED_KEY) ?? '[]');
    return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}
export function dismissAnthologyEntry(id: string, previous: readonly string[]): readonly string[] {
  const next = [...new Set([...readDismissedAnthologyIds(), ...previous, id])];
  try { localStorage.setItem(ANTHOLOGY_DISMISSED_KEY, JSON.stringify(next)); } catch { /* ignore storage restrictions */ }
  return next;
}

export const postAnthologyNote = (anthologyEntryId: string, text: string) =>
  api<{ ref: { id: string; rev: number }; undo_token: string }>('/memory/preferences', {
    method: 'POST', body: { requestId: requestId(), anthologyEntryId, text },
  });
export const retractAnthologyNote = (id: string, rev: number, undoToken: string) =>
  postMemoryPreference({ action: 'retract', expectedRev: rev, requestId: requestId(), undo_token: undoToken }, id);
