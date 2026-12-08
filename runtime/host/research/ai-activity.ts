import { projectArtifactMountTrace } from '../../../executors/teaching/artifact-trace.ts';
import {
  createCommandReadContext,
  FactNotFoundError,
  factId,
  isFactUnavailable,
  listFactIds,
  listLiveFactRows,
  listPendingProposals,
  listWorkByFamily,
  manifestFactInputs,
  parseManifest,
  readable,
  revalidateManifest,
  snapshotFactReaders,
  stableId,
  type ExternalSourceCheck,
  type FactId,
  type ReadContext,
  type ReadTransaction,
  type Revision,
  type Tick,
} from '../../../kernel/src/host-api.ts';
import { effectBudgetUsage } from '../../../kernel/src/work/effects.ts';
import { readAuthorizedForegroundDigests } from '../../../modules/activity/foreground-digest.ts';
import { inspectBankQuestion } from '../../../modules/activity/iqdb-selection.ts';
import { studyTurn } from '../../../modules/activity/values.ts';
import { readActiveExternalSelectionSummary } from '../../../modules/capture/external-source.ts';
import { intakeDocument, intakeFactType, materialType } from '../../../modules/capture/views/intake-document.ts';
import { researchPurpose, researchSettings } from '../../../modules/companion/research.ts';
import { isUlidToken } from '../../../modules/companion/views/recall-budget.ts';
import {
  graphProposalCommands,
  openPendingTextbookProposal,
  readAuthorizedKnowledgeGraph,
} from '../../../modules/content/views/knowledge-graph-overview.ts';
import { createExternalSourceReader, savedExternalSourceWitnesses, verifyExternalSourceFact } from '../core/external-source-host.ts';
import { purpose as teachingPurpose, slotType } from '../core/identity.ts';
import { readCurrentQuestionVerification } from '../knowledge/iqdb.ts';
import { createKnowledgeGraphAccess } from '../knowledge/source-read.ts';
import { readAuthorizedRetention } from './learner-radar.ts';
import { listAiActivityEffects, listAiActivityFeedback, listAiActivityWork } from './research-reads.ts';
import { readWorksheetById, researchReader } from './research-sources.ts';

type AiProposalAction = { readonly method: 'POST'; readonly path: string; readonly body?: Record<string, unknown> };
export type AiHandoffItem = {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly channel: 'night_chain' | 'research' | 'retention' | 'external_source';
  readonly status: string;
  readonly tick: Tick;
  readonly basisCount: number;
  readonly href: string | null;
  readonly occurredAt?: string;
};

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const tokenCount = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
const firstToken = (...vals: unknown[]) => vals.reduce<number | null>((acc, v) => acc ?? tokenCount(v), null);
const unavailable = (error: unknown) => error instanceof FactNotFoundError || isFactUnavailable(error);
const compareTickDesc = (l: Tick, r: Tick) => {
  const diff = BigInt(r) - BigInt(l);
  return diff === 0n ? 0 : diff > 0n ? 1 : -1;
};

function classifySlot(slot: string) {
  if (slot === 'activity.studyFeedback' || slot === 'activity.teachingFeedback') return { kind: 'teaching' as const, label: '同伴对话' };
  if (slot === 'working.todo' || slot === 'companion.researchWake') return { kind: 'research' as const, label: '后台教研工作单' };
  if (slot.startsWith('predict.') || slot.startsWith('retention.')) return { kind: 'retention' as const, label: '保持预测与对账' };
  if (slot === 'capture.cloudIntake') return { kind: 'intake' as const, label: '云端文档提取' };
  if (slot === 'activity.workbookRubricAssessment' || slot === 'activity.artifactFormalAssessment')
    return { kind: 'assessment' as const, label: '自动评阅任务' };
  if (slot === 'content.questionVerification') return { kind: 'verification' as const, label: '题库独立验收' };
  return { kind: 'other' as const, label: slot };
}

