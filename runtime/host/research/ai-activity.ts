import {
  listFactIds, FactNotFoundError, factId, type FactId, type ReadContext, type ReadTransaction, type Tick,
} from '@mangekyo/kernel';
import {
  listAiActivityWork, listAiActivityCompletedTodos, listAiActivityFeedback, listAiActivityEffects,
  listAiActivityProposals, listAiActivityWorksheets, listAiActivityExternalSelections,
} from './research-reads.ts';
import { graphProposalCommands, type KnowledgeGraphProposal } from '@mangekyo/module-content/facts/knowledge-graph-overview';
import { readAuthorizedForegroundDigests } from '@mangekyo/module-activity/facts/foreground-digest';
import { inspectBankQuestion } from '@mangekyo/module-activity/facts/iqdb-selection';
import { studyTurn } from '@mangekyo/module-activity/facts/values';
import { intakeDocument, intakeFactType, materialType } from '@mangekyo/module-capture/facts/intake-document';
import { isUlidToken } from '../../../modules/companion/views/recall-budget.ts';

export type AiRunningKind = 'teaching' | 'research' | 'retention' | 'intake' | 'assessment' | 'verification' | 'other';
export type AiRunningState = 'queued' | 'running' | 'waiting' | 'blocked';
export type AiRunningTask = {
  readonly id: string; readonly kind: AiRunningKind; readonly slotType: string; readonly slotKey: string;
  readonly deriver: string; readonly state: AiRunningState; readonly title: string; readonly requestedTick: Tick;
  readonly generation: number; readonly workerProfile: string | null; readonly chainId: string | null; readonly hopCount: number | null;
};
export type AiHandoffChannel = 'night_chain' | 'research' | 'retention' | 'external_source';
type AiSummaryItem = { readonly id: string; readonly title: string; readonly summary: string };
export type AiHandoffItem = AiSummaryItem & {
  readonly channel: AiHandoffChannel; readonly status: string; readonly tick: Tick;
  readonly basisCount: number; readonly href: string | null; readonly occurredAt?: string;
};
type AiTurnIdentity = { readonly turnId: FactId; readonly sessionId: FactId; readonly caseId: string };
export type AiRecentToolTurn = AiTurnIdentity & {
  readonly tick: Tick; readonly model: string; readonly tools: readonly string[]; readonly toolCount: number;
  readonly basisCount: number; readonly writeCount: number; readonly href: string;
};
export type AiUsageCall = {
  readonly id: string; readonly ownerKind: 'derivation' | 'session'; readonly ownerId: string; readonly stepKey: string;
  readonly label: string; readonly state: 'started' | 'done' | 'unknown'; readonly model: string | null; readonly route: string | null;
  readonly promptTokens: number | null; readonly completionTokens: number | null; readonly totalTokens: number | null;
  readonly cacheReadTokens: number | null; readonly cacheCreationTokens: number | null;
  readonly normalizedTotalInputTokens: number | null; readonly cacheHitRate: number | null;
  readonly fallbackHop: number | null; readonly fallbackReason: string | null; readonly requestedModel: string | null;
  readonly actualMicros: number | null; readonly startedTick: Tick; readonly endedTick: Tick | null;
};
export type AiUsageSummary = {
  readonly currency: 'USD_MICROS'; readonly spentMicros: number; readonly settledMicros: number; readonly recentCalls: readonly AiUsageCall[];
};
export type AiPendingProposalKind = 'knowledge_edge' | 'graph_evolution' | 'knowledge_entity' | 'textbook_patch' | 'question_draft' | 'question_meta' | 'other';
export type AiProposalAction = { readonly method: 'POST'; readonly path: string; readonly body?: Record<string, unknown> };
export type AiPendingProposal = AiSummaryItem & {
  readonly kind: AiPendingProposalKind; readonly commandType: string; readonly status: 'pending';
  readonly targetId: FactId | null; readonly createdTick: Tick;
  readonly actions: { readonly accept?: AiProposalAction; readonly reject?: AiProposalAction; readonly inspect?: { readonly method: 'GET'; readonly path: string } };
};
export type AiActivityResponse = {
  readonly asOf: string; readonly running: readonly AiRunningTask[]; readonly handoffs: readonly AiHandoffItem[];
  readonly recentTools: readonly AiRecentToolTurn[]; readonly usage: AiUsageSummary;
  readonly pendingProposals: readonly AiPendingProposal[]; readonly intakeDecisions: readonly (AiSummaryItem & { readonly revision: number; readonly href: string })[];
};
export type AuthorizedTurnToolView = Omit<AiRecentToolTurn, 'tick'>;
export type AiActivityPorts = {
  readonly feedbackSlotType: string; readonly readStorage: Pick<ReadContext, 'fact'>;
  readonly readTeaching: Pick<ReadContext, 'fact'>; readonly readBankQuestion: ReadContext;
  readonly isUnavailable: (error: unknown) => boolean;
  readonly authorizeTodo: (spec: unknown) => Promise<{ readonly goal: string; readonly workerProfile: string } | undefined>;
  readonly validateTurnManifest: (rawManifest: unknown) => Promise<readonly string[] | undefined>;
  readonly projectTrace: (entry: string) => string;
  readonly openResearchWorksheet: (id: FactId) => Promise<{ readonly title: string; readonly summary: string; readonly basisCount: number; readonly href: string | null } | undefined>;
  readonly readRetentionHandoffs: () => Promise<readonly AiHandoffItem[]>;
  readonly openExternalSelection: (selectionId: string) => Promise<{ readonly title: string; readonly summary: string; readonly sourceCount: number } | undefined>;
  readonly readBudgetUsage: () => Promise<{ readonly settled: bigint; readonly held: bigint }>;
  readonly readGraphProposals: () => Promise<readonly KnowledgeGraphProposal[]>;
  readonly openTextbookProposal: (proposalId: string, input: unknown) => Promise<{ readonly pageId: FactId; readonly title: string; readonly blockCount: number } | undefined>;
};

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const tokenCount = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
const firstToken = (...vals: unknown[]) => vals.reduce<number | null>((acc, v) => acc ?? tokenCount(v), null);
const compareTickDesc = (l: Tick, r: Tick) => {
  const diff = BigInt(r) - BigInt(l);
  return diff === 0n ? 0 : diff > 0n ? 1 : -1;
};

