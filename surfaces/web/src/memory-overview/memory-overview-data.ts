import {
  isRecord,
  readArray,
  readBoolean,
  readNonEmptyString,
  readSafeInt,
} from '../shared/safe-values';
import { requestId } from '../api';
import { safeInternalHref } from '../shared/safe-navigation';
import type {
  CalibrationRecord,
  CalibrationSummary,
  MemoryActionSpec,
  MemoryBasisEntry,
  MemoryHypothesisItem,
  MemoryItemActions,
  MemoryNetworkView,
  MemoryOverviewItem,
  MemoryOverviewResponse,
  NetworkDirective,
  NetworkKeypoint,
  NetworkThread,
} from './types';

const memoryOverviewPath = '/memory/overview';

export async function fetchMemoryOverview(path = memoryOverviewPath): Promise<MemoryOverviewResponse> {
  const response = await fetch(`/api${path}`, { cache: 'no-store' });
  if (!response.ok) {
    const error = new Error(response.status === 404 ? '暂未取得记忆总览。' : '读取记忆总览失败。');
    (error as Error & { status?: number }).status = response.status;
    throw error;
  }
  return normalizeOverview(await response.json());
}

function normalizeBasisEntry(value: unknown): MemoryBasisEntry | undefined {
  if (!isRecord(value)) return undefined;
  const kind = readNonEmptyString(value.kind);
  const id = readNonEmptyString(value.id);
  const rev = readSafeInt(value.rev) ?? 0;
  const accessEpoch = readNonEmptyString(value.accessEpoch);
  if (!id) return undefined;
  switch (kind) {
    case 'turn-quote':
      return { kind, id, rev, accessEpoch, excerpt: readNonEmptyString(value.excerpt), start: readSafeInt(value.start) ?? 0 };
    case 'scope-object':
      return { kind, id, rev, accessEpoch, ...(typeof value.type === 'string' ? { type: value.type } : {}) };
    case 'activity-citation': {
      const direction = value.direction === 'support' || value.direction === 'contradict' ? value.direction : 'unresolved';
      return { kind, id, rev, accessEpoch, anchor: readNonEmptyString(value.anchor), direction, excerpt: readNonEmptyString(value.excerpt) };
    }
    case 'learner-declaration':
      return { kind, id, rev, accessEpoch };
    default:
      return undefined;
  }
}

function isActionSpec(value: unknown): value is MemoryActionSpec {
  return isRecord(value) && value.method === 'POST' && typeof value.path === 'string' &&
    /^\/api\/memory\/claims\/[0-9A-HJKMNP-TV-Z]{26}(?:\/undo)?$/.test(value.path) && isRecord(value.body);
}

function normalizeActions(value: unknown): MemoryItemActions {
  if (!isRecord(value)) return {};
  const actions: MemoryItemActions = {};
  if (isActionSpec(value.correct)) actions.correct = value.correct;
  if (isActionSpec(value.forget)) actions.forget = value.forget;
  if (isActionSpec(value.undo)) actions.undo = value.undo;
  if (isActionSpec(value.toggleSticky)) actions.toggleSticky = value.toggleSticky;
  if (isActionSpec(value.masteredMute)) actions.masteredMute = value.masteredMute;
  return actions;
}

function normalizeOverviewItem(value: unknown): MemoryOverviewItem | undefined {
  if (!isRecord(value)) return undefined;
  const id = readNonEmptyString(value.id);
  if (!id) return undefined;
  const category = value.category === 'preference' || value.category === 'state' || value.category === 'refusal' ? value.category : 'claim';
  return {
    id,
    rev: readSafeInt(value.rev) ?? 0,
    accessEpoch: readNonEmptyString(value.accessEpoch),
    factType: readNonEmptyString(value.factType),
    category,
    text: readNonEmptyString(value.text, '未提供文字说明。'),
    recordedTick: readNonEmptyString(value.recordedTick),
    basis: readArray(value.basis, normalizeBasisEntry),
    actions: normalizeActions(value.actions),
  };
}

