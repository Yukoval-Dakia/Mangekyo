import { iteratePendingProposals } from '@mangekyo/kernel';
import { projectArtifactMountTrace } from '@mangekyo/teaching/artifact-trace';
import {
  createCommandReadContext, FactNotFoundError, factId, isExternalSourceTransientError, isFactUnavailable, listFactIds, listLiveFactRows,
  listWorkByFamily, manifestFactInputs, parseManifest, readable, revalidateManifest, snapshotFactReaders, stableId,
  type ExternalSourceCheck, type FactId, type ReadContext, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { readAuthorizedForegroundDigests, type ForegroundDigest } from '@mangekyo/module-activity/views/foreground-digest';
import { inspectBankQuestion } from '@mangekyo/module-activity/views/iqdb-selection';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { matchingRubricAssessment, rubricAssessmentIdentity } from '@mangekyo/module-activity/views/workbook-assessment-values';
import { selectWorkbookRubricAssessment } from '@mangekyo/module-activity/views/workbook-operations';
import {
  mayAssessItem, workbookAttempt, workbookAttemptType,
  workbookRubricAssessment, workbookRubricAssessmentType,
} from '@mangekyo/module-activity/views/workbook-values';
import { effectBudgetUsage } from '@mangekyo/kernel/host-api';
import { readActiveExternalSelectionSummary } from '@mangekyo/module-capture/views/external-source';
import { intakeDocument, intakeFactType, materialType } from '@mangekyo/module-capture/views/intake-document';
import { researchPurpose, researchSettings } from '@mangekyo/module-companion/views/research';
import {
  createKnowledgeEdgeCommand, knowledgeEdgeLabels, knowledgeEdgeType, parseEdgeWrite, withdrawKnowledgeEdgeCommand,
} from '@mangekyo/module-content/views/knowledge-edge';
import { AssetBasisError, assetType } from '@mangekyo/module-content/views/asset-contract';
import { safeSlice } from '@mangekyo/module-content/views/parse';
import { parseTextbookRevision } from '@mangekyo/module-content/views/textbook-edits';
import { textbookPageType } from '@mangekyo/module-content/views/textbook-page';
import { isUlidToken } from '@mangekyo/module-companion/views/recall-budget';
import {
  graphProposalCommands, openPendingGraphProposal,
  openPendingTextbookProposal,
} from '@mangekyo/module-content/views/knowledge-graph-overview';
import { loadGraphRefusalState, proposalReviewActions } from '../core/decisions.ts';
import { createExternalSourceReader, savedExternalSourceWitnesses, verifyExternalSourceFact } from '../core/external-source-host.ts';
import { purpose as teachingPurpose, slotType } from '../core/identity.ts';
import { readCurrentQuestionVerification } from '../knowledge/iqdb.ts';
import { pendingDescription } from '../knowledge/organizer-relations.ts';
import { reviewTextbookEdits } from '../knowledge/textbook.ts';
import { reviewQuestionMeta } from '../knowledge/question-meta-review.ts';
import { createKnowledgeGraphAccess, verifyPaperSources, type ResolvedWorkspaceSource } from '../knowledge/source-read.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { readAuthorizedRetention } from '../knowledge/learner-radar.ts';
import { readOrchestratorSessionView } from './orchestrator-session.ts';
import { listAiActivityEffects, listAiActivityFeedback, listAiActivityWork } from './research-reads.ts';
import { isRecord, trySync } from './research-shared.ts';
import { readWorksheetById } from './research-sources.ts';

export type AiHandoffItem = {
  readonly id: string; readonly title: string; readonly summary: string;
  readonly channel: 'night_chain' | 'research' | 'retention' | 'external_source';
  readonly status: string; readonly tick: Tick; readonly basisCount: number;
  readonly href: string | null; readonly occurredAt?: string;
};

const tokenCount = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
const firstToken = (...vals: unknown[]) => vals.reduce<number | null>((acc, v) => acc ?? tokenCount(v), null);
const unavailable = (error: unknown) => error instanceof FactNotFoundError || isFactUnavailable(error);
type SnapshotReader = ReturnType<ReturnType<typeof snapshotFactReaders>>;
const openFollowing = (read: Pick<SnapshotReader, 'fact'>, id: FactId) => readable(() => read.fact(id, { mode: 'following' }));
const compareTickDesc = (l: Tick, r: Tick) => (BigInt(r) > BigInt(l) ? 1 : BigInt(r) < BigInt(l) ? -1 : 0);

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
  if (isRecord(raw)) return raw;
  const parsed = typeof raw === 'string' && raw ? trySync(() => JSON.parse(raw) as unknown) : undefined;
  return isRecord(parsed) ? parsed : undefined;
}

