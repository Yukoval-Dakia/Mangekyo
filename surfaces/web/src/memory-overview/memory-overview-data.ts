import { api, ApiError, requestId } from '../api';
import { safeInternalHref } from '../shared/safe-navigation';
import { isRecord } from '../shared/safe-values';
import type {
  CalibrationSummary,
  GardeningHealth,
  MemoryActionSpec,
  MemoryItemActions,
  MemoryNetworkView,
  MemoryOverviewResponse,
  NetworkDirective,
  NetworkThread,
} from './types';

const ACTION_KEYS = ['correct', 'forget', 'undo', 'toggleSticky', 'masteredMute'] as const;
const CLAIM_PATH_RE = /^\/api\/memory\/claims\/[0-9A-HJKMNP-TV-Z]{26}(?:\/undo)?$/;

function isActionSpec(value: unknown): value is MemoryActionSpec {
  return isRecord(value) && value.method === 'POST' && typeof value.path === 'string' &&
    CLAIM_PATH_RE.test(value.path) && isRecord(value.body);
}

function sanitizeActions(value: unknown): MemoryItemActions {
  if (!isRecord(value)) return {};
  const actions: MemoryItemActions = {};
  for (const key of ACTION_KEYS) {
    if (isActionSpec(value[key])) actions[key] = value[key];
  }
  return actions;
}

const asArray = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
const sanitizeHref = (href: unknown) => safeInternalHref(href) ?? undefined;

function sanitizeThread(raw: NetworkThread): NetworkThread {
  const companionHref = sanitizeHref(raw.companionHref);
  return {
    ...raw,
    status: raw.status === 'fragile' || raw.status === 'shaky' || raw.status === 'steady' ? raw.status : 'unknown',
    ...(companionHref ? { companionHref } : { companionHref: undefined }),
    studyMarks: asArray<{ text: string; href: string }>(raw.studyMarks).flatMap(m => {
      const h = sanitizeHref(m?.href);
      return h && typeof m.text === 'string' ? [{ text: m.text, href: h }] : [];
    }),
    attempts: asArray<NetworkThread['attempts'][number]>(raw.attempts).map((a, i) => {
      const h = sanitizeHref(a.href);
      return { ...a, ordinal: a.ordinal ?? i + 1, ...(h ? { href: h } : { href: undefined }) };
    }),
    misconceptions: asArray<NetworkThread['misconceptions'][number]>(raw.misconceptions).map(m => {
      const h = sanitizeHref(m.href);
      return { ...m, held: Boolean(m.held), ...(h ? { href: h } : { href: undefined }) };
    }),
    neighbors: asArray<NetworkThread['neighbors'][number]>(raw.neighbors).map(n => {
      const h = sanitizeHref(n.href);
      return { ...n, ...(h ? { href: h } : { href: undefined }) };
    }),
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
    graph: { nodeCount: Number(graph.nodeCount) || 0, edgeCount: Number(graph.edgeCount) || 0, capped: Boolean(graph.capped) },
    manageActions: asArray<{ id: string; actions?: unknown }>(raw.manageActions)
      .filter(e => isRecord(e) && typeof e.id === 'string')
      .map(e => ({ id: e.id, actions: sanitizeActions(e.actions) })),
    threads: asArray<NetworkThread>(raw.threads).filter(t => isRecord(t) && t.conceptId && t.title).map(sanitizeThread),
    directives: {
      goal: isRecord(dirs.goal) && typeof dirs.goal.text === 'string'
        ? { text: dirs.goal.text, witnessId: String(dirs.goal.witnessId ?? '') } : null,
      items: asArray<NetworkDirective>(dirs.items)
        .filter(d => isRecord(d) && d.id && (d.kind === 'goal' || d.kind === 'preference' || d.kind === 'refusal'))
        .map(d => ({
          ...d, held: Boolean(d.held),
          ...(isActionSpec(d.correct) ? { correct: d.correct } : { correct: undefined }),
          ...(isActionSpec(d.forget) ? { forget: d.forget } : { forget: undefined }),
        })),
    },
    unknowns: { count: Number(unknowns.count) || 0, items: asArray(unknowns.items) },
    recentActivity: { corrections: Number(activity.corrections) || 0, forgotten: Number(activity.forgotten) || 0 },
  };
}