function normalizeHypothesis(value: unknown): MemoryHypothesisItem | undefined {
  if (!isRecord(value)) return undefined;
  const id = readNonEmptyString(value.id);
  if (!id) return undefined;
  const review = value.review === 'supported' || value.review === 'contradicted' || value.review === 'unresolved' ? value.review : 'unknown';
  return {
    id,
    rev: readSafeInt(value.rev) ?? 0,
    accessEpoch: readNonEmptyString(value.accessEpoch),
    factType: readNonEmptyString(value.factType),
    kind: readNonEmptyString(value.kind, 'learning'),
    status: readNonEmptyString(value.status, 'unknown'),
    text: readNonEmptyString(value.text, '未提供文字说明。'),
    ...(typeof value.sticky === 'boolean' ? { sticky: value.sticky } : {}),
    ...(value.conclusionTier === 'explicit' || value.conclusionTier === 'deductive' || value.conclusionTier === 'inductive' || value.conclusionTier === 'contradiction'
      ? { conclusionTier: value.conclusionTier } : {}),
    ...(typeof value.cognitiveState === 'string' ? { cognitiveState: value.cognitiveState } : {}),
    ...(typeof value.provenanceLabel === 'string' ? { provenanceLabel: value.provenanceLabel } : {}),
    ...(Array.isArray(value.sourceIds) ? { sourceIds: value.sourceIds.filter((s): s is string => typeof s === 'string') } : {}),
    review,
    basis: readArray(value.basis, normalizeBasisEntry),
    actions: normalizeActions(value.actions),
  };
}

function normalizeCalibration(value: unknown): CalibrationSummary {
  if (!isRecord(value)) return { status: 'unknown', totalReconciliations: 0, confirmed: 0, missed: 0, recent: [] };
  const recent = readArray<CalibrationRecord>(value.recent, (entry, index) => {
    if (!isRecord(entry)) return undefined;
    return {
      key: readNonEmptyString(entry.key, `reconciliation-${index}`),
      status: readNonEmptyString(entry.status, 'unknown'),
      conceptId: typeof entry.conceptId === 'string' && entry.conceptId ? entry.conceptId : null,
      occurredAt: readNonEmptyString(entry.occurredAt),
    };
  });
  const totalReconciliations = readSafeInt(value.totalReconciliations) ?? recent.length;
  const confirmed = readSafeInt(value.confirmed) ?? recent.filter(item => item.status === 'confirmed').length;
  return {
    status: value.status === 'available' ? 'available' : 'unknown',
    totalReconciliations,
    confirmed,
    missed: readSafeInt(value.missed) ?? Math.max(0, totalReconciliations - confirmed),
    recent,
  };
}

function normalizeKeypoint(value: unknown): NetworkKeypoint | undefined {
  if (!isRecord(value)) return undefined;
  const text = readNonEmptyString(value.text);
  if (!text || (value.lane !== 'hard' && value.lane !== 'soft')) return undefined;
  return {
    lane: value.lane,
    topic: typeof value.topic === 'string' ? value.topic as NetworkKeypoint['topic'] : 'context',
    text,
    state: readNonEmptyString(value.state, 'unknown'),
    why: readNonEmptyString(value.why),
    ...(Array.isArray(value.path) ? { path: value.path.filter((part): part is string => typeof part === 'string') } : {}),
    sourceRefs: readArray(value.sourceRefs, entry => {
      if (!isRecord(entry) || typeof entry.id !== 'string') return undefined;
      return { id: entry.id, rev: readSafeInt(entry.rev) ?? 1 };
    }),
    ...(isRecord(value.factRef) && typeof value.factRef.id === 'string'
      ? { factRef: { id: value.factRef.id, rev: readSafeInt(value.factRef.rev) ?? 1 } }
      : {}),
    truncated: readBoolean(value.truncated),
  };
}

