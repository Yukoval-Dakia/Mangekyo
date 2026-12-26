import { randomUUID } from 'node:crypto';
import { matchesQuestionReceipt, type QuestionWriteStatus } from '@mangekyo/teaching/workspace-tools';
import { providerIdentifier, providerViews, type StoredRoute } from '@mangekyo/teaching/workspace-provider-grants';
import {
  commandId, snapshotFactReaders, factId, isFactNotFound, isFactReadDenied, mapKernelError, readable, readLearnerClock,
  assertDeletionWatermark, isExternalSourceUnconfirmed, isFactUnavailable, readCommandsLog, readFactOrigin,
  readFactCommandBirth, stableId, type CommandHooks, type Db, type ExternalSourceCheck, type FactId, type FactSnapshot,
  type DbTransaction, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { materialType } from '@mangekyo/module-activity/views/library-values';
import { sourceRefV1 } from '@mangekyo/module-activity/views/source-values';
import { studyRecordType } from '@mangekyo/module-activity/views/turn-values';
import { readFrozenWorkbookRecord } from '@mangekyo/module-activity/views/workbook-bank';
import { workbookAttempt, workbookAttemptType, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { workbookCorrectionType } from '@mangekyo/module-activity/views/workbook-correction-values';
import { workbookPresentationType } from '@mangekyo/module-activity/views/workbook-presentation-values';
import passageAnnotation from '@mangekyo/module-activity/facts/passage-annotation';
import type { LoadedModule } from '@mangekyo/kernel/host-api';
import { isWorkbookUnavailable } from '@mangekyo/module-activity/views/workbook-read-helpers';
import {
  activityQuestions, allowedTypes, categories, displayOf, itemOf, purposesOf, workspaceRecordPage,
} from '@mangekyo/module-activity/views/workspace';
import { setWorkspaceTeachingCommand, validateWorkspaceTeachingRequest, workspaceEntryType, WorkspaceInputError, workspaceTeachingUse } from '@mangekyo/module-activity/views/workspace-entry-values';
import { claimType } from '@mangekyo/module-companion/views/claim';
import { currentTakeaways } from '@mangekyo/module-companion/views/memory-claims';
import { intakeFactType, IntakeLearningConflict } from '@mangekyo/module-capture/views/intake-document';
import { isInt32Revision, isUlid } from '@mangekyo/module-activity/views/validation';
import { AssetBasisError, assetType, checkQuestionTeachingSources, parseAsset, questionAsset } from '@mangekyo/module-content/views/asset-contract';
import { questionStateId, readQuestionState } from '@mangekyo/module-content/views/question-state';
import { conceptLinksFromSnap, knowledgeEdgeEvidenceType, knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { projectGraphMastery } from '@mangekyo/module-activity/views/graph-mastery-evidence';
import type { PythonDeriverHost } from '@mangekyo/python-deriver';
import { masteryEvaluator } from '../knowledge/mastery-evaluator.ts';
import { textbookPageType } from '@mangekyo/module-content/views/textbook-page';
import { isPlainObject, projectWorkspacePreview, ulidFactPattern } from '@mangekyo/module-content/views/workspace-slice';
import { encodeCursor, WorkspaceCatalogInputError, workspaceCatalogPage, workspaceCatalogQuery } from '../core/activity-requests.ts';
import {
  FLOW_DERIVATION_SLOT_TYPES, projectRecordFlow, recordFlowAttempts, summarizeRecordFlowForList,
} from '@mangekyo/module-learner/views/record-flow';
import goal from '@mangekyo/module-plan/facts/goal';
import planRule from '@mangekyo/module-plan/facts/rule';
import organizerTask from '@mangekyo/module-plan/facts/organizer-task';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { isRequestError, requestError } from '../core/endpoint-kit.ts';
import {
  confirmExternalSourceRead, createExternalSourceReader, externalSourceReadScope, verifyExternalSourceFact,
} from '../core/external-source-host.ts';
import {
  storageRead, studioHost, studioLearner, syntheticStudyRecords, teachingRead, ulidExact,
} from '../core/identity.ts';
import { materialIntakeLink } from '../core/reading.ts';
import { loadFlowDirectorySnapshot } from '../core/record-flow.ts';
import { loadSettings, readWorkspaceAccess, saveSettings, writeWorkspaceAccess } from '../core/settings.ts';
import {
  readWorkspaceAccessRow, readWorkspaceAccessRows, workspaceAccessCatalog, type WorkspaceAccessRow,
} from '@mangekyo/module-activity/views/workspace-catalog';
import { classroomType } from '@mangekyo/module-activity/views/classroom-values';
import { setTakeawayTeaching, syncTeachingGraph } from '../knowledge/teaching-cascade.ts';
import { saveQuestionCommand } from '../knowledge/authoring.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { openKnowledgeEdge, openKnowledgeEdgeEvidence, resolveSource } from '../knowledge/source-read.ts';
import { artifactRequiresSubmission, compileArtifact } from '../../../surfaces/shared/presentation/index.ts';
import { trySync } from '../core/read-support.ts';
import { workspaceQuery } from '../knowledge/workspace-read.ts';

export { workspaceGrantRevision, type WorkspaceProviderView } from '@mangekyo/teaching/workspace-provider-grants';
export { displayOf, syntheticStudyRecords };
export { externalTeachingRecipients, loadWorkspaceAccessRoutes } from '../core/settings.ts';

const teachingFailureTable = {
  settings: [400, '开放设置无效。'],
  purpose: [400, '记录用途无效。'],
  revision: [400, '记录版本无效。'],
  missing: [404, '找不到这条学习记录。'],
  'source-type': [400, '请选择教材、试卷或来源题。'],
  conflict: [409, '这条记录已在别处更新。请刷新后再试。'],
  'intake-mismatch': [409, '材料与交入记录不匹配。'],
  'all-purposes': [409, '这条记录已设置为全部用途。'],
  'no-purpose': [409, '这条记录当前没有可用的读取用途。'],
} as const;

function teachingFailure(reason: keyof typeof teachingFailureTable) {
  const [status, message] = teachingFailureTable[reason];
  return requestError(status, message);
}

function providerGrant(input: unknown) {
  if (!isPlainObject(input) || typeof input.enabled !== 'boolean') throw requestError(400, '授权设置无效。');
  if (typeof input.baseUrl !== 'string' || typeof input.protocol !== 'string') throw requestError(400, '模型端点或协议无效。');
  return { enabled: input.enabled, baseUrl: input.baseUrl, protocol: input.protocol };
}

function routeGrant(previous: StoredRoute | undefined, provider: Omit<StoredRoute, 'enabled' | 'revision'>, enabled: boolean): StoredRoute {
  const { baseUrl, protocol, credentialRevision } = provider;
  const unchanged = previous?.enabled === enabled && previous.baseUrl === baseUrl
    && previous.protocol === protocol && previous.credentialRevision === credentialRevision;
  return { enabled, baseUrl, protocol, revision: unchanged ? previous.revision : randomUUID(),
    ...(credentialRevision ? { credentialRevision } : {}) };
}

const advancedQueryKeys = ['conceptId', 'since', 'exposureFilter', 'tags', 'kinds'] as const;
function parseAdvancedWorkspaceListParams(params: URLSearchParams): Record<string, unknown> | null {
  if (!advancedQueryKeys.some(k => params.has(k))) return null;
  const args: Record<string, unknown> = Object.fromEntries(params);
  for (const name of ['tags', 'kinds', 'edgeKinds']) if (params.has(name)) args[name] = params.getAll(name);
  if (params.has('hops')) args.hops = Number(params.get('hops'));
  return args;
}

async function resolveLearnerSources(
  tx: ReadTransaction, target: unknown, check: ExternalSourceCheck, track?: (fact: FactSnapshot) => void,
  readers?: ReturnType<typeof snapshotFactReaders>,
) {
  const sources: FactSnapshot[] = [];
  const res = await resolveSource(tx, target, { recipient: 'learner', track: fact => sources.push(fact) },
    'pinned', readers?.('storage', () => true));
  if (!res) return;
  for (const fact of sources) {
    track?.(fact);
    await check(fact);
  }
  return res;
}

async function visibleWorkspaceSource(
  tx: ReadTransaction, fact: FactSnapshot, check: ExternalSourceCheck, readers: ReturnType<typeof snapshotFactReaders>,
) {
  if (fact.type !== workspaceEntryType && fact.type !== textbookPageType) return true;
  return Boolean(await resolveLearnerSources(tx, fact.ref.id, check, undefined, readers));
}

const questionUndoId = (token: string) => commandId(stableId('undo-question-write', token));
export async function questionWriteStatus(
  tx: ReadTransaction, id: FactId, rev: number, token: string, check: ExternalSourceCheck,
): Promise<QuestionWriteStatus> {
  if (!isUlid(token) || !isInt32Revision(rev)) return 'missing';
  const born = await readFactCommandBirth(tx, id, {
    rev, factType: assetType, commandId: commandId(token), commandTypes: [saveQuestionCommand], author: 'companion',
  });
  if (born?.priorRev !== (rev === 1 ? null : rev - 1)) return 'missing';
  const [saved] = await readCommandsLog(tx, { ids: [born.commandId] });
  if (!saved?.tick || !matchesQuestionReceipt(tx.learner, id, rev, token, saved)) return 'missing';
  // 新建撤回写入处置记录，题面仍停在第一版。
  const undone = await readFactCommandBirth(tx, rev === 1 ? await questionStateId(id) : id, {
    commandId: questionUndoId(token), commandTypes: ['content.undoQuestionWrite'], author: 'learner', rev: rev + 1,
  });
  if (undone) return rev === 1 ? 'withdrawn' : 'reverted';
  try {
    const read = storageRead(tx);
    const head = await read.fact(id, { mode: 'following' });
    if (head.ref.rev !== rev) return 'changed';
    const { ref } = (await readQuestionState(read, id)).snapshot;
    const state = await readFactOrigin(tx, ref.id, ref.rev);
    if (!state || BigInt(state.tick) > BigInt(saved.tick)) return 'changed';
    await checkQuestionTeachingSources(createExternalSourceReader(tx, { purpose: 'teaching', check }), questionAsset(head.value));
    return 'saved';
  } catch (error) {
    if (isFactUnavailable(error) || error instanceof AssetBasisError) return 'changed';
    throw error;
  }
}

export function openWorkspaceAccess(
  db: Db, activity: LoadedModule, content: LoadedModule, capture: LoadedModule, plan: LoadedModule,
  onResearchChanged?: CommandHooks['onFactsChanged'],
  python?: Pick<PythonDeriverHost, 'derive'>,
) {
  const host = studioHost(db);
  const hooks = createStudioCommandHooks(onResearchChanged ? { afterFactsChanged: onResearchChanged } : {});
  const bind = (tx?: DbTransaction) => host.boundHandler(
    [activity, content, capture, plan], hooks, tx,
    { crossModuleWrites: {
      [setWorkspaceTeachingCommand]: { set_purpose: [materialType, intakeFactType, goal.type, organizerTask.type, planRule.type] },
    } },
  );

  const handle = bind();
  const categoryViews = categories.map(({ id, label }) => ({ id, label }));
  const flowSnapshot = async (
    tx: ReadTransaction, ids: readonly string[], check: ExternalSourceCheck, readers = snapshotFactReaders(tx), summaryOnly = false,
  ) => {
    const now = Date.now();
    const held = await listMemoryHolds(tx);
    const load = (workbookEvidence: 'mastery' | false) => loadFlowDirectorySnapshot(tx, {
      directory: { records: ids },
      includeDerivations: FLOW_DERIVATION_SLOT_TYPES,
      include: (_, fact) => visibleWorkspaceSource(tx, fact, check, readers),
      sourceGuard: {
        checkFact: (tx, fact, use, recipient) => verifyExternalSourceFact(tx, fact, use, check, false, recipient),
      },
      excludedIds: syntheticStudyRecords,
      questionLinkHolds: held,
      workbookEvidence,
      learningAsOfMs: now,
      snapshotRevalidate: true,
      propagateHolds: true,
    });
    if (summaryOnly) {
      // 非概念列表只在后续独立答对可能消除旧错因时需要求助史。先用同一投影核对申诉、评分与暂缓。
      const { snap } = await load(false);
      const mayClearError = ids.some(id => {
        const attempts = recordFlowAttempts(id, snap);
        return attempts.some(a => a.errorStage && a.verdict !== 'correct') && attempts.some(a => a.verdict === 'correct');
      });
      if (!mayClearError) return snap;
    }
    const { snap, evidence, existingMastery } = await load('mastery');
    // One scoped projection for the page. A current observed slot always takes precedence.
    const concepts = ids.filter(id => !held.has(id) && existingMastery?.get(id)?.beliefState !== 'observed' &&
      snap.masteryByConcept?.get(id)?.beliefState === 'observed').map(factId);
    if (!python || !concepts.length || !evidence || evidence.windowTruncated) return snap;
    const selected = new Set(concepts);
    const attempts = evidence.attempts.filter(row => selected.has(row.conceptId) &&
      Date.parse(row.occurredAt) <= now && !held.has(row.submission.id));
    const read = createExternalSourceReader(tx, {
      purpose: 'storage', check, base: snapshotFactReaders(tx)('storage', fact => !held.has(fact.ref.id)),
    });
    const { mastery } = await projectGraphMastery({
      tx, read, links: conceptLinksFromSnap(snap), isUnavailable: isFactUnavailable, concepts,
      evidence: { ...evidence, attempts },
      scope: { learner: tx.learner, purpose: 'storage', recipientId: tx.learner,
        asOf: new Date(now).toISOString(), clockWatermark: await readLearnerClock(tx) },
    }, masteryEvaluator('graph', python, async refs => {
      await read.preloadFollowing(refs.map(ref => ref.id));
      await read.preloadPinned(refs.filter(ref => ref.mode === 'pinned'));
      const current = [];
      for (const ref of refs) if (await readable(() => read.reopen(ref))) current.push(ref);
      return current;
    }));
    const masteryByConcept = new Map(snap.masteryByConcept);
    for (const id of concepts) {
      const value = mastery.get(id);
      if (!value || value.status === 'unknown' || !value.independentCount || value.beliefState === 'prior_belief') {
        const prior = existingMastery?.get(id);
        if (prior) masteryByConcept.set(id, prior);
        else masteryByConcept.delete(id);
        continue;
      }
      masteryByConcept.set(id, {
        level: value.status === 'steady' ? 'solid' : value.status === 'fragile' ? 'fragile' : 'developing',
        beliefState: 'observed', independentCount: value.independentCount, evidenceCount: value.independentCount,
        score: value.masteryProbability ?? null, retrievability: value.retrievability,
      });
    }
    return { ...snap, masteryByConcept };
  };
  const pageSummaries = async (
    tx: ReadTransaction, facts: readonly FactSnapshot[], check: ExternalSourceCheck, readers: ReturnType<typeof snapshotFactReaders>,
  ) => {
    if (!facts.length) return {};
    const ids = facts.map(fact => fact.ref.id);
    const hasConcept = facts.some(fact => (fact.type === assetType || fact.type === workspaceEntryType)
      && isPlainObject(fact.value) && fact.value.kind === 'concept');
    return summarizeRecordFlowForList(ids, await flowSnapshot(tx, ids, check, readers, !hasConcept));
  };
  const requireFactId = (raw: string): FactId => {
    if (!ulidExact.test(raw)) throw requestError(400, '学习记录标识无效。');
    return factId(raw);
  };
  const catalogInput = <T>(parse: (params: URLSearchParams) => T, params: URLSearchParams): T => {
    try {
      return parse(params);
    } catch (error) {
      if (error instanceof WorkspaceCatalogInputError) throw requestError(400, error.message);
      throw error;
    }
  };
  const displayPurpose = (row: WorkspaceAccessRow) =>
    row.type === workbookAttemptType || row.type === workbookPaperType ? 'storage' : purposesOf(row.purpose)[0];

  async function readDisplay(
    tx: ReadTransaction, row: WorkspaceAccessRow, check: ExternalSourceCheck, readers = snapshotFactReaders(tx),
  ) {
    const purpose = displayPurpose(row);
    if (!purpose) return null;
    try {
      const read = readers(purpose, () => true);
      const snapshot = await read.fact(factId(row.id), { mode: 'following' });
      const inputs: FactSnapshot[] = [];
      await readFrozenWorkbookRecord(read, snapshot, fact => inputs.push(fact));
      for (const input of inputs) await resolveLearnerSources(tx, input.ref.id, check, undefined, readers);
      if (!await visibleWorkspaceSource(tx, snapshot, check, readers)) return null;
      return { display: displayOf(row.type, snapshot.value), purposes: purposesOf(row.purpose), fact: snapshot };
    } catch (error) {
      if (isWorkbookUnavailable(error) || isExternalSourceUnconfirmed(error)) return null;
      throw error;
    }
  }

  const isVisibleRow = (row: WorkspaceAccessRow | null | undefined): row is WorkspaceAccessRow =>
    Boolean(row && allowedTypes.has(row.type) && !(row.type === studyRecordType && syntheticStudyRecords.has(row.id)));
  const translate = (error: unknown): Error =>
    isRequestError(error)
      ? error
      : isFactNotFound(error)
        ? requestError(404, '找不到这条学习记录。')
        : isFactReadDenied(error)
          ? requestError(403, '这条学习记录当前不可读取。')
          : mapKernelError<Error>(error, {
              unknown_command: () => requestError(503, '当前服务还不支持开放学习记录。'),
              duplicate_command: () => requestError(409, '同一个请求已经用于不同内容。'),
              revision_conflict: () => requestError(409, '这条记录已在别处更新。请刷新后再试。'),
              not_found: () => requestError(404, '找不到这条学习记录。'),
              retracted: () => requestError(409, '这条记录已经撤回。'),
              otherwise: () => requestError(400, '学习记录设置未能完成。'),
            });

  const providerList = async () => {
    const [settings, stored] = await Promise.all([loadSettings(), readWorkspaceAccess()]);
    return { activeProviderId: settings.activeProviderId, providers: providerViews(settings, stored) };
  };

  return {
    categories: categoryViews,
    providers: providerList,
    async undoQuestion(raw: string, input: Record<string, unknown>, watermark: string) {
      const id = requireFactId(raw), { undo_token: token, expectedRev: rev } = input;
      if (input.confirmed !== true || !isUlid(token) || !isInt32Revision(rev)) throw requestError(400, '请确认要撤回的题目和版本。');
      return externalSourceReadScope(db, studioLearner).publishAfterChecks(async (tx, check) => {
        await assertDeletionWatermark(tx, watermark);
        return questionWriteStatus(tx, id, rev, token, check);
      }, async (tx, status) => {
        if (status === 'missing') throw requestError(404, '这道题的改动已无法撤回。');
        if (status === 'changed') throw requestError(409, '题目或依据已变更。');
        const send = host.boundHandler([content], hooks, tx, {
          bindCommandRead: (_, _req, read) => ({
            ...read, fact: (fid, opts) => (rev === 1 || fid === id ? read : teachingRead(tx)).fact(fid, opts),
          }),
        });
        const result = await send({
          id: questionUndoId(token), type: 'content.undoQuestionWrite', purpose: 'storage', deletionWatermark: watermark,
          input: { id, expectedRev: rev, priorRev: rev === 1 ? null : rev - 1 },
        });
        const ref = result.wrote[0];
        if (result.state !== 'done' || ref?.id !== (rev === 1 ? await questionStateId(id) : id) || ref.rev !== rev + 1)
          throw requestError(500, '题目撤回回执不符。');
        return { status: rev === 1 ? 'withdrawn' : 'reverted', ref: { id, rev: rev === 1 ? rev : rev + 1 } };
      });
    },
    async undoObservation(id: string, input: Record<string, unknown>) {
      const token = input.undo_token;
      if (typeof token !== 'string' || !ulidFactPattern.test(token)) throw requestError(400, '没能确认要撤回的改动，请刷新后重试。');
      const born = ulidExact.test(id) && (await host.snapshot(tx =>
        readFactCommandBirth(tx, factId(id), {
          rev: 1, commandId: commandId(token), commandTypes: ['activity.saveWorkspaceEntry'], author: 'companion',
        }),
      ));
      if (!born || (born.data as { kind?: unknown })?.kind !== 'observation') throw requestError(404, '找不到可撤回的观察。');
      try {
        const ref = (await handle({
          purpose: 'storage', id: commandId(stableId('withdraw-workspace-observation', token)),
          type: 'activity.withdrawWorkspaceObservation', input: { id },
        })).wrote[0];
        if (!ref) throw requestError(500, '撤回命令没有返回修订。');
        return { status: 'withdrawn', ref: { id: ref.id, rev: ref.rev } };
      } catch (error) {
        if (error instanceof WorkspaceInputError || isFactReadDenied(error)) throw requestError(409, '观察版本已变化。');
        throw error;
      }
    },
    async list(params: URLSearchParams) {
      const advancedArgs = parseAdvancedWorkspaceListParams(params);
      if (advancedArgs) {
        const result = await host.snapshot(tx => workspaceQuery(tx, advancedArgs, { recipient: 'learner' }));
        if (!result) throw requestError(404, '找不到可读取的记录。');
        if ('error' in result && typeof result.error === 'string') throw requestError(400, result.error);
        return { ...result, items: (result as { results: readonly unknown[] }).results };
      }
      const { limit, cursor, kind, query, types } = catalogInput(workspaceCatalogQuery, params);
      const [result, providers] = await Promise.all([
        confirmExternalSourceRead(db, studioLearner, async (tx, check) => {
          const { rows, trigramUnavailable } = await workspaceAccessCatalog(tx, {
            types, kind, query, cursor, limit, assetType, studyRecordType, workspaceEntryType,
            syntheticRecords: [...syntheticStudyRecords],
          });
          const visible: { row: WorkspaceAccessRow; read: NonNullable<Awaited<ReturnType<typeof readDisplay>>> }[] = [];
          const page = rows.slice(0, limit);
          const readers = snapshotFactReaders(tx);
          for (const [purpose, group] of Map.groupBy(page, displayPurpose)) {
            if (purpose) await readers(purpose, () => true).preloadFollowing(group.map(row => factId(row.id)));
          }
          for (const row of page) {
            const read = await readDisplay(tx, row, check, readers);
            if (read) visible.push({ row, read });
          }
          const flowSummaries = await pageSummaries(tx, visible.map(v => v.read.fact), check, readers);
          return {
            rows: visible, flowSummaries, last: page.at(-1), hasMore: rows.length > limit,
            trigramUnavailable: Boolean(query && trigramUnavailable),
          };
        }),
        providerList(),
      ]);
      return {
        items: result.rows.map(({ row, read }) => ({ ...itemOf(row, read), ...result.flowSummaries[row.id] })),
        unappliedFilters: [],
        ...(result.trigramUnavailable ? { retrievalWarnings: ['pg_trgm_unavailable'] } : {}),
        nextCursor: result.hasMore && result.last ? encodeCursor(result.last) : null,
        categories: categoryViews, ...providers,
      };
    },
    async flow(id: string) {
      const targetId = requireFactId(id);
      const flow = await confirmExternalSourceRead(db, studioLearner, async (tx, check) =>
        projectRecordFlow(targetId, await flowSnapshot(tx, [targetId], check)));
      if (!flow) throw requestError(404, '找不到这条学习记录。');
      return flow;
    },
    async record(id: string, params: URLSearchParams) {
      const itemId = requireFactId(id);
      const rawRef = params.get('ref');
      if (rawRef !== null) {
        const ref = trySync(() => sourceRefV1(JSON.parse(rawRef)));
        if (ref?.fact.id !== itemId) throw requestError(400, '工作区版本引用无效。');
        const record = await confirmExternalSourceRead(db, studioLearner, async (tx, check) => {
          if (ref.fact.type === knowledgeEdgeType) return (await openKnowledgeEdge(tx, ref, { recipient: 'learner' }))?.value;
          if (ref.fact.type === knowledgeEdgeEvidenceType) return openKnowledgeEdgeEvidence(tx, ref, { recipient: 'learner' });
          let root: FactSnapshot | undefined;
          const source = await resolveLearnerSources(tx, ref, check, fact => {
            if (fact.ref.id === ref.fact.id && fact.ref.rev === ref.fact.rev) root = fact;
          });
          if (!source || params.get('view') !== 'preview') return source;
          const prompt = root && ref.anchor.kind === 'whole' ? activityQuestions(root)?.map(({ prompt: p }) => p).join('\n\n') : undefined;
          const preview = projectWorkspacePreview(source, ref.anchor.kind, prompt);
          if (root?.type !== workbookAttemptType) return preview;
          const attempt = workbookAttempt(root.value);
          const paper = await resolveLearnerSources(tx, attempt.paperId, check);
          return paper ? { ...preview, reviewPaperId: attempt.paperId, occurredAt: attempt.submittedAt } : preview;
        }).catch(error => (isFactReadDenied(error) ? undefined : Promise.reject(error)));
        if (!record) throw requestError(404, '找不到可读取的版本。');
        return record;
      }
      const { offset, limit } = catalogInput(workspaceCatalogPage, params);
      return confirmExternalSourceRead(db, studioLearner, async (tx, check) => {
        const row = await readWorkspaceAccessRow(tx, itemId);
        if (!isVisibleRow(row)) throw requestError(404, '找不到这条学习记录。');
        const read = await readDisplay(tx, row, check);
        if (!read) throw requestError(403, '这条学习记录当前不可读取。');
        const { reviewPaperId, ...page } = workspaceRecordPage(row, read, offset, limit);
        const review = reviewPaperId && await resolveLearnerSources(tx, reviewPaperId, check) ? { reviewPaperId } : {};
        const related: { id: string; title: string }[] = [];
        const links = (read.display.links ?? []).map(id => factId(id));
        const rows = await readWorkspaceAccessRows(tx, links);
        for (const linkedId of links) {
          const linked = rows.get(linkedId);
          const target = isVisibleRow(linked) ? await readDisplay(tx, linked, check) : null;
          if (target) related.push({ id: linkedId, title: target.display.title });
        }
        const record = { ...page, ...review, related };
        if (offset || page.kind !== 'concept' || !(await resolveLearnerSources(tx, read.fact.ref.id, check))) return record;
        if (read.fact.type !== assetType) return record;
        // Only replay the asset's own interaction when it can run without a host or submission handler.
        const block = parseAsset(read.fact.value).blocks.find(b => b.body.kind === 'interaction')?.body;
        if (block?.kind !== 'interaction') return record;
        const compiled = trySync(() => compileArtifact(block.view));
        if (!compiled?.ok) return record;
        const { view } = compiled;
        if (view.interaction || artifactRequiresSubmission(view)) return record;
        if (view.version === 1 && view.sections.some(s => s.nodes.some(n => n.kind === 'scene'
          ? n.objects.some(o => o.kind === 'stepTarget') : !['text', 'range', 'curve'].includes(n.kind)))) {
          return record;
        }
        return { ...record, interaction: view };
      });
    },
    setTeaching: (id: string, input: unknown) => host.lockedTx<{
      id: string; rev: number; teaching: boolean; research?: boolean; changed: boolean;
    }>(async tx => {
      const itemId = requireFactId(id);
      const requested = workspaceTeachingUse(input);
      if (!requested.ok) throw teachingFailure(requested.reason);
      const { use, expectedRev, enabled } = requested;
      const row = await readWorkspaceAccessRow(tx, itemId);
      if (!row) throw requestError(404, '找不到这条学习记录。');
      const question = use === 'teaching' && row.type === assetType && purposesOf(row.purpose).includes('storage') &&
        parseAsset((await storageRead(tx).fact(itemId, { mode: 'following' })).value).kind === 'question';
      const pin = use === 'teaching' && row.type === claimType &&
        (await currentTakeaways(tx, 'storage')).some(item => item.id === itemId);
      const link = use === 'teaching' && row.type === materialType ? await materialIntakeLink(tx, itemId) : undefined;
      const checked = validateWorkspaceTeachingRequest({
        row,
        allowedType: row.type === assetType ? question : pin || allowedTypes.has(row.type)
          || (use === 'teaching' && row.type === classroomType)
          || row.type === workbookPresentationType || row.type === workbookCorrectionType
          || (use === 'teaching' && (row.type === passageAnnotation.type || row.type === planRule.type)),
        synthetic: row.type === studyRecordType && syntheticStudyRecords.has(row.id),
        purposes: purposesOf(row.purpose), use, expectedRev, enabled, ...(link ? { link } : {}),
      });
      if (!checked.ok) throw teachingFailure(checked.reason);
      const linked = question || pin || row.type === classroomType || row.type === workspaceEntryType;
      const cascade = enabled && use === 'teaching' && linked;
      const key = commandId(stableId('workspace-' + use, itemId, String(expectedRev), String(enabled)));
      if (!checked.changed) {
        const refreshed = cascade ? await syncTeachingGraph(db, tx, hooks, itemId, key) : undefined;
        return { ...checked, rev: refreshed ?? checked.rev, changed: refreshed !== undefined };
      }
      const { purpose, flags, row: current } = checked;
      const textbook = current.type === textbookPageType;
      const type = question ? 'content.setQuestionTeaching' : textbook
        ? use === 'teaching' ? 'content.setTextbookTeaching' : 'content.setTextbookResearch'
        : setWorkspaceTeachingCommand;
      const data = question ? { id: itemId, expectedRev, allowed: enabled } : { id: itemId, expectedRev, enabled,
        ...(!textbook && use === 'background-research' ? { use } : {}), ...(link?.id ? { intakeId: link.id } : {}) };
      try {
        const receipt = pin
          ? await setTakeawayTeaching(db, tx, hooks, key, { id: itemId, expectedRev, enabled })
          : await bind(tx)({ purpose, type, id: key, input: data });
        const refreshed = cascade ? await syncTeachingGraph(db, tx, hooks, itemId, key) : undefined;
        const ref = receipt.wrote.find(w => w.id === current.id);
        if (!ref && !(link && receipt.wrote.some(w => w.id === link.id))) throw requestError(500, '这次设置没有返回记录。');
        return { id: current.id, rev: refreshed ?? ref?.rev ?? current.rev, ...flags, changed: true };
      } catch (error) {
        if (error instanceof IntakeLearningConflict) throw requestError(409, error.message);
        throw translate(error);
      }
    }),
    setProvider(id: string, input: unknown) {
      if (!providerIdentifier.test(id)) throw requestError(400, '模型配置无效。');
      return host.lockedTx(async () => {
        const parsed = providerGrant(input);
        let settings = await loadSettings();
        let provider = settings.providers.find(e => e.id === id);
        if (!provider) throw requestError(404, '找不到这个模型配置。');
        if (parsed.enabled && (parsed.baseUrl !== provider.baseUrl || parsed.protocol !== provider.protocol))
          throw requestError(409, '模型端点或协议已变化，请重新确认授权。');
        if (parsed.enabled && !provider.credentialRevision) {
          await saveSettings({});
          settings = await loadSettings();
          provider = settings.providers.find(e => e.id === id)!;
        }
        const stored = await readWorkspaceAccess();
        stored.routes[provider.id] = routeGrant(stored.routes[provider.id], provider, parsed.enabled);
        await writeWorkspaceAccess(stored);
        return { providers: providerViews(settings, stored) };
      });
    },
  };
}
