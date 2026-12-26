import { useCallback } from "react";
import { api, ApiError, type OrchestratorSessionSnapshot } from "../api";
import { useLiveResource, type LiveResourceState } from "../ui/useLiveResource";

export type AiOrchestratorSession = OrchestratorSessionSnapshot;

export type AiRunningItem = {
  id: string; kind: string; title: string;
  state?: "queued" | "running" | "waiting" | "blocked" | string; status?: string;
  slotType?: string; slotKey?: string; deriver?: string; requestedTick?: string;
  generation?: number; workerProfile?: string | null; chainId?: string | null;
  hopCount?: number | null; startedAt?: string; targetRef?: string; href?: string;
};

export type AiHandoffItem = {
  id: string; channel?: "night_chain" | "research" | "retention" | "external_source" | "notion" | string;
  kind?: string; status: string; title?: string; summary: string; tick?: string;
  basisCount?: number; href?: string | null; completedAt?: string; occurredAt?: string; targetRef?: string;
};

export type AiRecentToolItem = {
  turnId: string; sessionId: string; caseId?: string; tick?: string; model?: string;
  tools?: string[]; toolCount?: number; basisCount: number; writeCount?: number;
  href?: string | null; step?: number; tool?: string; summary?: string; status?: string; occurredAt?: string;
};

export type AiUsageCallItem = {
  id: string; ownerKind?: "derivation" | "session" | string; ownerId?: string; stepKey?: string;
  label?: string; state?: "started" | "done" | "unknown" | string; route?: string | null;
  reservedMicros?: number | null; actualMicros?: number | null; startedTick?: string; endedTick?: string | null;
  purpose?: string; model?: string; costMicros?: number; status?: string; occurredAt?: string;
  promptTokens?: number | null; completionTokens?: number | null; totalTokens?: number | null;
  cacheHitRate?: number | null; requestedModel?: string | null; fallbackHop?: number | null; fallbackReason?: string | null;
};

export type AiPendingProposalItem = {
  id: string; kind: string; commandType?: string; status?: string; title: string; summary: string;
  targetId?: string | null; createdTick?: string; actionPath?: string; createdAt?: string;
  targetRef?: { id: string; type: string; rev: number };
  diff?: { op: string; targetIds?: string[]; targetRevisions?: number[] };
  actions?: {
    accept?: { method: string; path: string; body?: Record<string, unknown> };
    reject?: { method: string; path: string; body?: Record<string, unknown> };
    inspect?: { method: string; path: string };
  };
};

export type AiActivity = {
  asOf: string;
  running: AiRunningItem[];
  handoffs: AiHandoffItem[];
  recentTools: AiRecentToolItem[];
  usage: { currency: "USD_MICROS"; spentMicros: number; settledMicros?: number; recentCalls: AiUsageCallItem[] };
  pendingProposals: AiPendingProposalItem[];
  intakeDecisions?: { id: string; revision: number; title: string; summary: string; href: string }[];
  orchestratorSession?: AiOrchestratorSession;
};

export type ActivityFallback = {
  asOf: string;
  research: { status: "ready"; enabled: boolean } | { status: "unavailable" };
  today: { status: "ready"; day: string; itemCount: number; totalMinutes: number; resting: boolean } | { status: "unavailable" };
  workspace: { status: "ready"; recordCount: number; activeProviderLabel: string | null; authorizedProviders: number } | { status: "unavailable" };
  conversations: { status: "ready"; count: number } | { status: "unavailable" };
};

type TokenSummary = { total: number; prompt: number; completion: number; modelNames: string[]; countedCalls: number };
type TodaySnap = { day?: string; resting?: boolean; totalMinutes?: number; protectedItems?: unknown[]; items?: unknown[] };
type AccessSnap = { items?: unknown[]; activeProviderId?: string; providers?: { id: string; label?: string; model?: string; active?: boolean; authorized?: boolean }[] };

const tokenCount = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : null);

function callTokens(call: AiUsageCallItem) {
  const total = tokenCount(call.totalTokens);
  const prompt = tokenCount(call.promptTokens);
  const completion = tokenCount(call.completionTokens);
  if (total !== null) return { total, prompt, completion };
  return prompt !== null || completion !== null ? { total: (prompt ?? 0) + (completion ?? 0), prompt, completion } : null;
}