function classifySlot(slotType: string): { kind: AiRunningKind; label: string } {
  if (slotType === 'activity.studyFeedback' || slotType === 'activity.teachingFeedback') return { kind: 'teaching', label: '同伴对话' };
  if (slotType === 'working.todo' || slotType === 'companion.researchWake') return { kind: 'research', label: '后台教研工作单' };
  if (slotType.startsWith('predict.') || slotType.startsWith('retention.')) return { kind: 'retention', label: '保持预测与对账' };
  if (slotType === 'capture.cloudIntake') return { kind: 'intake', label: '云端文档提取' };
  if (slotType === 'activity.workbookRubricAssessment' || slotType === 'activity.artifactFormalAssessment') return { kind: 'assessment', label: '自动评阅任务' };
  if (slotType === 'content.questionVerification') return { kind: 'verification', label: '题库独立验收' };
  return { kind: 'other', label: slotType };
}

function parseEffectResult(raw: unknown): Record<string, unknown> | undefined {
  if (isObject(raw)) return raw;
  if (typeof raw !== 'string' || !raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isObject(parsed) ? parsed : undefined;
  } catch { return undefined; }
}

function effectTokens(result: Record<string, unknown> | undefined) {
  const u = result && isObject(result.usage) ? result.usage : undefined;
  const promptTokens = firstToken(u?.promptTokens, u?.prompt_tokens, u?.input_tokens, result?.promptTokens);
  const completionTokens = firstToken(u?.completionTokens, u?.completion_tokens, u?.output_tokens, result?.completionTokens);
  const totalTokens = firstToken(u?.totalTokens, u?.total_tokens, result?.totalTokens)
    ?? (promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null);
  const cacheReadTokens = firstToken(u?.cacheReadTokens, u?.cache_read_input_tokens, result?.cacheReadTokens);
  const cacheCreationTokens = firstToken(u?.cacheCreationTokens, u?.cache_creation_input_tokens, result?.cacheCreationTokens);
  const normalizedTotalInputTokens = firstToken(u?.normalizedTotalInputTokens, u?.cache_total_input_tokens, result?.normalizedTotalInputTokens);
  const hitRatio = typeof u?.cacheHitRate === 'number' && Number.isFinite(u.cacheHitRate) ? u.cacheHitRate
    : normalizedTotalInputTokens !== null && normalizedTotalInputTokens > 0 && cacheReadTokens !== null ? cacheReadTokens / normalizedTotalInputTokens : null;
  const audit = result && isObject(result.servedModelAudit) ? result.servedModelAudit : undefined;
  return {
    promptTokens, completionTokens, totalTokens, cacheReadTokens, cacheCreationTokens, normalizedTotalInputTokens,
    cacheHitRate: hitRatio !== null && hitRatio >= 0 && hitRatio <= 1 ? hitRatio : null,
    fallbackHop: tokenCount(audit?.fallbackHop),
    fallbackReason: typeof audit?.fallbackReason === 'string' ? audit.fallbackReason : null,
    requestedModel: typeof audit?.requestedModel === 'string' ? audit.requestedModel : null,
  };
}