function effectTokens(result: Record<string, unknown> | undefined) {
  const u = result && isRecord(result.usage) ? result.usage : undefined;
  const promptTokens = firstToken(u?.promptTokens, u?.prompt_tokens, u?.input_tokens, result?.promptTokens);
  const completionTokens = firstToken(u?.completionTokens, u?.completion_tokens, u?.output_tokens, result?.completionTokens);
  const totalTokens =
    firstToken(u?.totalTokens, u?.total_tokens, result?.totalTokens) ??
    (promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null);
  const cacheReadTokens = firstToken(u?.cacheReadTokens, u?.cache_read_input_tokens, result?.cacheReadTokens);
  const cacheCreationTokens = firstToken(u?.cacheCreationTokens, u?.cache_creation_input_tokens, result?.cacheCreationTokens);
  const normalizedTotalInputTokens = firstToken(
    u?.normalizedTotalInputTokens, u?.cache_total_input_tokens, result?.normalizedTotalInputTokens,
  );
  const hitRatio =
    typeof u?.cacheHitRate === 'number' && Number.isFinite(u.cacheHitRate)
      ? u.cacheHitRate
      : normalizedTotalInputTokens !== null && normalizedTotalInputTokens > 0 && cacheReadTokens !== null
        ? cacheReadTokens / normalizedTotalInputTokens
        : null;
  const audit = result && isRecord(result.servedModelAudit) ? result.servedModelAudit : undefined;
  return {
    promptTokens, completionTokens, totalTokens, cacheReadTokens, cacheCreationTokens, normalizedTotalInputTokens,
    cacheHitRate: hitRatio !== null && hitRatio >= 0 && hitRatio <= 1 ? hitRatio : null,
    fallbackHop: tokenCount(audit?.fallbackHop),
    fallbackReason: typeof audit?.fallbackReason === 'string' ? audit.fallbackReason : null,
    requestedModel: typeof audit?.requestedModel === 'string' ? audit.requestedModel : null,
  };
}

