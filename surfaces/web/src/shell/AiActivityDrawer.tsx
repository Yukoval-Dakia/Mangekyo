import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import "../companion.css";
import { subscribeNotionConnection } from "../notion-connection-events";
import { ApiError, runResearchMaintenance } from "../api";
import { Icon } from "../icons";
import { formatUsdMicros } from "../shared/format-time";
import { isSafeInternalHref } from "../shared/safe-navigation";
import { Banner, Button, Chip, Disclosure, EmptyState, IconButton, LoadingIndicator, SegmentedItem, SegmentedList, SideSheet, SurfaceCard } from "../ui";
import {
  readAiActivity, callModelName, callTokenText, summarizeUsageTokens,
  type ActivityFallback, type AiActivity, type AiHandoffItem, type AiPendingProposalItem, type AiRecentToolItem, type AiRunningItem, type AiUsageCallItem,
} from "./aiActivity";

type ReadyResult = { source: "direct" | "fallback"; activity?: AiActivity; fallback?: ActivityFallback };
type ActivityState = { status: "loading" } | ({ status: "ready" } & ReadyResult) | { status: "error"; message: string };

/** 模块级 SWR 缓存：再次打开抽屉立即展示最近快照，后台静默刷新不闪白 */
let cachedReady: ReadyResult | null = null;

const ULID_SUFFIX = /\s*[·•-]?\s*(?:garden:)?[0-9A-HJKMNP-TV-Z]{26}\b/g;
const CMD_SUFFIX = /\s*[·•-]\s*[a-z][a-z0-9_]*\.[A-Za-z0-9_]+$/;
const RAW_SLUG = /^[a-z0-9]+(?:[-_.:][a-z0-9]+)+$/i;

const KIND_LABELS: Readonly<Record<string, string>> = {
  teaching: "同伴对话", research: "后台教研", retention: "记忆保持", intake: "文档提取", assessment: "自动评阅", verification: "题库核验",
};
const STATE_LABELS: Readonly<Record<string, string>> = {
  running: "进行中", queued: "排队中", waiting: "等待中", blocked: "已暂停",
};
const HANDOFF_CHANNELS: Readonly<Record<string, string>> = {
  night_chain: "后台学习整理", research: "后台学习整理", retention: "记忆保持", external_source: "外部来源同步", notion: "外部来源同步",
};
const HANDOFF_STATUS: Readonly<Record<string, string>> = {
  completed: "已完成", ready: "已就绪", synced: "已同步", observed: "已核对", confirmed: "已确认", missed: "未命中", failed: "未完成",
};
const PROPOSAL_KINDS: Readonly<Record<string, string>> = {
  knowledge_edge: "图谱关联", graph_evolution: "图谱整理", knowledge_entity: "知识概念", textbook_patch: "教材修订", question_draft: "题库草稿", question_meta: "题目补充",
};
const USAGE_CALL_LABELS: Readonly<Record<string, string>> = {
  "vision-ocr": "试卷视觉识题", "workbook-rubric": "作业评阅", "teaching-model": "同伴对话",
  "intake-mineru": "云端文档提取", "research-worker-v1": "后台教研执行", "background-research-scout-v1": "后台教研探查",
  "question-independent-solve": "题库独立解答", "question-contract-validation": "题库格式校验", "question-meta-gardening": "题库信息整理",
  "external-source-denial": "外部来源访问拦截", "external-source-request": "外部来源同步", "notion-access-denial": "外部来源访问拦截", "notion-request": "外部来源同步", "onboarding-setup": "学习画像初始化", "knowledge-maintenance-v1": "知识库巡检维护", "knowledge-maintenance-call-v1": "知识库巡检维护",
};