function normalizeThread(value: unknown): NetworkThread | undefined {
  if (!isRecord(value)) return undefined;
  const conceptId = readNonEmptyString(value.conceptId);
  const title = readNonEmptyString(value.title);
  if (!conceptId || !title) return undefined;
  const status = value.status === 'fragile' || value.status === 'shaky' || value.status === 'steady' ? value.status : 'unknown';
  return {
    conceptId,
    title,
    status,
    statusText: readNonEmptyString(value.statusText),
    ...(Array.isArray(value.history) ? { history: value.history.filter((text): text is string => typeof text === 'string') } : {}),
    studyMarks: readArray(value.studyMarks, entry => {
      if (!isRecord(entry) || typeof entry.text !== 'string') return undefined;
      const href = safeInternalHref(entry.href);
      return href ? { text: entry.text, href } : undefined;
    }),
    ...(safeInternalHref(value.companionHref) ? { companionHref: safeInternalHref(value.companionHref)! } : {}),
    attempts: readArray(value.attempts, (entry, index) => {
      if (!isRecord(entry)) return undefined;
      const verdict = entry.verdict === 'correct' || entry.verdict === 'incorrect' || entry.verdict === 'partial' ? entry.verdict : 'unknown';
      return {
        ordinal: readSafeInt(entry.ordinal) ?? index + 1,
        verdict,
        occurredAt: typeof entry.occurredAt === 'string' ? entry.occurredAt : null,
        ...(typeof entry.errorStage === 'string' ? { errorStage: entry.errorStage } : {}),
        ...(safeInternalHref(entry.href) ? { href: safeInternalHref(entry.href)! } : {}),
      };
    }),
    misconceptions: readArray(value.misconceptions, entry => {
      if (!isRecord(entry) || typeof entry.id !== 'string') return undefined;
      return {
        id: entry.id,
        summary: readNonEmptyString(entry.summary),
        status: readNonEmptyString(entry.status, 'unknown'),
        supportCount: readSafeInt(entry.supportCount) ?? 0,
        contradictCount: readSafeInt(entry.contradictCount) ?? 0,
        held: readBoolean(entry.held),
        ...(safeInternalHref(entry.href) ? { href: safeInternalHref(entry.href)! } : {}),
      };
    }),
    neighbors: readArray(value.neighbors, entry => {
      if (!isRecord(entry) || typeof entry.id !== 'string') return undefined;
      return {
        id: entry.id,
        title: readNonEmptyString(entry.title),
        relation: readNonEmptyString(entry.relation),
        direction: entry.direction === 'in' ? 'in' as const : 'out' as const,
        ...(safeInternalHref(entry.href) ? { href: safeInternalHref(entry.href)! } : {}),
      };
    }),
    evidenceHrefs: Array.isArray(value.evidenceHrefs) ? value.evidenceHrefs.filter((href): href is string => typeof href === 'string') : [],
  };
}

function normalizeDirective(value: unknown): NetworkDirective | undefined {
  if (!isRecord(value)) return undefined;
  const id = readNonEmptyString(value.id);
  if (!id || (value.kind !== 'goal' && value.kind !== 'preference' && value.kind !== 'refusal')) return undefined;
  return {
    id,
    rev: readSafeInt(value.rev) ?? 0,
    accessEpoch: readNonEmptyString(value.accessEpoch),
    kind: value.kind,
    text: readNonEmptyString(value.text),
    held: readBoolean(value.held),
    ...(isActionSpec(value.correct) ? { correct: value.correct } : {}),
    ...(isActionSpec(value.forget) ? { forget: value.forget } : {}),
  };
}