export function normalizeOverview(value: unknown): MemoryOverviewResponse {
  if (!isRecord(value)) throw new Error('记忆总览格式无效。');
  const cal = isRecord(value.calibration) ? value.calibration : {};
  const recentCal = asArray<CalibrationSummary['recent'][number]>(cal.recent);
  const total = Number.isSafeInteger(cal.totalReconciliations) ? Number(cal.totalReconciliations) : recentCal.length;
  const confirmed = Number.isSafeInteger(cal.confirmed) ? Number(cal.confirmed) : recentCal.filter(r => r.status === 'confirmed').length;
  const network = sanitizeNetwork(value.memoryNetwork);
  const rawG = isRecord(value.gardening) ? value.gardening : null;
  const gardening: GardeningHealth | undefined = rawG ? {
    hotCount: Number(rawG.hotCount) || 0, weeklyCount: Number(rawG.weeklyCount) || 0, pendingConflicts: Number(rawG.pendingConflicts) || 0,
    recent: asArray<GardeningHealth['recent'][number]>(rawG.recent)
      .filter(r => r?.actionId && r?.undoToken)
      .map(r => ({ ...r, title: r.title || '自动整理', undone: Boolean(r.undone), canUndo: Boolean(r.canUndo) && !r.undone })),
  } : undefined;
  const lanes = isRecord(value.lanes)
    ? { rules: asArray(value.lanes.rules), playbooks: asArray<NonNullable<MemoryOverviewResponse['lanes']>['playbooks'][number]>(value.lanes.playbooks) }
    : undefined;
  return {
    asOf: typeof value.asOf === 'string' && value.asOf ? value.asOf : new Date().toISOString(),
    calibration: {
      status: cal.status === 'available' ? 'available' : 'unknown',
      totalReconciliations: total, confirmed,
      missed: Number.isSafeInteger(cal.missed) ? Number(cal.missed) : Math.max(0, total - confirmed),
      recent: recentCal,
    },
    ...(lanes ? { lanes } : {}),
    ...(network ? { memoryNetwork: network } : {}),
    ...(gardening ? { gardening } : {}),
  };
}

export async function fetchMemoryOverview(path = '/memory/overview'): Promise<MemoryOverviewResponse> {
  return normalizeOverview(await api<unknown>(path, { cache: 'no-store' }));
}

export async function runActionSpec(spec: MemoryActionSpec): Promise<unknown> {
  const apiPath = spec.path.startsWith('/api') ? spec.path.slice(4) : spec.path;
  try {
    return await api<unknown>(apiPath, { method: spec.method, body: spec.body });
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) throw new ApiError(404, '该记忆已不存在。');
    throw err;
  }
}

export const postGardeningUndo = (actionId: string, undoToken: string) =>
  runActionSpec({ method: 'POST', path: '/api/kb/gardening/undo', body: { actionId, undo_token: undoToken, requestId: requestId() } }).then(() => {});

export const postMemoryHold = (id: string, held: boolean) =>
  runActionSpec({ method: 'POST', path: `/api/memory/claims/${encodeURIComponent(id)}`, body: { action: held ? 'hold' : 'unhold', requestId: requestId() } }).then(() => {});

export const postMasteredMute = (id: string) =>
  runActionSpec({ method: 'POST', path: `/api/memory/claims/${encodeURIComponent(id)}`, body: { action: 'mastered_mute', requestId: requestId() } }).then(() => {});

export const postMemoryPreference = (body: Record<string, unknown>, id?: string) =>
  runActionSpec({ method: 'POST', path: id ? `/api/memory/preferences/${encodeURIComponent(id)}` : '/api/memory/preferences', body }).then(() => {});

export const memoryOverviewDefaults = { fetchOverview: fetchMemoryOverview };