const TRUSTED_CALL_LABELS: Readonly<Record<string, string>> = {
  "vision-ocr": "试卷视觉识题",
  "pdf-process-vision-v2": "试卷视觉识题",
  "workbook-rubric": "作业评阅",
  "workbook-rubric-request": "作业评阅",
  "workbook-assessment": "作业评阅",
  "workbook-grade-appeal": "作业复核",
  "teaching-model": "同伴对话",
  "companion:session-title": "会话标题整理",
  "intake-mineru": "云端文档提取",
  "research-worker-v1": "后台教研执行",
  "background-research-scout-v1": "后台教研探查",
  "question-independent-solve": "题库独立解答",
  "question-contract-validation": "题库格式校验",
  "question-meta-gardening": "题库信息整理",
  "external-source-denial": "外部来源访问拦截",
  "external-source-request": "外部来源同步",
  "notion-access-denial": "外部来源访问拦截",
  "notion-request": "外部来源同步",
  "onboarding-setup": "学习画像初始化",
  "knowledge-maintenance-v1": "知识库巡检维护",
  "knowledge-maintenance-call-v1": "知识库巡检维护",
  "wave-c-bounded-maintenance-v1": "知识库巡检维护",
  "faculty-blind-review-v1": "教研质量复核",
  "faculty-cruise-v1": "后台教研巡航",
};

const SAFE_MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,79}$/;
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const INTERNAL_PREFIX_RE = /^(?:tool|turn|local|mcp|subagent|studio):/i;
const SECRET_LIKE_RE = /(?:^|[\s:=])(?:sk-|rk-|pk_|Bearer\b|token\b|apikey|api_key|secret)/i;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;
const MIN_REAL_EPOCH_MS = 946_684_800_000;
const MAX_REAL_EPOCH_MS = 8.64e15;

function safeModelIdentifier(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed === "unknown" ||
    trimmed.includes("://") ||
    ULID_RE.test(trimmed) ||
    INTERNAL_PREFIX_RE.test(trimmed) ||
    SECRET_LIKE_RE.test(trimmed)
  ) {
    return null;
  }
  return SAFE_MODEL_NAME_RE.test(trimmed) ? trimmed : null;
}

export function callTaskLabel(call: AiUsageCallItem): string {
  for (const candidate of [call.label, call.purpose]) {
    const key = typeof candidate === "string" ? candidate.trim() : "";
    if (key && Object.hasOwn(TRUSTED_CALL_LABELS, key)) return TRUSTED_CALL_LABELS[key]!;
  }
  return "模型调用";
}

export function callOccurredAtDate(call: AiUsageCallItem): Date | null {
  if (typeof call.occurredAt !== "string") return null;
  const trimmed = call.occurredAt.trim();
  if (!ISO_TIMESTAMP_RE.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms < MIN_REAL_EPOCH_MS || ms > MAX_REAL_EPOCH_MS) return null;
  return new Date(ms);
}