function normalizeNetwork(value: unknown): MemoryNetworkView | undefined {
  if (!isRecord(value)) return undefined;
  const unknowns = isRecord(value.unknowns) ? value.unknowns : {};
  const directives = isRecord(value.directives) ? value.directives : {};
  const activity = isRecord(value.recentActivity) ? value.recentActivity : {};
  const graph = isRecord(value.graph) ? value.graph : {};
  return {
    heldIds: readArray(value.heldIds, id => typeof id === 'string' ? id : undefined),
    keypoints: readArray(value.keypoints, normalizeKeypoint),
    keypointOmissions: readArray(value.keypointOmissions, entry => {
      if (!isRecord(entry) || typeof entry.cause !== 'string') return undefined;
      return { cause: entry.cause, count: readSafeInt(entry.count) ?? 0 };
    }),
    graph: {
      nodeCount: readSafeInt(graph.nodeCount) ?? 0,
      edgeCount: readSafeInt(graph.edgeCount) ?? 0,
      capped: readBoolean(graph.capped),
    },
    manageActions: readArray(value.manageActions, entry => {
      if (!isRecord(entry) || typeof entry.id !== 'string') return undefined;
      return {
        id: entry.id,
        rev: readSafeInt(entry.rev) ?? 0,
        accessEpoch: readNonEmptyString(entry.accessEpoch),
        factType: readNonEmptyString(entry.factType),
        ...(typeof entry.kind === 'string' ? { kind: entry.kind } : {}),
        ...(typeof entry.category === 'string' ? { category: entry.category } : {}),
        text: readNonEmptyString(entry.text),
        recordedTick: readNonEmptyString(entry.recordedTick),
        actions: normalizeActions(entry.actions),
      };
    }),
    threads: readArray(value.threads, normalizeThread),
    directives: {
      goal: isRecord(directives.goal) && typeof directives.goal.text === 'string'
        ? { text: directives.goal.text, witnessId: readNonEmptyString(directives.goal.witnessId) }
        : null,
      items: readArray(directives.items, normalizeDirective),
    },
    unknowns: {
      count: readSafeInt(unknowns.count) ?? 0,
      items: readArray(unknowns.items, entry => {
        if (!isRecord(entry) || typeof entry.conceptId !== 'string') return undefined;
        return { conceptId: entry.conceptId, title: readNonEmptyString(entry.title), reason: readNonEmptyString(entry.reason) };
      }),
    },
    recentActivity: {
      corrections: readSafeInt(activity.corrections) ?? 0,
      forgotten: readSafeInt(activity.forgotten) ?? 0,
    },
  };
}

export function normalizeOverview(value: unknown): MemoryOverviewResponse {
  if (!isRecord(value)) throw new Error('记忆总览格式无效。');
  const categories = isRecord(value.categories) ? value.categories : {};
  return {
    asOf: readNonEmptyString(value.asOf, new Date().toISOString()),
    categories: {
      preference: readArray(categories.preference, normalizeOverviewItem),
      claim: readArray(categories.claim, normalizeOverviewItem),
      state: readArray(categories.state, normalizeOverviewItem),
      refusal: readArray(categories.refusal, normalizeOverviewItem),
    },
    stickyDirectives: readArray(value.stickyDirectives, normalizeOverviewItem),
    hypotheses: readArray(value.hypotheses, normalizeHypothesis),
    ...(isRecord(value.lanes) ? {
      lanes: {
        rules: readArray(value.lanes.rules, entry => {
          const item = normalizeOverviewItem(entry);
          if (!item || !isRecord(entry)) return undefined;
          return {
            ...item,
            provenanceLabel: readNonEmptyString(entry.provenanceLabel, '本人声明'),
            remainingTtlMs: typeof entry.remainingTtlMs === 'number' && Number.isFinite(entry.remainingTtlMs) ? entry.remainingTtlMs : null,
          };
        }),
        growth: readArray(value.lanes.growth, normalizeHypothesis),
        playbooks: readArray(value.lanes.playbooks, entry => {
          if (!isRecord(entry)) return undefined;
          const id = readNonEmptyString(entry.id);
          if (!id) return undefined;
          const status = entry.status === 'verified' || entry.status === 'anti_pattern' ? entry.status : 'candidate';
          return {
            id, rev: readSafeInt(entry.rev) ?? 1,
            strategyId: readNonEmptyString(entry.strategyId, id.slice(0, 8)),
            steps: Array.isArray(entry.steps) ? entry.steps.filter((s): s is string => typeof s === 'string') : [],
            counterexamples: Array.isArray(entry.counterexamples) ? entry.counterexamples.filter((s): s is string => typeof s === 'string') : [],
            status, rationale: readNonEmptyString(entry.rationale, ''),
            provenanceLabel: readNonEmptyString(entry.provenanceLabel, 'AI 实证推断'),
            conclusionTier: entry.conclusionTier === 'explicit' || entry.conclusionTier === 'deductive' || entry.conclusionTier === 'inductive' || entry.conclusionTier === 'contradiction'
              ? entry.conclusionTier : 'deductive',
            held: readBoolean(entry.held),
          };
        }),
      },
    } : {}),
    calibration: normalizeCalibration(value.calibration),
    ...(isRecord(value.weaknessSummary) ? { weaknessSummary: value.weaknessSummary as MemoryOverviewResponse['weaknessSummary'] } : {}),
    ...(normalizeNetwork(value.memoryNetwork) ? { memoryNetwork: normalizeNetwork(value.memoryNetwork) } : {}),
    ...(normalizeGardening(value.gardening) ? { gardening: normalizeGardening(value.gardening) } : {}),
  };
}