function parseEffectResult(raw: unknown): Record<string, unknown> | undefined {
  if (isObject(raw)) return raw;
  if (typeof raw !== 'string' || !raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function effectTokens(result: Record<string, unknown> | undefined) {
  const u = result && isObject(result.usage) ? result.usage : undefined;
  const promptTokens = firstToken(u?.promptTokens, u?.prompt_tokens, u?.input_tokens, result?.promptTokens);
  const completionTokens = firstToken(u?.completionTokens, u?.completion_tokens, u?.output_tokens, result?.completionTokens);
  const totalTokens =
    firstToken(u?.totalTokens, u?.total_tokens, result?.totalTokens) ??
    (promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null);
  const cacheReadTokens = firstToken(u?.cacheReadTokens, u?.cache_read_input_tokens, result?.cacheReadTokens);
  const cacheCreationTokens = firstToken(u?.cacheCreationTokens, u?.cache_creation_input_tokens, result?.cacheCreationTokens);
  const normalizedTotalInputTokens = firstToken(
    u?.normalizedTotalInputTokens,
    u?.cache_total_input_tokens,
    result?.normalizedTotalInputTokens,
  );
  const hitRatio =
    typeof u?.cacheHitRate === 'number' && Number.isFinite(u.cacheHitRate)
      ? u.cacheHitRate
      : normalizedTotalInputTokens !== null && normalizedTotalInputTokens > 0 && cacheReadTokens !== null
        ? cacheReadTokens / normalizedTotalInputTokens
        : null;
  const audit = result && isObject(result.servedModelAudit) ? result.servedModelAudit : undefined;
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    cacheReadTokens,
    cacheCreationTokens,
    normalizedTotalInputTokens,
    cacheHitRate: hitRatio !== null && hitRatio >= 0 && hitRatio <= 1 ? hitRatio : null,
    fallbackHop: tokenCount(audit?.fallbackHop),
    fallbackReason: typeof audit?.fallbackReason === 'string' ? audit.fallbackReason : null,
    requestedModel: typeof audit?.requestedModel === 'string' ? audit.requestedModel : null,
  };
}

function projectTurnToolSummary(input: {
  readonly turnId: FactId;
  readonly sessionId: FactId;
  readonly caseId: string;
  readonly classroom?: boolean;
  readonly value: unknown;
  readonly manifestFactIds: readonly string[];
}) {
  if (!isObject(input.value) || input.value.action === 'reply_unavailable') return undefined;
  const { model, reportedModel, trace, evidenceIds, reads, writes, workspaceBasis } = input.value;
  const tools = Array.isArray(trace) ? trace.filter((i): i is string => typeof i === 'string').map(projectArtifactMountTrace) : [];
  const basisSet = new Set<string>(input.manifestFactIds);
  if (Array.isArray(evidenceIds)) for (const id of evidenceIds) if (typeof id === 'string') basisSet.add(id);
  for (const list of [reads, workspaceBasis]) {
    if (Array.isArray(list)) for (const item of list) if (isObject(item) && typeof item.id === 'string') basisSet.add(item.id);
  }
  return {
    turnId: input.turnId,
    sessionId: input.sessionId,
    caseId: input.caseId,
    model: typeof reportedModel === 'string' && reportedModel ? reportedModel : typeof model === 'string' ? model : 'unknown',
    tools,
    toolCount: tools.length,
    basisCount: basisSet.size,
    writeCount: Array.isArray(writes) ? writes.length : 0,
    href: input.classroom ? `/classroom/${input.sessionId}` : `/companion?session=${input.sessionId}`,
  };
}

export function projectRetentionHandoff(item: {
  readonly id: string;
  readonly kind: 'forecast' | 'reconciliation';
  readonly status?: string;
  readonly itemId: string;
  readonly effectiveTick: Tick;
  readonly evidence: readonly unknown[];
  readonly href: string;
}): AiHandoffItem {
  const isRec = item.kind === 'reconciliation';
  return {
    id: item.id,
    channel: 'retention',
    status: isRec ? (item.status ?? 'observed') : 'ready',
    title: isRec ? `保持对账 · ${item.itemId}` : `保持预测 · ${item.itemId}`,
    summary: isRec ? `对账状态：${item.status ?? 'observed'}` : '已冻结保持预测等待后测验证',
    tick: item.effectiveTick,
    basisCount: item.evidence.length,
    href: item.href,
  };
}

async function authorizeResearchTodoSpec(tx: ReadTransaction, rawSpec: unknown, check: ExternalSourceCheck) {
  if (!isObject(rawSpec)) return undefined;
  const spec = rawSpec as {
    goal?: unknown;
    workerProfile?: unknown;
    settingsRevision?: unknown;
    sourceFactRev?: { id: string; revision: number; accessEpoch: string };
    refs?: { id: string; revision: number; accessEpoch: string }[];
  };
  if (typeof spec.goal !== 'string' || typeof spec.workerProfile !== 'string' || !spec.sourceFactRev) return undefined;
  const readResearch = researchReader(tx);
  const open = async (id: FactId) => {
    try {
      return await readResearch.fact(id, { mode: 'following' });
    } catch (error) {
      if (unavailable(error)) return undefined;
      throw error;
    }
  };
  const settingsFact = await open(factId(stableId('research-settings', tx.learner)));
  if (!settingsFact || settingsFact.ref.rev !== spec.settingsRevision) return undefined;
  try {
    if (!researchSettings(settingsFact.value).enabled) return undefined;
  } catch {
    return undefined;
  }
  for (const ref of [spec.sourceFactRev, ...(Array.isArray(spec.refs) ? spec.refs : [])]) {
    const opened = await open(factId(ref.id));
    if (
      !opened ||
      opened.ref.rev !== ref.revision ||
      opened.accessEpoch !== ref.accessEpoch ||
      !(await readable(() => verifyExternalSourceFact(tx, opened, researchPurpose, check, true)))
    )
      return undefined;
  }
  return { goal: spec.goal, workerProfile: spec.workerProfile };
}

export async function readAiActivity(tx: ReadTransaction, asOf: string, check: ExternalSourceCheck) {
  const readers = snapshotFactReaders(tx);
  const readStorage = createExternalSourceReader(tx, { purpose: 'storage', check, remoteOnly: true, base: readers('storage', () => true) });
  const readTeaching = createExternalSourceReader(tx, {
    purpose: teachingPurpose,
    check,
    remoteOnly: true,
    base: readers(teachingPurpose, () => true),
  });
  const readBankQuestion: ReadContext = {
    ...createCommandReadContext(tx, teachingPurpose),
    fact: readTeaching.fact,
    slot: readCurrentQuestionVerification(tx),
  };

  const openFact = async (read: Pick<ReadContext, 'fact'>, id: FactId) => {
    try {
      return await read.fact(id, { mode: 'following' });
    } catch (error) {
      if (unavailable(error)) return undefined;
      throw error;
    }
  };
  const factVisible = async (read: Pick<ReadContext, 'fact'>, id: FactId) => Boolean(await openFact(read, id));
  const validateTurnManifest = async (rawManifest: unknown) => {
    const manifest = await readable(async () => parseManifest(rawManifest)).catch(() => undefined);
    if (!manifest || (await revalidateManifest(tx, manifest, teachingPurpose)).kind !== 'valid') return undefined;
    for (const w of await savedExternalSourceWitnesses(tx, manifest.inputs)) {
      const f = await readable(() => readTeaching.fact(factId(w.id), { mode: 'pinned', rev: w.rev as Revision }));
      if (!f || f.accessEpoch !== w.epoch) return undefined;
    }
    return (await manifestFactInputs(tx, manifest.inputs)).map(input => input.id);
  };

  const workRows = await listAiActivityWork(tx, slotType);
  const completedTodoRows = await listWorkByFamily(tx, {
    families: ['todo', 'routed_todo'],
    states: ['satisfied', 'unavailable'],
    limit: 24,
    order: 'coalesced',
  });
  const feedbackRows = await listAiActivityFeedback(tx, slotType);
  const effectRows = await listAiActivityEffects(tx);
  const proposalRows = await listPendingProposals(tx, 128);
  const worksheetRows = await listLiveFactRows(tx, { types: ['companion.researchWorksheet'], order: 'changed_desc', limit: 12 });
  const externalRows = await listLiveFactRows(tx, { types: ['capture.externalSelection'], order: 'changed_desc', limit: 16 });
  const digestResult = await readAuthorizedForegroundDigests(tx, slotType, '0', {
    read: readTeaching,
    maySend: () => true,
    authorize: async () => {},
    isManifestValid: async raw => Boolean(await validateTurnManifest(raw)),
    isUnavailable: isFactUnavailable,
  });
  const retentionData = await readAuthorizedRetention(tx, { callerPurpose: teachingPurpose, maySend: () => true }, async fact =>
    Boolean(await readable(() => verifyExternalSourceFact(tx, fact, teachingPurpose, check, true))),
  );
  const retentionHandoffs = [...retentionData.forecasts, ...retentionData.reconciliations].map(({ view }) => projectRetentionHandoff(view));
  const budgetUsage = await effectBudgetUsage(tx);
  const graphProposals = (
    await readAuthorizedKnowledgeGraph(tx, createKnowledgeGraphAccess(tx, readStorage, 'storage', check, readStorage.preloadFollowing))
  ).pendingProposals;
  const intakeIds = await listFactIds(tx, { types: [intakeFactType], order: 'changed_desc' });

  const intakeDecisions: {
    readonly id: string;
    readonly revision: number;
    readonly title: string;
    readonly summary: string;
    readonly href: string;
  }[] = [];
  for (const id of intakeIds) {
    const fact = await openFact(readStorage, id);
    if (!fact) continue;
    const doc = intakeDocument(fact.value);
    const { mediaType } = doc.original;
    if (doc.purposePreset !== 'learning' || !(mediaType.startsWith('image/') || mediaType === 'application/pdf')) continue;
    const { status, drafts, pageExtractions } = doc.extraction;
    const unclear = drafts?.questions.reduce((c, q) => c + q.unclearSegments.length, 0) ?? 0;
    const failedPage = pageExtractions?.some(p => p.status === 'failed');
    if (status === 'corrected' || status === 'pending' || !(status === 'failed' || failedPage || unclear)) continue;
    const material = await openFact(readStorage, doc.materialId);
    if (material?.type !== materialType) continue;
    intakeDecisions.push({
      id: material.ref.id,
      revision: fact.ref.rev,
      title: `核对《${doc.title}》`,
      summary: unclear ? `有 ${unclear} 处识别结果需要核对。` : '有内容未能识别，请对照原件补全。',
      href: `/materials/saved/${material.ref.id}`,
    });
  }

  const running = [];
  for (const row of workRows.rows) {
    const { kind, label } = classifySlot(row.slot_type);
    let title = label;
    let workerProfile: string | null = null;
    if (row.slot_type === slotType) {
      if (!isUlidToken(row.slot_key)) continue;
      const id = factId(row.slot_key);
      if (!(await factVisible(readTeaching, id)) && !(await factVisible(readStorage, id))) continue;
    } else if (row.slot_type === 'working.todo') {
      const authorized = await authorizeResearchTodoSpec(tx, row.spec, check);
      if (!authorized) continue;
      title = authorized.goal;
      workerProfile = authorized.workerProfile;
    } else if (row.slot_type === 'capture.cloudIntake') {
      if (!isUlidToken(row.slot_key) || !(await factVisible(readStorage, factId(row.slot_key)))) continue;
    } else {
      const scope = isObject(row.scope_keys) ? row.scope_keys : null;
      const refs = scope
        ? (['paperId', 'attemptId', 'questionId', 'sourceId'] as const).flatMap(k => (isUlidToken(scope[k]) ? [factId(scope[k])] : []))
        : [];
      let ok = true;
      for (const ref of refs) {
        if (!(await factVisible(readStorage, ref)) && !(await factVisible(readTeaching, ref))) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
    }
    const state = (
      row.state === 'blocked'
        ? 'blocked'
        : row.state === 'waiting' || row.pending === 'waiting'
          ? 'waiting'
          : row.pending === 'running'
            ? 'running'
            : 'queued'
    ) as 'queued' | 'running' | 'waiting' | 'blocked';
    running.push({
      id: row.id,
      kind,
      slotType: row.slot_type,
      slotKey: row.slot_key,
      deriver: row.deriver,
      state,
      title,
      requestedTick: row.requested_tick,
      generation: row.generation,
      workerProfile,
      chainId: row.chain_id,
      hopCount: row.hop_count,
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
    const auth = await authorizeResearchTodoSpec(tx, row.spec, check);
    if (!auth) return;
    const channel = auth.workerProfile === 'deep_analyst' ? ('research' as const) : ('night_chain' as const);
    return {
      id: row.id,
      channel,
      status: row.state === 'satisfied' ? 'completed' : 'failed',
      title: channel === 'research' ? '教研任务交班' : '夜链任务交班',
      summary: auth.goal,
      tick: row.registered_tick,
      basisCount: 1,
      href: null,
    };
  });
  const researchHandoffs = await collectHandoffs(worksheetRows, async row => {
    const opened = isUlidToken(row.id) ? await readWorksheetById(tx, factId(row.id)) : undefined;
    if (!opened) return;
    const href = opened.source ? `/api/papers/${opened.source.paperId}/attempts/${opened.worksheet.source.attemptId}/research` : null;
    return {
      id: row.id,
      channel: 'research',
      status: 'ready',
      title: opened.worksheet.title,
      summary: opened.worksheet.steps[0] ?? '后台教研复习单已就绪',
      tick: row.changedTick,
      basisCount: 1,
      href: href?.replace(/^\/api\/papers\/([^/]+)\/attempts\/([^/]+)\/research$/, '/papers/$1?attempt=$2') ?? null,
    };
  });
  const externalHandoffs = await collectHandoffs(externalRows, async row => {
    const selId = isObject(row.data) && typeof row.data.id === 'string' ? row.data.id : null;
    const opened = selId
      ? await readActiveExternalSelectionSummary(
          tx,
          createCommandReadContext(tx, 'storage'),
          id => readable(() => readStorage.fact(id, { mode: 'following' })),
          selId,
        )
      : undefined;
    if (!opened) return;
    return {
      id: row.id,
      channel: 'external_source',
      status: 'synced',
      title: opened.title,
      summary: opened.summary,
      tick: row.changedTick,
      basisCount: opened.sourceCount,
      href: '/materials',
    };
  });
  const foregroundHandoffs = await collectHandoffs(digestResult.digests, async item => {
    let href = '/companion';
    if (isUlidToken(item.id)) {
      const turnFact = await openFact(readTeaching, factId(item.id));
      if (turnFact?.type === 'activity.studyTurn') {
        try {
          const turn = studyTurn(turnFact.value);
          if (turn.classroom) href = `/classroom/${turn.sessionId}`;
        } catch {
          /* keep default */
        }
      }
    }
    return {
      id: item.id,
      channel: 'night_chain',
      status: 'completed',
      title: '前台学习交班',
      summary: item.summary,
      tick: item.tick,
      basisCount: item.sourceRefs.length,
      href,
    };
  });
  const maintenanceHandoffs = await collectHandoffs(effectRows.rows, async row => {
    if (row.state !== 'done' || row.fact_erased || row.fact_retracted || row.label !== 'knowledge-maintenance-v1') return;
    const receipt = parseEffectResult(row.result);
    const noteId = receipt?.prepNoteId;
    if (!isUlidToken(noteId)) return;
    const note = await openFact(readStorage, factId(noteId));
    if (
      !note ||
      note.type !== 'activity.workspaceEntry' ||
      !isObject(note.value) ||
      typeof note.value.title !== 'string' ||
      !note.value.title.trim()
    )
      return;
    const ranAt = receipt?.ranAtMs;
    return {
      id: noteId,
      channel: 'research',
      status: 'ready',
      tick: row.ended_tick ?? row.started_tick,
      title: `整理好了《${note.value.title}》`,
      summary: '可以打开这份学习笔记。',
      basisCount: 0,
      href: `/materials/records/${noteId}`,
      ...(typeof ranAt === 'number' && Math.abs(ranAt) <= 8.64e15 ? { occurredAt: new Date(ranAt).toISOString() } : {}),
    };
  });

  const handoffs = [
    ...foregroundHandoffs,
    ...researchHandoffs,
    ...retentionHandoffs,
    ...externalHandoffs,
    ...todoHandoffs,
    ...new Map(maintenanceHandoffs.map(i => [i.id, i])).values(),
  ]
    .sort((l, r) => compareTickDesc(l.tick, r.tick) || r.id.localeCompare(l.id))
    .slice(0, 24);

  const recentTools = [];
  for (const row of feedbackRows.rows) {
    if (!isUlidToken(row.slot_key)) continue;
    const turnId = factId(row.slot_key);
    const manifestFactIds = await validateTurnManifest(row.manifest);
    const turnFact = manifestFactIds ? await openFact(readTeaching, turnId) : undefined;
    if (!manifestFactIds || turnFact?.type !== 'activity.studyTurn') continue;
    let parsed;
    try {
      parsed = studyTurn(turnFact.value);
    } catch {
      continue;
    }
    const view = projectTurnToolSummary({
      turnId,
      sessionId: factId(parsed.sessionId),
      caseId: parsed.caseId,
      ...(parsed.classroom ? { classroom: true } : {}),
      value: row.value,
      manifestFactIds,
    });
    if (view) recentTools.push({ ...view, tick: row.effective_tick });
  }

  const recentCalls = [];
  for (const row of effectRows.rows) {
    if (row.fact_erased || row.fact_retracted) continue;
    const result = parseEffectResult(row.result);
    const served = result ? (result.servedModel ?? result.reportedModel ?? result.model) : undefined;
    recentCalls.push({
      id: `${row.owner_kind}:${row.owner_id}:${row.step_key}:${row.label}`,
      ownerKind: row.owner_kind,
      ownerId: row.owner_id,
      stepKey: row.step_key,
      label: row.label,
      state: row.state,
      model: typeof served === 'string' && served ? served : row.input_model || null,
      route: row.budget_route,
      ...effectTokens(result),
      actualMicros: row.actual_usd_micros === null ? null : Number(row.actual_usd_micros),
      startedTick: row.started_tick,
      endedTick: row.ended_tick,
    });
  }

  const settledMicros = Number(budgetUsage.settled);
  type PendingPropKind =
    | 'knowledge_edge'
    | 'graph_evolution'
    | 'knowledge_entity'
    | 'textbook_patch'
    | 'question_draft'
    | 'question_meta'
    | 'other';
  const pendingProposals: {
    readonly id: FactId | string;
    readonly kind: PendingPropKind;
    readonly commandType: string;
    readonly status: 'pending';
    readonly title: string;
    readonly summary: string;
    readonly targetId: FactId | null;
    readonly createdTick: Tick;
    readonly actions: {
      readonly accept?: AiProposalAction;
      readonly reject?: AiProposalAction;
      readonly inspect?: { readonly method: 'GET'; readonly path: string };
    };
  }[] = [];
  const pushProp = (
    id: FactId | string,
    kind: PendingPropKind,
    commandType: string,
    title: string,
    summary: string,
    targetId: FactId | null,
    createdTick: Tick,
    actions: {
      readonly accept?: AiProposalAction;
      readonly reject?: AiProposalAction;
      readonly inspect?: { readonly method: 'GET'; readonly path: string };
    } = {},
  ) => pendingProposals.push({ id, kind, commandType, status: 'pending', title, summary, targetId, createdTick, actions });
  const graphCommandSet = new Set<string>(graphProposalCommands);

  for (const entry of graphProposals) {
    if (entry.commandType === 'content.createKnowledgeEdge' || entry.commandType === 'content.createKnowledgeEntity') continue;
    const kind: PendingPropKind = entry.commandType === 'content.evolveGraph' ? 'graph_evolution' : 'knowledge_entity';
    pushProp(
      entry.proposalId,
      kind,
      entry.commandType,
      '概念调整建议',
      entry.summary,
      entry.targetId ?? entry.fromId ?? null,
      entry.createdTick,
    );
  }
  for (const row of proposalRows.rows) {
    if (graphCommandSet.has(row.type)) continue;
    if (row.type === 'content.reviseTextbookPage') {
      const opened = await openPendingTextbookProposal(readStorage, row.input, isFactUnavailable);
      if (!opened || opened.updateSource) continue;
      const path = `/api/textbooks/${opened.pageId}/proposals/${row.id}`;
      pushProp(
        row.id,
        'textbook_patch',
        row.type,
        `教材修订提议 · ${opened.title}`,
        `涉及 ${opened.blockCount} 处教材块修订`,
        opened.pageId,
        row.created_tick,
        {
          inspect: { method: 'GET', path },
          accept: { method: 'POST', path },
          reject: { method: 'POST', path, body: { blockIds: [] } },
        },
      );
      continue;
    }
    if (
      (row.type !== 'content.correctQuestion' && row.type !== 'content.saveQuestion') ||
      !isObject(row.input) ||
      !isUlidToken(row.input.id)
    )
      continue;
    const { patch, expectedRev } = row.input;
    if (!isObject(patch) || !('response_schema' in patch || 'assessment_contract' in patch)) continue;
    const targetId = factId(row.input.id);
    try {
      const q = await inspectBankQuestion(readBankQuestion, targetId);
      if (q?.public.status === 'release_ready' && q.public.rev === expectedRev) {
        pushProp(
          row.id,
          'other',
          row.type,
          `已发题目《${q.public.title}》的变更`,
          '作答或评阅规则将发生变化，须本人确认。',
          targetId,
          row.created_tick,
        );
      }
    } catch (error) {
      if (!unavailable(error) && !(error instanceof Error && error.message === '题目来源未授权教学用途或依据已变化。')) throw error;
    }
  }
  pendingProposals.sort((l, r) => compareTickDesc(l.createdTick, r.createdTick) || r.id.localeCompare(l.id));
  return {
    asOf,
    running,
    handoffs,
    recentTools,
    usage: { currency: 'USD_MICROS', spentMicros: settledMicros, settledMicros, recentCalls: recentCalls.slice(0, 20) },
    pendingProposals,
    intakeDecisions,
  };
}