export function callLocalTimeText(call: AiUsageCallItem): string | null {
  const date = callOccurredAtDate(call);
  if (!date) return null;
  return date.toLocaleString("zh-CN", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

export function callModelName(call: AiUsageCallItem) {
  return safeModelIdentifier(call.model) ?? safeModelIdentifier(call.route);
}

export function callRoutingDetails(call: AiUsageCallItem) {
  const reasons: Record<string, string> = {
    timeout: "超时", rate_limit: "请求太频繁", upstream_5xx: "服务错误",
    capability_mismatch: "原模型不支持这项任务", provider_unavailable: "服务不可用",
  };
  const requested = safeModelIdentifier(call.requestedModel);
  return [
    call.fallbackHop ? `已自动切换备用模型${requested ? `（原模型 ${requested}）` : ""}` : null,
    call.fallbackReason ? reasons[call.fallbackReason] ?? (call.fallbackHop ? null : "模型已切换") : null,
    typeof call.cacheHitRate === "number" && Number.isFinite(call.cacheHitRate)
      ? `已复用 ${(call.cacheHitRate * 100).toFixed(1)}%` : null,
  ];
}

export function callTokenText(call: AiUsageCallItem) {
  const t = callTokens(call);
  if (!t) return null;
  return t.prompt !== null || t.completion !== null
    ? `↑${(t.prompt ?? 0).toLocaleString("zh-CN")} / ↓${(t.completion ?? 0).toLocaleString("zh-CN")}`
    : `${t.total.toLocaleString("zh-CN")} tokens`;
}

export function summarizeUsageTokens(calls: readonly AiUsageCallItem[]): TokenSummary | null {
  let total = 0;
  let prompt = 0;
  let completion = 0;
  let countedCalls = 0;
  const modelNames: string[] = [];
  for (const call of calls) {
    const t = callTokens(call);
    if (t) {
      countedCalls += 1;
      total += t.total;
      prompt += t.prompt ?? 0;
      completion += t.completion ?? 0;
    }
    const name = callModelName(call);
    if (name && !modelNames.includes(name)) modelNames.push(name);
  }
  return countedCalls || modelNames.length ? { total, prompt, completion, modelNames, countedCalls } : null;
}

let directEndpointUnavailable = false;

export async function readAiActivity(signal: AbortSignal, forceProbe = false) {
  if (!directEndpointUnavailable || forceProbe) {
    try {
      const activity = await api<AiActivity>("/ai/activity", { signal });
      directEndpointUnavailable = false;
      return { source: "direct" as const, activity };
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404) throw error;
      directEndpointUnavailable = true;
    }
  }

  const todayQuery = new URLSearchParams({ timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" });
  const [researchData, todayData, workspaceData, conversationData] = await Promise.all([
    api<{ enabled?: boolean }>("/research/settings", { signal }).catch(() => null),
    api<TodaySnap>(`/today?${todayQuery}`, { signal }).catch(() => null),
    api<AccessSnap>("/workspace/access", { signal }).catch(() => null),
    api<unknown[]>("/conversations", { signal }).catch(() => null),
  ]);

  const activeProvider = workspaceData?.providers?.find(p => p.active || p.id === workspaceData.activeProviderId);
  const authorizedProviders = workspaceData?.providers?.filter(p => p.authorized).length ?? 0;

  return {
    source: "fallback" as const,
    fallback: {
      asOf: new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }),
      research: researchData ? { status: "ready", enabled: Boolean(researchData.enabled) } : { status: "unavailable" },
      today: todayData
        ? {
            status: "ready",
            day: typeof todayData.day === "string" ? todayData.day : "",
            itemCount: (Array.isArray(todayData.protectedItems) ? todayData.protectedItems.length : 0)
              + (Array.isArray(todayData.items) ? todayData.items.length : 0),
            totalMinutes: typeof todayData.totalMinutes === "number" ? todayData.totalMinutes : 0,
            resting: Boolean(todayData.resting),
          }
        : { status: "unavailable" },
      workspace: workspaceData
        ? {
            status: "ready",
            recordCount: Array.isArray(workspaceData.items) ? workspaceData.items.length : 0,
            activeProviderLabel: activeProvider?.label || activeProvider?.model || null,
            authorizedProviders,
          }
        : { status: "unavailable" },
      conversations: Array.isArray(conversationData) ? { status: "ready", count: conversationData.length } : { status: "unavailable" },
    } satisfies ActivityFallback,
  };
}

export type AiActivityResult = Awaited<ReturnType<typeof readAiActivity>>;

const directActivity = (data: AiActivityResult | undefined): AiActivity | undefined =>
  data?.source === "direct" ? data.activity : undefined;

export interface UseAiActivityOptions {
  requireFreshAccess?: boolean;
  enabled?: boolean | undefined;
  cacheKey?: string | undefined;
  pollIntervalMs?: number | ((activity: AiActivity | undefined) => number) | undefined;
  pollWhen?: ((activity: AiActivity | undefined) => boolean) | undefined;
  subscribe?: ((reload: (force?: boolean, silent?: boolean) => void) => (() => void) | void) | undefined;
}

export interface AiActivityResource extends LiveResourceState<AiActivityResult> {
  activity: AiActivity | undefined;
  fallback: ActivityFallback | undefined;
}

/** 全站唯一的 AI 活动读取入口：优先直连 `/ai/activity`，旧宿主回退到四路聚合。 */
export function useAiActivity(options: UseAiActivityOptions = {}): AiActivityResource {
  const { pollIntervalMs = 0, pollWhen, cacheKey = "ai-activity" } = options;
  const fetcher = useCallback((signal: AbortSignal, meta: { force: boolean }) => readAiActivity(signal, meta.force), []);
  const state = useLiveResource<AiActivityResult>({
    fetcher,
    enabled: options.enabled,
    requireFreshAccess: options.requireFreshAccess ?? false,
    cacheKey,
    subscribe: options.subscribe,
    pollIntervalMs:
      typeof pollIntervalMs === "function" ? (data) => pollIntervalMs(directActivity(data)) : pollIntervalMs,
    pollWhen: pollWhen ? (data) => pollWhen(directActivity(data)) : undefined,
  });
  return { ...state, activity: directActivity(state.data), fallback: state.data?.source === "fallback" ? state.data.fallback : undefined };
}