function projectTurnToolSummary(input: AiTurnIdentity & {
  readonly classroom?: boolean; readonly value: unknown; readonly manifestFactIds: readonly string[]; readonly projectTrace: (entry: string) => string;
}): AuthorizedTurnToolView | undefined {
  if (!isObject(input.value) || input.value.action === 'reply_unavailable') return undefined;
  const { model, reportedModel, trace, evidenceIds, reads, writes, workspaceBasis } = input.value;
  const tools = Array.isArray(trace) ? trace.filter((i): i is string => typeof i === 'string').map(input.projectTrace) : [];
  const basisSet = new Set<string>(input.manifestFactIds);
  if (Array.isArray(evidenceIds)) for (const id of evidenceIds) if (typeof id === 'string') basisSet.add(id);
  for (const list of [reads, workspaceBasis]) {
    if (Array.isArray(list)) for (const item of list) if (isObject(item) && typeof item.id === 'string') basisSet.add(item.id);
  }
  return {
    turnId: input.turnId, sessionId: input.sessionId, caseId: input.caseId,
    model: typeof reportedModel === 'string' && reportedModel ? reportedModel : typeof model === 'string' ? model : 'unknown',
    tools, toolCount: tools.length, basisCount: basisSet.size, writeCount: Array.isArray(writes) ? writes.length : 0,
    href: input.classroom ? `/classroom/${input.sessionId}` : `/companion?session=${input.sessionId}`,
  };
}