function normalizeGardening(value: unknown): MemoryOverviewResponse['gardening'] {
  if (!isRecord(value)) return undefined;
  return {
    hotCount: readSafeInt(value.hotCount) ?? 0, weeklyCount: readSafeInt(value.weeklyCount) ?? 0, pendingConflicts: readSafeInt(value.pendingConflicts) ?? 0,
    recent: readArray(value.recent, entry => {
      if (!isRecord(entry)) return undefined;
      const actionId = readNonEmptyString(entry.actionId, ''), undoToken = readNonEmptyString(entry.undoToken, '');
      return actionId && undoToken ? {
        actionId, undoToken, title: readNonEmptyString(entry.title, '自动整理'), recordedAt: readNonEmptyString(entry.recordedAt, ''),
        undone: readBoolean(entry.undone), canUndo: readBoolean(entry.canUndo) && readBoolean(entry.undone) === false,
      } : undefined;
    }),
  };
}

export async function postGardeningUndo(actionId: string, undoToken: string): Promise<void> {
  await runActionSpec({ method: 'POST', path: '/api/kb/gardening/undo', body: { actionId, undo_token: undoToken, requestId: requestId() } });
}

export async function runActionSpec(spec: MemoryActionSpec): Promise<unknown> {
  const response = await fetch(spec.path, {
    method: spec.method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(spec.body),
  });
  if (!response.ok) {
    const failure = (await response.json().catch(() => null)) as { error?: string } | null;
    const error = new Error(failure?.error ?? (response.status === 404 ? '该记忆已不存在。' : '操作未完成。'));
    (error as Error & { status?: number }).status = response.status;
    throw error;
  }
  return response.json().catch(() => null);
}

/** Toggle the 暂不带入 marker for a memory fact without touching underlying evidence. */
export async function postMemoryHold(id: string, held: boolean): Promise<void> {
  await runActionSpec({
    method: 'POST',
    path: `/api/memory/claims/${encodeURIComponent(id)}`,
    body: { action: held ? 'hold' : 'unhold', requestId: requestId() },
  });
}

/** Immediate mute for "我已经会了" (0 quiz popups; defers 1-step natural practice check). */
export async function postMasteredMute(id: string): Promise<void> {
  await runActionSpec({
    method: 'POST',
    path: `/api/memory/claims/${encodeURIComponent(id)}`,
    body: { action: 'mastered_mute', requestId: requestId() },
  });
}

export async function postMemoryPreference(body: Record<string, unknown>, id?: string): Promise<void> {
  await runActionSpec({
    method: 'POST',
    path: id ? `/api/memory/preferences/${encodeURIComponent(id)}` : '/api/memory/preferences',
    body,
  });
}

export const memoryOverviewDefaults = {
  fetchOverview: fetchMemoryOverview,
};