function projectTurnToolSummary(input: {
  readonly turnId: FactId; readonly sessionId: FactId; readonly caseId: string;
  readonly classroom?: boolean; readonly value: unknown; readonly manifestFactIds: readonly string[];
}) {
  if (!isRecord(input.value) || input.value.action === 'reply_unavailable') return undefined;
  const { model, reportedModel, trace, evidenceIds, reads, writes, workspaceBasis } = input.value;
  const tools = Array.isArray(trace) ? trace.filter((i): i is string => typeof i === 'string').map(projectArtifactMountTrace) : [];
  const basisSet = new Set<string>(input.manifestFactIds);
  if (Array.isArray(evidenceIds)) for (const id of evidenceIds) if (typeof id === 'string') basisSet.add(id);
  for (const list of [reads, workspaceBasis]) {
    if (Array.isArray(list)) for (const item of list) if (isRecord(item) && typeof item.id === 'string') basisSet.add(item.id);
  }
  return {
    turnId: input.turnId, sessionId: input.sessionId, caseId: input.caseId,
    model: typeof reportedModel === 'string' && reportedModel ? reportedModel : typeof model === 'string' ? model : 'unknown',
    tools, toolCount: tools.length, basisCount: basisSet.size, writeCount: Array.isArray(writes) ? writes.length : 0,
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

async function collectVisible<Row, Item>(rows: readonly Row[], fn: (row: Row) => Promise<Item | undefined>, limit = Infinity) {
  const out: Item[] = [];
  for (const row of rows) {
    const item = await fn(row);
    if (item !== undefined) out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

async function authorizeResearchTodoSpec(
  tx: ReadTransaction, readResearch: SnapshotReader, check: ExternalSourceCheck, rawSpec: unknown,
  held: ReadonlySet<string>,
) {
  if (!isRecord(rawSpec)) return undefined;
  const spec = rawSpec as {
    goal?: unknown; workerProfile?: unknown; settingsRevision?: unknown;
    sourceFactRev?: { id: string; revision: number; accessEpoch: string };
    refs?: { id: string; revision: number; accessEpoch: string }[];
  };
  if (typeof spec.goal !== 'string' || typeof spec.workerProfile !== 'string' || !spec.sourceFactRev) return undefined;
  const settingsFact = await openFollowing(readResearch, factId(stableId('research-settings', tx.learner)));
  if (!settingsFact || settingsFact.ref.rev !== spec.settingsRevision) return undefined;
  if (!trySync(() => researchSettings(settingsFact.value).enabled)) return undefined;
  for (const ref of [spec.sourceFactRev, ...(Array.isArray(spec.refs) ? spec.refs : [])]) {
    if (!isUlidToken(ref.id) || held.has(ref.id)) return;
    const opened = await openFollowing(readResearch, factId(ref.id));
    if (
      !opened || opened.ref.rev !== ref.revision || opened.accessEpoch !== ref.accessEpoch ||
      !(await readable(() => verifyExternalSourceFact(tx, opened, researchPurpose, check, true)))
    )
      return undefined;
  }
  return { goal: spec.goal, workerProfile: spec.workerProfile };
}

async function readWorkActivity(
  tx: ReadTransaction, readStorage: ReadContext, readTeaching: ReadContext, readResearch: SnapshotReader, check: ExternalSourceCheck,
  nowMs: number,
) {
  const held = await listMemoryHolds(tx);
  const authorize = (spec: unknown) => authorizeResearchTodoSpec(tx, readResearch, check, spec, held);
  const visible = async (id: FactId, first: ReadContext, fallback: ReadContext) =>
    (await openFollowing(first, id)) ?? openFollowing(fallback, id);
  const workRows = await listAiActivityWork(tx, slotType, nowMs);
  const completedTodoRows = await listWorkByFamily(tx, {
    families: ['todo', 'routed_todo'],
    states: ['satisfied', 'unavailable'],
    limit: 24,
    order: 'coalesced',
  });
  type Work = typeof workRows.rows[number];
  const stateOf = (row: Work): 'queued' | 'running' | 'waiting' | 'blocked' => {
    if (row.state === 'blocked') return 'blocked';
    if (row.state === 'waiting' || row.pending === 'waiting') return 'waiting';
    return row.pending === 'running' ? 'running' : 'queued';
  };
  const running = await collectVisible(workRows.rows, async row => {
    const { kind, label } = classifySlot(row.slot_type);
    let title = label;
    let href: string | undefined;
    let workerProfile: string | null = null;
    if (row.slot_type === slotType) {
      if (!isUlidToken(row.slot_key)) return;
      const id = factId(row.slot_key);
      if (!(await visible(id, readTeaching, readStorage))) return;
    } else if (row.slot_type === 'working.todo') {
      const authorized = await authorize(row.spec);
      if (!authorized) return;
      title = authorized.goal;
      workerProfile = authorized.workerProfile;
      if (row.state === 'blocked') href = '/me?section=models';
    } else if (row.slot_type === workbookRubricAssessmentType) {
      const scope = isRecord(row.scope_keys) ? row.scope_keys : undefined;
      if (!scope || !isUlidToken(scope.attemptId) || !isUlidToken(scope.paperId)) return;
      const attemptId = factId(scope.attemptId), paperId = factId(scope.paperId);
      if (held.has(attemptId) || held.has(paperId)) return;
      const submission = await openFollowing(readStorage, attemptId);
      if (submission?.type !== workbookAttemptType) return;
      const attempt = trySync(() => workbookAttempt(submission.value));
      if (!attempt || attempt.paperId !== paperId) return;
      const question = attempt.paper.questions.find(q => q.kind === 'rubric' &&
        stableId(...rubricAssessmentIdentity(attemptId, q)) === row.slot_key);
      if (question?.kind !== 'rubric' || (scope.questionId && scope.questionId !== question.id) ||
          question.conceptIds?.some(id => held.has(id)) || !attempt.answers[question.id] ||
          (attempt.assessmentConsent !== undefined && !mayAssessItem(attempt.assessmentConsent, question.id))) return;
      const selected = await selectWorkbookRubricAssessment(tx, paperId, attemptId, attempt, question.id);
      if (selected.state !== 'ready' || selected.assessmentId !== row.slot_key ||
          selected.manifest.inputs.some(i => i.kind === 'fact' && held.has(i.id))) return;
      const current = row.state === 'blocked' ? workRows.effective.get(row.slot_key) : undefined;
      if (current?.effectiveTick && BigInt(current.effectiveTick) >= BigInt(row.requested_tick)) {
        const grade = trySync(() => workbookRubricAssessment(current.value));
        const manifest = trySync(() => parseManifest(current.manifest));
        if (grade && matchingRubricAssessment(attempt, question, grade, attemptId) &&
            manifest?.inputs.some(i => i.kind === 'fact' && i.id === attemptId && i.rev === submission.ref.rev &&
              i.accessEpoch === submission.accessEpoch) && (await revalidateManifest(tx, manifest)).kind === 'valid') return;
      }
      if (!await verifyPaperSources(tx, attempt.paper, {
        recipient: 'workspace', purpose: 'storage', ownerExternalRead: true, held, maySend: fact => !held.has(fact.ref.id),
        readExternalWitness: fact => verifyExternalSourceFact(tx, fact, 'storage', check),
      }, question.id)) return;
      href = `/papers/${paperId}?${new URLSearchParams({ attempt: attemptId, item: question.id })}`;
    } else if (row.slot_type === 'capture.cloudIntake') {
      if (!isUlidToken(row.slot_key) || !(await openFollowing(readStorage, factId(row.slot_key)))) return;
    } else {
      const scope = isRecord(row.scope_keys) ? row.scope_keys : null;
      const refs = scope
        ? (['paperId', 'attemptId', 'questionId', 'sourceId'] as const).flatMap(k => (isUlidToken(scope[k]) ? [factId(scope[k])] : []))
        : [];
      for (const ref of refs) if (!(await visible(ref, readStorage, readTeaching))) return;
    }
    return {
      id: row.id,
      kind,
      slotType: row.slot_type,
      slotKey: row.slot_key,
      ...(href && { href }),
      deriver: row.deriver,
      state: stateOf(row),
      title,
      requestedTick: row.requested_tick,
      generation: row.generation,
      workerProfile,
      chainId: row.chain_id,
      hopCount: row.hop_count,
    };
  }, 48);
  const todoHandoffs = await collectVisible(completedTodoRows.rows, async (row): Promise<AiHandoffItem | undefined> => {
    const auth = await authorize(row.spec);
    if (!auth) return;
    const channel = auth.workerProfile === 'deep_analyst' ? 'research' : 'night_chain';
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
  return { running, todoHandoffs };
}

async function readIntakeDecisions(tx: ReadTransaction, readStorage: ReadContext & SnapshotReader) {
  const intakeIds = await listFactIds(tx, { types: [intakeFactType], order: 'changed_desc' });
  await readStorage.preloadFollowing(intakeIds);
  type Decision = Readonly<{ id: string; revision: number; title: string; summary: string; href: string }>;
  return collectVisible(intakeIds, async (id): Promise<Decision | undefined> => {
    const fact = await openFollowing(readStorage, id);
    if (!fact) return;
    const doc = intakeDocument(fact.value);
    const { mediaType } = doc.original;
    if (doc.purposePreset !== 'learning' || !(mediaType.startsWith('image/') || mediaType === 'application/pdf')) return;
    const { status, drafts, pageExtractions } = doc.extraction;
    const unclear = drafts?.questions.reduce((c, q) => c + q.unclearSegments.length, 0) ?? 0;
    const failedPage = pageExtractions?.some(p => p.status === 'failed');
    if (status === 'corrected' || status === 'pending' || !(status === 'failed' || failedPage || unclear)) return;
    const material = await openFollowing(readStorage, doc.materialId);
    if (material?.type !== materialType) return;
    return {
      id: material.ref.id,
      revision: fact.ref.rev,
      title: `核对《${doc.title}》`,
      summary: unclear ? `有 ${unclear} 处识别结果需要核对。` : '有内容未能识别，请对照原件补全。',
      href: `/materials/saved/${material.ref.id}`,
    };
  });
}

function turnReader(tx: ReadTransaction, readTeaching: ReadContext) {
  const openTurn = async (id: FactId) => {
    const fact = await openFollowing(readTeaching, id);
    return fact?.type === 'activity.studyTurn' ? trySync(() => studyTurn(fact.value)) : undefined;
  };
  const validateTurnManifest = async (rawManifest: unknown) => {
    const manifest = trySync(() => parseManifest(rawManifest));
    if (!manifest || (await revalidateManifest(tx, manifest, teachingPurpose)).kind !== 'valid') return undefined;
    // 先展开一次。见证筛选只遍历事实，避免沿嵌套槽位再次查库。
    const facts = await manifestFactInputs(tx, manifest.inputs);
    for (const w of await savedExternalSourceWitnesses(tx, facts)) {
      const f = await readable(() => readTeaching.fact(factId(w.id), { mode: 'pinned', rev: w.rev as Revision }));
      if (!f || f.accessEpoch !== w.epoch) return undefined;
    }
    return facts.map(input => input.id);
  };

  const handoff = async (item: ForegroundDigest & { tick: Tick }): Promise<AiHandoffItem> => {
    const turn = isUlidToken(item.id) ? await openTurn(factId(item.id)) : undefined;
    const href = turn?.classroom ? `/classroom/${turn.sessionId}` : '/companion';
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
  };
  const tool = async (row: Awaited<ReturnType<typeof listAiActivityFeedback>>['rows'][number]) => {
    if (!isUlidToken(row.slot_key)) return;
    const turnId = factId(row.slot_key);
    const manifestFactIds = await validateTurnManifest(row.manifest);
    if (!manifestFactIds) return;
    const parsed = await openTurn(turnId);
    if (!parsed) return;
    const view = projectTurnToolSummary({
      turnId,
      sessionId: factId(parsed.sessionId),
      caseId: parsed.caseId,
      ...(parsed.classroom ? { classroom: true } : {}),
      value: row.value,
      manifestFactIds,
    });
    return view ? { ...view, tick: row.effective_tick } : undefined;
  };
  const isManifestValid = async (raw: unknown) => Boolean(await validateTurnManifest(raw));
  return { handoff, tool, isManifestValid };
}

const ISO_EFFECT_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;
const MIN_EFFECT_EPOCH_MS = 946_684_800_000;

function effectOccurredAt(result: Record<string, unknown> | undefined): string | undefined {
  if (!result) return undefined;
  for (const key of ['occurredAt', 'completedAt', 'recordedAt', 'at'] as const) {
    const value = result[key];
    if (typeof value === 'string' && ISO_EFFECT_TIME_RE.test(value.trim())) {
      const ms = Date.parse(value);
      if (Number.isFinite(ms) && ms >= MIN_EFFECT_EPOCH_MS && ms <= 8.64e15) return new Date(ms).toISOString();
    }
  }
  for (const key of ['ranAtMs', 'completedAtMs', 'recordedAtMs', 'at'] as const) {
    const value = result[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= MIN_EFFECT_EPOCH_MS && value <= 8.64e15) {
      return new Date(value).toISOString();
    }
  }
  return undefined;
}

async function readEffectActivity(tx: ReadTransaction, readStorage: ReadContext) {
  const maintenance = new Map<string, AiHandoffItem>();
  const recentCalls = [];
  const { rows } = await listAiActivityEffects(tx);
  for (const row of rows) {
    if (row.fact_erased || row.fact_retracted) continue;
    const result = parseEffectResult(row.result);
    const served = result ? (result.servedModel ?? result.reportedModel ?? result.model) : undefined;
    const occurredAt = effectOccurredAt(result);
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
      ...(occurredAt ? { occurredAt } : {}),
    });
    if (row.state !== 'done' || row.label !== 'knowledge-maintenance-v1') continue;
    const noteId = result?.prepNoteId;
    if (!isUlidToken(noteId)) continue;
    const note = await openFollowing(readStorage, factId(noteId));
    if (
      !note || note.type !== 'activity.workspaceEntry' ||
      !isRecord(note.value) || typeof note.value.title !== 'string' || !note.value.title.trim()
    )
      continue;
    const ranAt = result?.ranAtMs;
    maintenance.set(noteId, {
      id: noteId,
      channel: 'research',
      status: 'ready',
      tick: row.ended_tick ?? row.started_tick,
      title: `整理好了《${note.value.title}》`,
      summary: '可以打开这份学习笔记。',
      basisCount: 0,
      href: `/materials/records/${noteId}`,
      ...(typeof ranAt === 'number' && Math.abs(ranAt) <= 8.64e15 ? { occurredAt: new Date(ranAt).toISOString() } : {}),
    });
  }
  const settledMicros = Number((await effectBudgetUsage(tx)).settled);
  return {
    maintenance,
    usage: { currency: 'USD_MICROS', spentMicros: settledMicros, settledMicros, recentCalls: recentCalls.slice(0, 20) },
  };
}

function endpointLabel(source: ResolvedWorkspaceSource) {
  // 只有固定题面锚点的 content 是纯题干。旧工作区整条展示还含答案和判据。
  if (source.kind !== 'question') return safeSlice(source.title, 96);
  const prompt = source.sourceRef.anchor.kind === 'question' ? source.content
    : isRecord(source.question) ? source.question.prompt : undefined;
  return safeSlice(typeof prompt === 'string' && prompt.trim() || source.title, 96);
}

async function readProposals(
  tx: ReadTransaction, readStorage: ReadContext, readTeaching: ReadContext, check: ExternalSourceCheck,
) {
  const readBankQuestion: ReadContext = { ...readTeaching, slot: readCurrentQuestionVerification(tx) };
  const [held, refused] = await Promise.all([listMemoryHolds(tx), loadGraphRefusalState(tx)]);
  const graph = createKnowledgeGraphAccess(tx, readStorage, 'storage', check, undefined, held, refused);
  const teachingGraph = createKnowledgeGraphAccess(
    tx, readTeaching, teachingPurpose, check, undefined, held, refused,
  );
  const types = [
    ...graphProposalCommands, 'content.proposeQuestionMeta', 'content.reviseTextbookPage',
    'content.correctQuestion', 'content.saveQuestion',
  ];
  const pendingProposals = [];
  for await (const row of iteratePendingProposals(tx, types)) {
    const { id, type: commandType, input, created_tick: createdTick } = row;
    const base = { id, commandType, createdTick, status: 'pending' as const, undo: null };
    const actions = proposalReviewActions(id);
    if (commandType === createKnowledgeEdgeCommand || commandType === withdrawKnowledgeEdgeCommand) {
      const create = commandType === createKnowledgeEdgeCommand;
      const parsed = create && trySync(() => parseEdgeWrite(input));
      if (create && !parsed) continue;
      const use = parsed ? parsed.purpose : row.purpose;
      const entry = await openPendingGraphProposal(use === teachingPurpose ? teachingGraph : graph, row);
      if (!entry?.edgeKind) continue;
      const edge = { ...base, kind: 'knowledge_edge' as const, actions };
      if (parsed) {
        const opened = await pendingDescription(tx, input);
        if (!opened) continue;
        pendingProposals.push({
          ...edge, title: `${endpointLabel(opened.from)} → ${endpointLabel(opened.to)}`,
          summary: `${knowledgeEdgeLabels[entry.edgeKind]} · 来源：知识图谱，${opened.sources.length} 条依据`,
          targetId: entry.toId ?? null, targetRef: { type: knowledgeEdgeType, id: parsed.id, rev: 1 },
          diff: { op: 'create', edgeKind: entry.edgeKind, fromId: entry.fromId, toId: entry.toId, basisCount: opened.sources.length },
        });
      } else if (entry.targetId && isRecord(input) && typeof input.expectedRev === 'number') {
        pendingProposals.push({
          ...edge, title: '撤回图谱关系建议', summary: entry.summary, targetId: entry.targetId,
          targetRef: { type: knowledgeEdgeType, id: entry.targetId, rev: input.expectedRev },
          diff: { op: 'withdraw', edgeKind: entry.edgeKind },
        });
      }
      continue;
    }
    if (commandType === 'content.evolveGraph' || commandType === 'content.mergeKnowledgeEntity') {
      const entry = await openPendingGraphProposal(graph, row);
      if (!entry || !isRecord(input)) continue;
      const targetId = entry.targetId ?? entry.fromId;
      if (!targetId || typeof input.expectedRev !== 'number') continue;
      const merge = entry.fromId && entry.toId && typeof input.targetRev === 'number';
      const inspect = { method: 'GET', path: '/api/knowledge/graph' };
      pendingProposals.push({
        ...base, kind: commandType === 'content.evolveGraph' ? 'graph_evolution' : 'knowledge_entity',
        title: merge ? '合并概念' : '概念调整建议', targetId, actionPath: '/materials?tab=graph',
        summary: merge
          ? `将「${entry.fromTitle}」第 ${input.expectedRev} 版合入「${entry.toTitle}」第 ${input.targetRev} 版，保留原记录。`
          : entry.summary,
        targetRef: { type: entry.edgeKind ? knowledgeEdgeType : assetType, id: targetId, rev: input.expectedRev },
        diff: merge
          ? { op: 'merge', targetIds: [entry.fromId, entry.toId], targetRevisions: [input.expectedRev, input.targetRev] }
          : { op: input.action },
        actions: merge ? { inspect, ...actions } : { inspect },
      });
      continue;
    }
    if (row.type === 'content.proposeQuestionMeta') {
      const meta = await reviewQuestionMeta(tx, row.input, held, row.purpose, check).catch(error => {
        if (!isExternalSourceTransientError(error)) throw error;
        return undefined;
      });
      if (meta) pendingProposals.push({
        ...base, kind: 'question_meta', title: meta.title, summary: meta.summary, targetId: meta.id, actions,
        targetRef: meta.targetRef, diff: meta.diff,
      });
      continue;
    }
    if (commandType === 'content.reviseTextbookPage') {
      const opened = await openPendingTextbookProposal(readStorage, input, isFactUnavailable);
      if (!opened) continue;
      const edit = parseTextbookRevision(input);
      const review = await reviewTextbookEdits(tx, readTeaching, held, edit).catch(error => {
        if (!isFactUnavailable(error) && !(error instanceof AssetBasisError) && !isExternalSourceTransientError(error)) throw error;
      });
      if (!review || review.preview.items.some(item => item.state !== 'ready')) continue;
      const path = `/api/textbooks/${opened.pageId}/proposals/${id}`;
      pendingProposals.push({
        ...base, kind: 'textbook_patch', title: `教材修订提议 · ${opened.title}`,
        summary: `涉及 ${opened.blockCount} 处教材块修订`, targetId: opened.pageId,
        targetRef: { type: textbookPageType, id: edit.id, rev: edit.expectedRev },
        diff: { op: 'revise', edits: edit.edits.map(({ kind, blockId }) => ({ kind, blockId })), basisCount: edit.basis?.length ?? 0 },
        actions: { inspect: { method: 'GET', path }, ...actions },
      });
      continue;
    }
    if (
      (row.type !== 'content.correctQuestion' && row.type !== 'content.saveQuestion') ||
      !isRecord(row.input) || !isUlidToken(row.input.id)
    )
      continue;
    const { patch, expectedRev } = row.input;
    if (!isRecord(patch) || !('response_schema' in patch || 'assessment_contract' in patch)) continue;
    const targetId = factId(row.input.id);
    try {
      const q = await inspectBankQuestion(readBankQuestion, targetId);
      if (q?.public.status === 'release_ready' && q.public.rev === expectedRev) {
        pendingProposals.push({
          ...base, kind: 'other', title: `已发题目《${q.public.title}》的变更`, targetId, actions: {},
          targetRef: { type: assetType, id: targetId, rev: expectedRev },
          diff: { op: 'revise', fields: ['response_schema', 'assessment_contract'].filter(key => key in patch) },
          summary: '作答或评阅规则将发生变化，须本人确认。',
        });
      }
    } catch (error) {
      if (!unavailable(error) && !(error instanceof Error && error.message === '题目来源未授权教学用途或依据已变化。')) throw error;
    }
  }
  pendingProposals.sort((l, r) => compareTickDesc(l.createdTick, r.createdTick) || r.id.localeCompare(l.id));
  return pendingProposals;
}

async function readSourceHandoffs(tx: ReadTransaction, readStorage: ReadContext) {
  const worksheetRows = await listLiveFactRows(tx, { types: ['companion.researchWorksheet'], order: 'changed_desc', limit: 12 });
  const externalRows = await listLiveFactRows(tx, { types: ['capture.externalSelection'], order: 'changed_desc', limit: 16 });
  const researchHandoffs = await collectVisible(worksheetRows, async (row): Promise<AiHandoffItem | undefined> => {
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
  const selectionRead = createCommandReadContext(tx, 'storage');
  const externalHandoffs = await collectVisible(externalRows, async (row): Promise<AiHandoffItem | undefined> => {
    if (!isRecord(row.data) || typeof row.data.id !== 'string' || !row.data.id) return;
    const opened = await readActiveExternalSelectionSummary(tx, selectionRead, id => openFollowing(readStorage, id), row.data.id);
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
  return { researchHandoffs, externalHandoffs };
}

export async function readAiActivity(tx: ReadTransaction, asOf: string, check: ExternalSourceCheck) {
  const readers = snapshotFactReaders(tx);
  const reader = (purpose: string) => createExternalSourceReader(tx, {
    purpose, check, remoteOnly: true, base: readers(purpose, () => true),
  });
  const readStorage = reader('storage');
  const readTeaching = reader(teachingPurpose);
  const turns = turnReader(tx, readTeaching);
  const feedback = await listAiActivityFeedback(tx, slotType);
  const { digests } = await readAuthorizedForegroundDigests(tx, slotType, '0', readTeaching, turns.isManifestValid);
  const retentionData = await readAuthorizedRetention(tx, { callerPurpose: teachingPurpose, maySend: () => true }, async fact =>
    Boolean(await readable(() => verifyExternalSourceFact(tx, fact, teachingPurpose, check, true))),
  );
  const retentionHandoffs = [...retentionData.forecasts, ...retentionData.reconciliations].map(({ view }) => projectRetentionHandoff(view));
  const intakeDecisions = await readIntakeDecisions(tx, readStorage);
  const nowMs = Number.isFinite(Date.parse(asOf)) ? Date.parse(asOf) : Date.now();
  const { running, todoHandoffs } = await readWorkActivity(
    tx, readStorage, readTeaching, readers(researchPurpose, () => true), check, nowMs,
  );
  const { researchHandoffs, externalHandoffs } = await readSourceHandoffs(tx, readStorage);
  const foregroundHandoffs = await collectVisible(digests, turns.handoff);
  const { maintenance, usage } = await readEffectActivity(tx, readStorage);
  const recentTools = await collectVisible(feedback.rows, turns.tool);
  const pendingProposals = await readProposals(tx, readStorage, readTeaching, check);
  const handoffs = [
    ...foregroundHandoffs,
    ...researchHandoffs,
    ...retentionHandoffs,
    ...externalHandoffs,
    ...todoHandoffs,
    ...maintenance.values(),
  ]
    .sort((l, r) => compareTickDesc(l.tick, r.tick) || r.id.localeCompare(l.id))
    .slice(0, 24);

  const orchestratorSession = await readOrchestratorSessionView(tx, nowMs);

  return {
    asOf,
    running,
    handoffs,
    recentTools,
    usage,
    pendingProposals,
    intakeDecisions,
    ...(orchestratorSession ? { orchestratorSession } : {}),
  };
}