export async function readAiActivity(tx: ReadTransaction, asOf: string, ports: AiActivityPorts): Promise<AiActivityResponse> {
  const unavailable = (error: unknown) => error instanceof FactNotFoundError || ports.isUnavailable(error);
  const openFact = async (read: Pick<ReadContext, 'fact'>, id: FactId) => {
    try { return await read.fact(id, { mode: 'following' }); }
    catch (error) { if (unavailable(error)) return undefined; throw error; }
  };
  const factVisible = async (read: Pick<ReadContext, 'fact'>, id: FactId) => Boolean(await openFact(read, id));

  const workRows = await listAiActivityWork(tx, ports.feedbackSlotType);
  const completedTodoRows = await listAiActivityCompletedTodos(tx);
  const feedbackRows = await listAiActivityFeedback(tx, ports.feedbackSlotType);
  const effectRows = await listAiActivityEffects(tx);
  const proposalRows = await listAiActivityProposals(tx);
  const worksheetRows = await listAiActivityWorksheets(tx, 'companion.researchWorksheet');
  const externalRows = await listAiActivityExternalSelections(tx, 'capture.externalSelection');
  const digestResult = await readAuthorizedForegroundDigests(tx, ports.feedbackSlotType, '0', {
    read: ports.readTeaching, maySend: () => true, authorize: async () => {},
    isManifestValid: async raw => Boolean(await ports.validateTurnManifest(raw)), isUnavailable: ports.isUnavailable,
  });
  const retentionHandoffs = await ports.readRetentionHandoffs();
  const budgetUsage = await ports.readBudgetUsage();
  const graphProposals = await ports.readGraphProposals();
  const intakeIds = await listFactIds(tx, { types: [intakeFactType], order: 'changed_desc' });

  const intakeDecisions: AiActivityResponse['intakeDecisions'][number][] = [];
  for (const id of intakeIds) {
    const fact = await openFact(ports.readStorage, id);
    if (!fact) continue;
    const doc = intakeDocument(fact.value);
    const { mediaType } = doc.original;
    if (doc.purposePreset !== 'learning' || !(mediaType.startsWith('image/') || mediaType === 'application/pdf')) continue;
    const { status, drafts, pageExtractions } = doc.extraction;
    const unclear = drafts?.questions.reduce((c, q) => c + q.unclearSegments.length, 0) ?? 0;
    const failedPage = pageExtractions?.some(p => p.status === 'failed');
    if (status === 'corrected' || status === 'pending' || !(status === 'failed' || failedPage || unclear)) continue;
    const material = await openFact(ports.readStorage, doc.materialId);
    if (material?.type !== materialType) continue;
    intakeDecisions.push({
      id: material.ref.id, revision: fact.ref.rev, title: `核对《${doc.title}》`,
      summary: unclear ? `有 ${unclear} 处识别结果需要核对。` : '有内容未能识别，请对照原件补全。',
      href: `/materials/saved/${material.ref.id}`,
    });
  }

  const running: AiRunningTask[] = [];
  for (const row of workRows.rows) {
    const { kind, label } = classifySlot(row.slot_type);
    let title = label;
    let workerProfile: string | null = null;
    if (row.slot_type === ports.feedbackSlotType) {
      if (!isUlidToken(row.slot_key)) continue;
      const id = factId(row.slot_key);
      if (!await factVisible(ports.readTeaching, id) && !await factVisible(ports.readStorage, id)) continue;
    } else if (row.slot_type === 'working.todo') {
      const authorized = await ports.authorizeTodo(row.spec);
      if (!authorized) continue;
      title = authorized.goal;
      workerProfile = authorized.workerProfile;
    } else if (row.slot_type === 'capture.cloudIntake') {
      if (!isUlidToken(row.slot_key) || !await factVisible(ports.readStorage, factId(row.slot_key))) continue;
    } else {
      const scope = isObject(row.scope_keys) ? row.scope_keys : null;
      const refs = scope
        ? (['paperId', 'attemptId', 'questionId', 'sourceId'] as const).flatMap(k => isUlidToken(scope[k]) ? [factId(scope[k])] : [])
        : [];
      let ok = true;
      for (const ref of refs) {
        if (!await factVisible(ports.readStorage, ref) && !await factVisible(ports.readTeaching, ref)) { ok = false; break; }
      }
      if (!ok) continue;
    }
    const state: AiRunningState = row.state === 'blocked' ? 'blocked'
      : row.state === 'waiting' || row.pending === 'waiting' ? 'waiting'
      : row.pending === 'running' ? 'running' : 'queued';
    running.push({
      id: row.id, kind, slotType: row.slot_type, slotKey: row.slot_key, deriver: row.deriver,
      state, title, requestedTick: row.requested_tick, generation: row.generation,
      workerProfile, chainId: row.chain_id, hopCount: row.hop_count,
    });
  }

  const collectHandoffs = async <Row>(rows: readonly Row[], fn: (row: Row) => Promise<AiHandoffItem | undefined>) => {
    const out: AiHandoffItem[] = [];
    for (const row of rows) {
      const item = await fn(row);
      if (item) out.push(item);
    }
    return out;
  };
  const todoHandoffs = await collectHandoffs(completedTodoRows.rows, async row => {
    const auth = await ports.authorizeTodo(row.spec);
    if (!auth) return;
    const channel: AiHandoffChannel = auth.workerProfile === 'deep_analyst' ? 'research' : 'night_chain';
    return {
      id: row.id, channel, status: row.state === 'satisfied' ? 'completed' : 'failed',
      title: channel === 'research' ? '教研任务交班' : '夜链任务交班',
      summary: auth.goal, tick: row.registered_tick, basisCount: 1, href: null,
    };
  });
  const researchHandoffs = await collectHandoffs(worksheetRows.rows, async row => {
    const opened = isUlidToken(row.id) ? await ports.openResearchWorksheet(factId(row.id)) : undefined;
    if (!opened) return;
    return {
      id: row.id, channel: 'research', status: 'ready', title: opened.title, summary: opened.summary, tick: row.tick, basisCount: opened.basisCount,
      href: opened.href?.replace(/^\/api\/papers\/([^/]+)\/attempts\/([^/]+)\/research$/, '/papers/$1?attempt=$2') ?? null,
    };
  });
  const externalHandoffs = await collectHandoffs(externalRows.rows, async row => {
    const opened = row.selection_id ? await ports.openExternalSelection(row.selection_id) : undefined;
    if (!opened) return;
    return { id: row.id, channel: 'external_source', status: 'synced', title: opened.title, summary: opened.summary, tick: row.tick, basisCount: opened.sourceCount, href: '/materials' };
  });
  const foregroundHandoffs = await collectHandoffs(digestResult.digests, async item => {
    let href = '/companion';
    if (isUlidToken(item.id)) {
      const turnFact = await openFact(ports.readTeaching, factId(item.id));
      if (turnFact?.type === 'activity.studyTurn') {
        try {
          const turn = studyTurn(turnFact.value);
          if (turn.classroom) href = `/classroom/${turn.sessionId}`;
        } catch { /* keep default */ }
      }
    }
    return { id: item.id, channel: 'night_chain', status: 'completed', title: '前台学习交班', summary: item.summary, tick: item.tick, basisCount: item.sourceRefs.length, href };
  });
  const maintenanceHandoffs = await collectHandoffs(effectRows.rows, async row => {
    if (row.state !== 'done' || row.fact_erased || row.fact_retracted || row.label !== 'knowledge-maintenance-v1') return;
    const receipt = parseEffectResult(row.result);
    const noteId = receipt?.prepNoteId;
    if (!isUlidToken(noteId)) return;
    const note = await openFact(ports.readStorage, factId(noteId));
    if (!note || note.type !== 'activity.workspaceEntry' || !isObject(note.value) || typeof note.value.title !== 'string' || !note.value.title.trim()) return;
    const ranAt = receipt?.ranAtMs;
    return {
      id: noteId, channel: 'research', status: 'ready', tick: row.ended_tick ?? row.started_tick,
      title: `整理好了《${note.value.title}》`, summary: '可以打开这份学习笔记。', basisCount: 0, href: `/materials/records/${noteId}`,
      ...(typeof ranAt === 'number' && Math.abs(ranAt) <= 8.64e15 ? { occurredAt: new Date(ranAt).toISOString() } : {}),
    };
  });

  const handoffs = [
    ...foregroundHandoffs, ...researchHandoffs, ...retentionHandoffs, ...externalHandoffs, ...todoHandoffs,
    ...new Map(maintenanceHandoffs.map(i => [i.id, i])).values(),
  ].sort((l, r) => compareTickDesc(l.tick, r.tick) || r.id.localeCompare(l.id)).slice(0, 24);

  const recentTools: AiRecentToolTurn[] = [];
  for (const row of feedbackRows.rows) {
    if (!isUlidToken(row.slot_key)) continue;
    const turnId = factId(row.slot_key);
    const manifestFactIds = await ports.validateTurnManifest(row.manifest);
    const turnFact = manifestFactIds ? await openFact(ports.readTeaching, turnId) : undefined;
    if (!manifestFactIds || turnFact?.type !== 'activity.studyTurn') continue;
    let parsed;
    try { parsed = studyTurn(turnFact.value); } catch { continue; }
    const view = projectTurnToolSummary({
      turnId, sessionId: factId(parsed.sessionId), caseId: parsed.caseId,
      ...(parsed.classroom ? { classroom: true } : {}), value: row.value, manifestFactIds, projectTrace: ports.projectTrace,
    });
    if (view) recentTools.push({ ...view, tick: row.effective_tick });
  }

  const recentCalls: AiUsageCall[] = [];
  for (const row of effectRows.rows) {
    if (row.fact_erased || row.fact_retracted) continue;
    const result = parseEffectResult(row.result);
    const served = result ? (result.servedModel ?? result.reportedModel ?? result.model) : undefined;
    recentCalls.push({
      id: `${row.owner_kind}:${row.owner_id}:${row.step_key}:${row.label}`,
      ownerKind: row.owner_kind, ownerId: row.owner_id, stepKey: row.step_key, label: row.label, state: row.state,
      model: typeof served === 'string' && served ? served : row.input_model || null,
      route: row.budget_route, ...effectTokens(result),
      actualMicros: row.actual_usd_micros === null ? null : Number(row.actual_usd_micros),
      startedTick: row.started_tick, endedTick: row.ended_tick,
    });
  }

  const settledMicros = Number(budgetUsage.settled);
  const pendingProposals: AiPendingProposal[] = [];
  const pushProp = (
    id: FactId | string, kind: AiPendingProposalKind, commandType: string, title: string, summary: string,
    targetId: FactId | null, createdTick: Tick, actions: AiPendingProposal['actions'] = {},
  ) => pendingProposals.push({ id, kind, commandType, status: 'pending', title, summary, targetId, createdTick, actions });
  const graphCommandSet = new Set<string>(graphProposalCommands);

  for (const entry of graphProposals) {
    if (entry.commandType === 'content.createKnowledgeEdge' || entry.commandType === 'content.createKnowledgeEntity') continue;
    const kind: AiPendingProposalKind = entry.commandType === 'content.evolveGraph' ? 'graph_evolution' : 'knowledge_entity';
    pushProp(entry.proposalId, kind, entry.commandType, '概念调整建议', entry.summary, entry.targetId ?? entry.fromId ?? null, entry.createdTick);
  }
  for (const row of proposalRows.rows) {
    if (graphCommandSet.has(row.type)) continue;
    if (row.type === 'content.reviseTextbookPage') {
      const opened = await ports.openTextbookProposal(row.id, row.input);
      if (!opened) continue;
      const path = `/api/textbooks/${opened.pageId}/proposals/${row.id}`;
      pushProp(row.id, 'textbook_patch', row.type, `教材修订提议 · ${opened.title}`, `涉及 ${opened.blockCount} 处教材块修订`, opened.pageId, row.created_tick, {
        inspect: { method: 'GET', path }, accept: { method: 'POST', path }, reject: { method: 'POST', path, body: { blockIds: [] } },
      });
      continue;
    }
    if ((row.type !== 'content.correctQuestion' && row.type !== 'content.saveQuestion') || !isObject(row.input) || !isUlidToken(row.input.id)) continue;
    const { patch, expectedRev } = row.input;
    if (!isObject(patch) || !('response_schema' in patch || 'assessment_contract' in patch)) continue;
    const targetId = factId(row.input.id);
    try {
      const q = await inspectBankQuestion(ports.readBankQuestion, targetId);
      if (q?.public.status === 'release_ready' && q.public.rev === expectedRev) {
        pushProp(row.id, 'other', row.type, `已发题目《${q.public.title}》的变更`, '作答或评阅规则将发生变化，须本人确认。', targetId, row.created_tick);
      }
    } catch (error) {
      if (!unavailable(error) && !(error instanceof Error && error.message === '题目来源未授权教学用途或依据已变化。')) throw error;
    }
  }
  pendingProposals.sort((l, r) => compareTickDesc(l.createdTick, r.createdTick) || r.id.localeCompare(l.id));
  return {
    asOf, running, handoffs, recentTools,
    usage: { currency: 'USD_MICROS', spentMicros: settledMicros, settledMicros, recentCalls: recentCalls.slice(0, 20) },
    pendingProposals, intakeDecisions,
  };
}

export function projectRetentionHandoff(item: {
  readonly id: string; readonly kind: 'forecast' | 'reconciliation'; readonly status?: string;
  readonly itemId: string; readonly effectiveTick: Tick; readonly evidence: readonly unknown[]; readonly href: string;
}): AiHandoffItem {
  const isRec = item.kind === 'reconciliation';
  return {
    id: item.id, channel: 'retention', status: isRec ? item.status ?? 'observed' : 'ready',
    title: isRec ? `保持对账 · ${item.itemId}` : `保持预测 · ${item.itemId}`,
    summary: isRec ? `对账状态：${item.status ?? 'observed'}` : '已冻结保持预测等待后测验证',
    tick: item.effectiveTick, basisCount: item.evidence.length, href: item.href,
  };
}
