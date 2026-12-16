import { useCallback } from "react";
import { api, ApiError } from "../api";
import { useLiveResource, type LiveResourceState } from "../ui/useLiveResource";

export type AiRunningItem = {
  id: string; kind: string; title: string;
  state?: "queued" | "running" | "waiting" | "blocked" | string; status?: string;
  slotType?: string; slotKey?: string; deriver?: string; requestedTick?: string;
  generation?: number; workerProfile?: string | null; chainId?: string | null;
  hopCount?: number | null; startedAt?: string; targetRef?: string;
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

export function callModelName(call: AiUsageCallItem) {
  const name = call.model ?? call.route;
  return typeof name === "string" && name.trim() && name !== "unknown" ? name.trim() : null;
}

export function callRoutingDetails(call: AiUsageCallItem) {
  const reasons: Record<string, string> = {
    timeout: "超时", rate_limit: "请求太频繁", upstream_5xx: "服务错误",
    capability_mismatch: "原模型不支持这项任务", provider_unavailable: "服务不可用",
  };
  return [
    call.fallbackHop ? `已自动切换备用模型${call.requestedModel ? `（原模型 ${call.requestedModel}）` : ""}` : null,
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