const isSpaHref = (href: string | null | undefined): href is string => typeof href === "string" && isSafeInternalHref(href);
const cleanTitle = (text: string) => text.replace(ULID_SUFFIX, "").replace(CMD_SUFFIX, "").trim() || text;
const runningKind = (item: AiRunningItem) => (item.slotType?.includes("Feedback") ? "teaching" : item.kind);
const isBlocked = (item: AiRunningItem) => (item.state ?? item.status ?? "") === "blocked";
const runningHref = (item: AiRunningItem) => {
  const k = runningKind(item);
  return k === "teaching" ? "/companion" : k === "intake" ? "/materials" : (k === "research" || k === "retention") ? "/today" : "/me?section=models";
};
const runningTitle = (item: AiRunningItem) => {
  const t = cleanTitle(item.title ?? "");
  return !t || /^[a-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(t) ? (KIND_LABELS[runningKind(item)] ?? "后台整理") : t;
};

function Section({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <section className="ai-drawer-section">
      <div className="ai-drawer-section-head">
        <h3>{title}</h3>
        {count !== undefined && <span className="ai-drawer-meta tnum">{count} 项</span>}
      </div>
      {children}
    </section>
  );
}

function NavHeading({ href, label, onNavigate }: { href: string | null | undefined; label: string; onNavigate: (href: string) => void }) {
  return isSpaHref(href)
    ? <a href={href} onClick={e => { e.preventDefault(); onNavigate(href); }}>{label}</a>
    : <strong>{label}</strong>;
}

function groupRunning(items: readonly AiRunningItem[], keyOf: (item: AiRunningItem) => string) {
  const map = new Map<string, { key: string; item: AiRunningItem; count: number }>();
  for (const item of items) {
    const key = keyOf(item);
    const prev = map.get(key);
    if (prev) prev.count += 1;
    else map.set(key, { key, item, count: 1 });
  }
  return Array.from(map.values());
}

function usageCallLabel(call: AiUsageCallItem) {
  const raw = (call.label ?? call.purpose ?? "").trim();
  if (!raw) return "模型调用";
  if (USAGE_CALL_LABELS[raw]) return USAGE_CALL_LABELS[raw];
  return raw.startsWith("model:") || RAW_SLUG.test(raw) ? "教研模型调用" : raw;
}

function usageCallMeta(call: AiUsageCallItem) {
  const parts: string[] = [];
  const model = callModelName(call);
  if (model) parts.push(model);
  const st = call.state ?? call.status;
  if (st === "done") parts.push("已完成");
  else if (st === "started") parts.push("进行中");
  else if (st === "unknown") parts.push("状态待确认");
  const tokens = callTokenText(call);
  if (tokens) parts.push(/\btokens$/i.test(tokens) ? tokens : `${tokens} tokens`);
  const cost = formatUsdMicros(call.actualMicros ?? call.costMicros);
  if (cost) parts.push(cost);
  return parts.join(" · ");
}

function usageHeadline(activity: AiActivity) {
  const spent = activity.usage.spentMicros;
  const summary = summarizeUsageTokens(activity.usage.recentCalls);
  if (spent === 0 && summary) {
    return {
      metric: summary.countedCalls ? `已记录 ${summary.total.toLocaleString("zh-CN")} tokens` : "用量明细待记录",
      hint: summary.modelNames.join("、") || null,
      summary,
    };
  }
  return { metric: spent ? `已结算 ${formatUsdMicros(spent)}` : "暂无费用记录", hint: null, summary };
}

function recentToolHeadline(item: AiRecentToolItem) {
  if (Array.isArray(item.tools) && item.tools.length > 0) {
    const preview = item.tools.slice(0, 3).join("、");
    const total = item.toolCount ?? item.tools.length;
    return total > 3 ? `${preview} 等 ${total} 项` : preview;
  }
  if (item.summary) return item.summary;
  if (item.tool && !RAW_SLUG.test(item.tool)) return item.tool;
  return typeof item.toolCount === "number" && item.toolCount > 0 ? `使用 ${item.toolCount} 项学习工具` : "本轮对话记录";
}

function recentToolMeta(item: AiRecentToolItem) {
  const src = item.caseId === "companion" || item.caseId === "riding" ? "同伴对话" : item.caseId === "diagnostic" ? "诊断课堂" : item.caseId === "classroom" ? "课堂" : null;
  return [
    src,
    `依据 ${item.basisCount ?? 0} 条`,
    typeof item.writeCount === "number" && item.writeCount > 0 ? `更新 ${item.writeCount} 条` : null,
    item.model && item.model !== "unknown" ? item.model : null,
  ].filter(Boolean).join(" · ");
}

function resolveProposalHref(item: AiPendingProposalItem) {
  if (isSpaHref(item.actionPath)) return item.actionPath;
  if (isSpaHref(item.actions?.inspect?.path)) return item.actions.inspect.path;
  if (item.kind === "textbook_patch") return "/textbooks";
  if (item.kind === "question_draft" || item.kind === "question_meta") return "/materials?view=iqdb";
  if (item.kind === "knowledge_edge" || item.kind === "graph_evolution" || item.kind === "knowledge_entity") return "/materials";
  return null;
}

export function AiActivityDrawer({ open, onClose, onNavigate }: { open: boolean; onClose: () => void; onNavigate: (href: string) => void }) {
  const [state, setState] = useState<ActivityState>(() => (cachedReady ? { status: "ready", ...cachedReady } : { status: "loading" }));
  const [refreshing, setRefreshing] = useState(false);
  const activeRequest = useRef<AbortController | null>(null);
  const [maintenanceBusy, setMaintenanceBusy] = useState(false);
  const [maintenanceNote, setMaintenanceNote] = useState("");

  const load = useCallback(async (forceProbe = false, silent = false) => {
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    if (silent || cachedReady) setRefreshing(true);
    else setState(prev => (prev.status === "ready" ? prev : { status: "loading" }));
    try {
      const result = await readAiActivity(controller.signal, forceProbe);
      if (controller.signal.aborted) return;
      cachedReady = result;
      setState({ status: "ready", ...result });
    } catch (error) {
      if (!controller.signal.aborted) {
        setState(prev =>
          silent && prev.status === "ready"
            ? prev
            : { status: "error", message: error instanceof Error ? error.message : "暂时无法读取 AI 运作状态。" },
        );
      }
    } finally {
      if (!controller.signal.aborted) setRefreshing(false);
    }
  }, []);

  async function runMaintenance() {
    if (maintenanceBusy) return;
    setMaintenanceBusy(true);
    setMaintenanceNote("");
    try {
      const r = await runResearchMaintenance();
      setMaintenanceNote(
        r.ran
          ? r.proposedEdges > 0 ? `巡检完成：已整理出 ${r.proposedEdges} 条知识关联待你确认。` : "巡检完成：知识库状态良好，暂无需额外整理。"
          : r.reason === "model_unavailable" ? "尚未配置可用模型，请先在学习设置里连接模型。"
          : r.reason === "research_disabled" ? "后台教研尚未开启，暂未执行巡检。"
          : r.reason === "already_running" || r.reason === "in_progress" ? "后台巡检正在进行中，完成后会在这里显示结果。"
          : "本次未执行巡检，稍后可重试。",
      );
      void load(true, true);
    } catch (error) {
      setMaintenanceNote(error instanceof ApiError && error.status === 404 ? "后台知识库巡检服务尚未启用。" : "巡检未能完成，请稍后再试。");
    } finally {
      setMaintenanceBusy(false);
    }
  }

  useEffect(() => {
    if (!open) return;
    return subscribeNotionConnection("rest", () => { void load(true, true); });
  }, [open, load]);

  useEffect(() => {
    if (!open) return;
    void load(false, Boolean(cachedReady));
    return () => activeRequest.current?.abort();
  }, [open, load]);

  const isDirectReady = state.status === "ready" && state.source === "direct";
  useEffect(() => {
    if (!open || !isDirectReady) return;
    const timer = window.setInterval(() => void load(false, true), 30_000);
    return () => window.clearInterval(timer);
  }, [open, isDirectReady, load]);

  const fallbackRows = state.status === "ready" && state.source === "fallback" && state.fallback ? [
    ["后台学习整理", state.fallback.research.status === "ready" ? (state.fallback.research.enabled ? "已开启" : "未开启") : "暂时不可用"],
    ["今日学习安排", state.fallback.today.status === "ready" ? (state.fallback.today.resting ? "今日休息" : `${state.fallback.today.itemCount} 项（约 ${state.fallback.today.totalMinutes} 分钟）`) : "暂时不可用"],
    ["学习记录与授权", state.fallback.workspace.status === "ready" ? `${state.fallback.workspace.recordCount} 条记录 · 已授权 ${state.fallback.workspace.authorizedProviders} 个模型` : "暂时不可用"],
    ["近期同伴会话", state.fallback.conversations.status === "ready" ? `${state.fallback.conversations.count} 段对话` : "暂时不可用"],
  ] as const : null;

  return (
    <SideSheet
      open={open}
      onClose={onClose}
      showScrim={false}
      title="AI 运作"
      subtitle={refreshing ? "正在静默同步最新状态…" : "后台整理、工具记录与模型用量"}
      ariaLabel="AI 运作"
      headerActions={<IconButton label="刷新状态" onClick={() => void load(true, true)} disabled={refreshing}><Icon name="history" /></IconButton>}
      footer={
        <div className="ai-drawer-footer">
          <span className="ai-drawer-meta">{maintenanceNote || "手动触发一次后台知识库整理"}</span>
          <Button variant="tonal" size="sm" loading={maintenanceBusy} onClick={() => void runMaintenance()}>
            {maintenanceBusy ? "正在巡检…" : "巡检知识库"}
          </Button>
        </div>
      }
    >
      {state.status === "loading" && <LoadingIndicator label="正在读取教研团状态…" />}
      {state.status === "error" && (
        <Banner tone="danger" action={<Button variant="text" size="sm" onClick={() => void load(true, false)}>重试</Button>}>
          {state.message}
        </Banner>
      )}
      {fallbackRows && state.status === "ready" && state.fallback && (
        <>
          <Banner tone="info">正在展示各模块实时概览（更新时间 {state.fallback.asOf}），其余明细稍后自动补齐。</Banner>
          <Section title="教研团实时读数">
            <SegmentedList ariaLabel="教研团实时读数">
              {fallbackRows.map(([label, val]) => (
                <SegmentedItem key={label}>
                  <div className="ai-drawer-row">
                    <div className="ai-drawer-row-head"><span className="ai-drawer-meta">{label}</span><strong>{val}</strong></div>
                  </div>
                </SegmentedItem>
              ))}
            </SegmentedList>
          </Section>
        </>
      )}
      {state.status === "ready" && state.activity && (() => {
        const activity = state.activity;
        const activeRunning = activity.running.filter(item => !isBlocked(item));
        const pausedTasks = activity.running.filter(item => isBlocked(item) && runningKind(item) !== "teaching");
        const groupedActive = groupRunning(activeRunning, i => [runningKind(i), runningTitle(i), runningHref(i), STATE_LABELS[i.state ?? i.status ?? ""] ?? "处理中"].join("\0"));
        const groupedPaused = groupRunning(pausedTasks, i => [runningKind(i), runningTitle(i), runningHref(i)].join("\0"));
        const quiet = activeRunning.length + pausedTasks.length + activity.handoffs.length + activity.recentTools.length + activity.pendingProposals.length === 0;
        const headline = usageHeadline(activity);

        return (
          <>
            {quiet && <EmptyState compact title="当前很安静" description="没有正在进行的后台整理或待你确认的事项，可以安心继续学习。" />}
            {groupedActive.length > 0 && (
              <Section title="正在进行" count={activeRunning.length}>
                <SegmentedList ariaLabel="正在进行的后台任务">
                  {groupedActive.map(({ key, item, count }) => {
                    const title = runningTitle(item);
                    const kindLabel = KIND_LABELS[runningKind(item)] ?? "后台整理";
                    const st = STATE_LABELS[item.state ?? item.status ?? ""] ?? "处理中";
                    return (
                      <SegmentedItem key={key}>
                        <div className="ai-drawer-row">
                          <div className="ai-drawer-row-head">
                            <NavHeading href={runningHref(item)} label={title} onNavigate={onNavigate} />
                            <Chip tone="sage" icon={<span className="m3-breathe" aria-hidden="true" />}>{count > 1 ? `${st} ×${count}` : st}</Chip>
                          </div>
                          {title !== kindLabel && <span className="ai-drawer-meta">{kindLabel}</span>}
                        </div>
                      </SegmentedItem>
                    );
                  })}
                </SegmentedList>
              </Section>
            )}
            {groupedPaused.length > 0 && (
              <Section title="已暂停任务" count={pausedTasks.length}>
                <SegmentedList ariaLabel="已暂停的后台任务">
                  {groupedPaused.map(({ key, item, count }) => {
                    const href = runningHref(item);
                    const st = STATE_LABELS[item.state ?? item.status ?? ""] ?? "已暂停";
                    return (
                      <SegmentedItem key={key}>
                        <div className="ai-drawer-row">
                          <div className="ai-drawer-row-head">
                            <strong>{runningTitle(item)}</strong>
                            <Chip tone="amber">{count > 1 ? `${st} ×${count}` : st}</Chip>
                          </div>
                          <span className="ai-drawer-meta">该后台整理已暂停，可前往对应页面核对状态。</span>
                          {isSpaHref(href) && <Button variant="text" size="sm" href={href} onNavigate={onNavigate}>{href.startsWith("/me") ? "查看设置" : "前往查看"}</Button>}
                        </div>
                      </SegmentedItem>
                    );
                  })}
                </SegmentedList>
              </Section>
            )}
            {activity.handoffs.length > 0 && (
              <Section title="后台学习整理" count={activity.handoffs.length}>
                <SegmentedList ariaLabel="后台学习整理">
                  {activity.handoffs.map((item: AiHandoffItem) => (
                    <SegmentedItem key={item.id}>
                      <div className="ai-drawer-row">
                        <div className="ai-drawer-row-head"><NavHeading href={item.href} label={cleanTitle(item.title || item.summary)} onNavigate={onNavigate} /></div>
                        {item.title && item.summary && item.summary !== item.title && <span className="ai-drawer-meta">{item.summary}</span>}
                        <span className="ai-drawer-meta">
                          {[HANDOFF_CHANNELS[item.channel ?? item.kind ?? ""] ?? "后台整理", HANDOFF_STATUS[item.status] ?? "已记录", typeof item.basisCount === "number" && item.basisCount > 0 ? `依据 ${item.basisCount} 条` : null].filter(Boolean).join(" · ")}
                        </span>
                      </div>
                    </SegmentedItem>
                  ))}
                </SegmentedList>
              </Section>
            )}
            {activity.pendingProposals.length > 0 && (
              <Section title="待确认建议" count={activity.pendingProposals.length}>
                <SegmentedList ariaLabel="待确认建议">
                  {activity.pendingProposals.map(item => (
                    <SegmentedItem key={item.id}>
                      <div className="ai-drawer-row">
                        <div className="ai-drawer-row-head">
                          <NavHeading href={resolveProposalHref(item)} label={cleanTitle(item.title)} onNavigate={onNavigate} />
                          <Chip tone="info">{PROPOSAL_KINDS[item.kind] ?? "待确认"}</Chip>
                        </div>
                        <span className="ai-drawer-meta">{item.summary}</span>
                      </div>
                    </SegmentedItem>
                  ))}
                </SegmentedList>
              </Section>
            )}
            {activity.recentTools.length > 0 && (
              <Section title="近期使用工具" count={activity.recentTools.length}>
                <SegmentedList ariaLabel="近期使用工具">
                  {activity.recentTools.map((item, i) => (
                    <SegmentedItem key={`${item.turnId}-${item.step ?? i}`}>
                      <div className="ai-drawer-row">
                        <div className="ai-drawer-row-head"><NavHeading href={item.href} label={recentToolHeadline(item)} onNavigate={onNavigate} /></div>
                        <span className="ai-drawer-meta">{recentToolMeta(item)}</span>
                      </div>
                    </SegmentedItem>
                  ))}
                </SegmentedList>
              </Section>
            )}
            <Section title="模型用量">
              <SurfaceCard tone="low" pad="compact">
                <p className="ai-drawer-metric">{headline.metric}</p>
                {headline.hint && <p className="ai-drawer-meta">{headline.hint}</p>}
                {headline.summary && headline.summary.countedCalls > 0 && activity.usage.spentMicros !== 0 && (
                  <p className="ai-drawer-meta">
                    共 {headline.summary.total.toLocaleString("zh-CN")} tokens（输入 {headline.summary.prompt.toLocaleString("zh-CN")} / 输出 {headline.summary.completion.toLocaleString("zh-CN")}）
                  </p>
                )}
                {activity.usage.recentCalls.length > 0 && (
                  <Disclosure variant="inline" summary={`查看近期调用明细（${activity.usage.recentCalls.length}）`}>
                    <SegmentedList ariaLabel="近期模型调用明细">
                      {activity.usage.recentCalls.map(call => (
                        <SegmentedItem key={call.id}>
                          <div className="ai-drawer-row">
                            <strong>{usageCallLabel(call)}</strong>
                            <span className="ai-drawer-meta">{usageCallMeta(call) || "已记录"}</span>
                          </div>
                        </SegmentedItem>
                      ))}
                    </SegmentedList>
                  </Disclosure>
                )}
              </SurfaceCard>
            </Section>
          </>
        );
      })()}
    </SideSheet>
  );
}
