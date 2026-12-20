import { isDeepStrictEqual } from 'node:util';
import { gradeAttachmentIds } from '../core/workbook-assessment-read.ts';
import { recallStudy } from '@mangekyo/executor-memory-engine/facade';
import { learningToolError } from '@mangekyo/teaching/tool-error';
import { submissionFields } from '@mangekyo/teaching/workspace-tools';
import {
  guardAccess,
  listFactIds,
  readAvailable,
  parseManifest,
  readSlotDerivations,
  snapshotFactReaders,
  type FactSnapshot,
  type ManifestInput,
  type ReadTransaction,
  type Tick,
} from '@mangekyo/kernel';
import { revision } from '@mangekyo/module-content/views/parse';
import { textbookPageType } from '@mangekyo/module-content/views/asset-contract';
import { revisionsOnlyChangeGrants } from '@mangekyo/kernel/host-api';
import { optionalRecord, recordAt } from '@mangekyo/module-activity/views/validation';
import { workbookWitnessesBy } from '@mangekyo/module-activity/views/evidence-read';
import { readTeachingAttemptAssessments } from '@mangekyo/module-activity/views/learning-attempt-read';
import { readLearningOverview } from '@mangekyo/module-activity/views/learning-overview';
import { isSourceFactId, parseLearningReference, sourceRefV1, type SourceRefV1 } from '@mangekyo/module-activity/views/source-values';
import { workbookGrantHistory } from '@mangekyo/module-activity/views/workbook-bank';
import {
  workbookAssessmentPurpose,
  workbookAttempt,
  workbookAttemptType,
  workbookFormalAssessmentType,
  workbookPaper,
  workbookPaperType,
  workbookRubricAssessmentType,
} from '@mangekyo/module-activity/views/workbook-values';
import {
  parseWorkspaceSearch,
  parseWorkspaceSearchCursorState,
  projectWorkspaceRecall,
  projectWorkspaceSearchResult,
  queryStrings,
  runWorkspaceSearch,
  unappliedWorkspaceFilters,
  WorkspaceSearchError,
  type SearchQuery,
  type WorkspaceSearchCursorCodec,
} from '@mangekyo/module-activity/views/workspace-search';
import { workspaceReadRecord, type OpenedLearningRecord } from '@mangekyo/module-activity/views/workspace';
import { knowledgeEdgeEvidenceType, knowledgeEdgeKinds, knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import {
  buildLearnerModelPayload,
  extractAssessmentManifestFacts,
  findUnsupportedWorkspaceQueryFields,
  validateWorkspaceGraphParams,
} from '@mangekyo/module-content/views/workspace-slice';
import { readWorkbookAppealGrades } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { createExternalSourceReader } from '../core/external-source-host.ts';
import { purpose, storageRead, syntheticStudyRecords } from '../core/identity.ts';
import {
  openKnowledgeEdge,
  openKnowledgeEdgeEvidence,
  readKnowledgeGraph,
  resolveSource,
  sourcePurpose,
  sourceMaySend,
  type SourceAccess,
  type SourceTrack,
  type WorkspaceSourceRecipient,
} from '../knowledge/source-read.ts';
import { trySync } from '../core/read-support.ts';
import { openStudioRetrieval } from './studio-retrieval.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { decodeReadCursor, encodeReadCursor, readCursorAuthority } from './read-cursor.ts';

export { parseWorkspaceSearch, projectWorkspaceSearchResult as workspaceResult };

export async function searchWorkspaceRecords(
  tx: ReadTransaction,
  criteria: SearchQuery,
  access: SourceAccess,
) {
  // 同一查询共享事实行，每次打开仍会核对接收人和外部授权。
  const reader = snapshotFactReaders(tx)(sourcePurpose(access), fact => sourceMaySend(access, fact));
  const resolve = async (id: string) => {
    const opened: Parameters<SourceTrack>[] = [];
    const source = await resolveSource(tx, id, { ...access, track: (...w) => opened.push(w) }, 'pinned', reader);
    if (!source) return undefined;
    const fact = opened.find(([witness]) => witness.ref.id === id)?.[0];
    return { source, ...(fact ? { fact } : {}), opened };
  };
  // Resolve the anchor before any embedding request. An unavailable anchor ends the search.
  const related = criteria.related ? (await resolve(criteria.related))?.source : undefined;
  if (criteria.related && !related) return;
  let semantic;
  if (criteria.query) {
    const anchors = criteria.related ? [criteria.related] : [];
    const ports = await openStudioRetrieval(
      tx, anchors, access.recipient === 'learner' ? 'learner' : access.maySend, undefined, undefined, 'workspace_search',
    );
    const result = await recallStudy(tx, {
      scene: 'workspace_search', query: criteria.query, anchors, recipient: access.recipient,
    }, ports);
    semantic = projectWorkspaceRecall(tx.learner, result);
  }
  const recipientKey = access.recipient === 'learner' ? 'learner' : `workspace:${access.maySend.recipientId ?? ''}`;
  const cursorCodec: WorkspaceSearchCursorCodec = {
    async encode(state, extra) {
      const authority = await readCursorAuthority(tx, {
        entry: 'workspace_search', purpose: sourcePurpose(access), recipient: recipientKey, query: extra,
      });
      return encodeReadCursor(authority, { b: state.batch, i: state.index });
    },
    async decode(raw, extra) {
      const authority = await readCursorAuthority(tx, {
        entry: 'workspace_search', purpose: sourcePurpose(access), recipient: recipientKey, query: extra,
      });
      const decoded = decodeReadCursor(raw, authority, parseWorkspaceSearchCursorState);
      if (!decoded.ok) throw new WorkspaceSearchError(decoded.message, 'cursor', decoded.code);
      return decoded.payload;
    },
  };
  const searched = await runWorkspaceSearch(
    tx, criteria, {
      purpose: sourcePurpose(access), recipient: access.recipient,
      syntheticIds: [...syntheticStudyRecords], cursorCodec,
    },
    resolve, related, semantic,
  );
  if (!searched) return undefined;
  const { witnesses, ...page } = searched;
  witnesses.forEach(w => access.track?.(...w));
  if (access.recipient !== 'workspace') return page;
  const concepts = new Set(page.results.filter(hit => hit.kind === 'concept').map(hit => hit.id));
  const roots = new Map(witnesses.map(([fact]) => [`${fact.ref.id}@${fact.ref.rev}`, fact]));
  const attempts = new Map<string, ReturnType<typeof workbookAttempt>>();
  const catalogs = new Map<string, { refs: string; lens: 'raw'; part: 'catalog' }>();
  for (const hit of page.results) {
    const fact = roots.get(`${hit.id}@${hit.rev}`);
    if (hit.kind === 'attempt' && fact?.type === workbookAttemptType && fact.ref.rev === hit.rev) {
      attempts.set(hit.id, workbookAttempt(fact.value));
      if (hit.sourceRef) catalogs.set(hit.id, { refs: JSON.stringify(hit.sourceRef), lens: 'raw', part: 'catalog' });
    }
  }
  // Only compare two records already present on this result page. In
  // particular, never report a count of links to held or unshared topics.
  const results = page.results.map(hit => {
    if (hit.kind !== 'attempt' && hit.kind !== 'paper') return hit;
    // Search excerpts concatenate several prompts. Keep the locator and
    // ranking, then choose one item and one field before reading.
    const directory = { ...hit, excerpt: '', scope: 'directory' };
    const attempt = attempts.get(hit.id), root = roots.get(`${hit.id}@${hit.rev}`);
    const paper = attempt?.paper ?? (hit.kind === 'paper' && root?.type === workbookPaperType && root.ref.rev === hit.rev
      ? workbookPaper(root.value) : undefined);
    if (!paper) return directory;
    const entry = {
      ...directory, items: paper.questions.length,
      ...(attempt ? {
        edition: '交卷快照，含交卷时的卷面和本人原答。核对当时版本选这一项。',
        submittedAt: attempt.submittedAt, open: catalogs.get(hit.id), fields: submissionFields,
      } : {
        edition: '发卷原件，不能证明某次交卷时看到什么。交卷副本按 submittedAt 区分，打开目录不取正文。',
        savedAt: paper.savedAt,
        submissionsOnPage: [...attempts].filter(([, a]) => a.paperId === hit.id).map(([id, a]) => ({
          id, submittedAt: a.submittedAt, open: catalogs.get(id),
        })),
        findSubmissions: { kind: 'attempt', query: hit.title },
      }),
    };
    if (!concepts.size) return entry;
    const topics = paper.questions.flatMap(q => q.conceptIds?.filter(id => concepts.has(id)) ?? []);
    return {
      ...entry, directTopics: [...new Set(topics)],
      relation: topics.length ? '有题目直接关联本页概念，独立性另查' : '检索命中，未证实与本页概念关联',
    };
  });
  return { ...page, results };
}

type Arguments = Record<string, unknown>;
export type AssessmentSlot = Extract<ManifestInput, { kind: 'slot' }>;
export type WorkspaceAssessmentBasis = { slot: AssessmentSlot; facts: Extract<ManifestInput, { kind: 'fact' }>[] };

export const isWorkspaceAssessmentSlot = (type: string) => type === workbookRubricAssessmentType || type === workbookFormalAssessmentType;

export const workspaceToolError = (...args: Parameters<typeof learningToolError>) => JSON.stringify(learningToolError(...args));
const workspaceSourceUnavailable = workspaceToolError('not_found', 'id', '未找到当前可读的学习记录。', {
  tool: 'search_learning',
  args: {},
  why: '查询当前已授权的学习记录。',
});

type AssessmentDerivation = Awaited<ReturnType<typeof readSlotDerivations>>[number];

async function authorizedAssessmentFacts(
  tx: ReadTransaction,
  slot: AssessmentSlot,
  current: AssessmentDerivation,
  stale: boolean,
  attemptId: string,
  paperId: string,
  manifest: ReturnType<typeof parseManifest>,
  maySend: WorkspaceSourceRecipient,
  use: string,
  held?: ReadonlySet<string>,
): Promise<WorkspaceAssessmentBasis['facts'] | undefined> {
  if (stale && manifest.purpose !== workbookAssessmentPurpose) return;
  const facts = extractAssessmentManifestFacts(manifest.inputs, attemptId, syntheticStudyRecords);
  if (!facts || !facts.some(f => f.id === attemptId) || !facts.some(f => f.id === paperId)) return;
  return readAvailable(async () => {
    const question = optionalRecord(current.value)?.questionId;
    if (slot.slotType === workbookRubricAssessmentType && typeof question !== 'string') return;
    const local = await gradeAttachmentIds(
      tx, attemptId, paperId, typeof question === 'string' ? question : undefined, held,
    );
    if (!local) return;
    const storage = storageRead(tx);
    const authorized: WorkspaceAssessmentBasis['facts'] = [];
    for (const ref of facts) {
      if (local.delete(ref.id)) {
        if (ref.mode !== 'following') return;
        if (stale) {
          const photo = await guardAccess(tx, { id: ref.id, mode: 'following' }, {
            purpose: workbookAssessmentPurpose, maySend: () => true,
          });
          if (!await workbookGrantHistory(tx, storage, photo, 1, '0')) return;
        } else {
          await guardAccess(tx, ref, { purpose: workbookAssessmentPurpose, maySend: () => true });
        }
        continue;
      }
      if (stale) {
        if (ref.id !== attemptId && ref.id !== paperId) return;
        const fact = await guardAccess(tx, { id: ref.id, mode: 'following' }, { purpose: use, maySend });
        if (!fact.purpose.includes(workbookAssessmentPurpose)) return;
        if (!await workbookGrantHistory(tx, storage, fact, 1, '0')) return;
        if (!await revisionsOnlyChangeGrants(tx, ref.id, revision(ref.rev), fact.ref.rev)) return;
        if (BigInt(ref.accessEpoch) > BigInt(fact.accessEpoch)) return;
        if (ref.id === attemptId && fact.type !== workbookAttemptType) return;
        if (ref.id === paperId && fact.type !== workbookPaperType) return;
        authorized.push({ ...ref, mode: 'following', rev: fact.ref.rev, accessEpoch: fact.accessEpoch });
        continue;
      }
      // A frozen release can predate its teaching grant. Keep the manifest epoch and verify the entire revision interval.
      const release = slot.slotType === workbookFormalAssessmentType && ref.id === paperId && ref.mode === 'pinned';
      const fact = await guardAccess(tx, release
        ? { id: ref.id, mode: 'following', accessEpoch: ref.accessEpoch } : ref, { purpose: use, maySend });
      if (release && !await revisionsOnlyChangeGrants(tx, ref.id, revision(ref.rev), fact.ref.rev)) return;
      authorized.push(release ? { ...ref, mode: 'following', rev: fact.ref.rev } : ref);
      if (ref.id === attemptId && fact.type !== workbookAttemptType) return;
      if (ref.id === paperId && fact.type !== workbookPaperType) return;
    }
    if (local.size) return;
    return authorized;
  });
}

export async function workspaceAssessmentBasis(
  tx: ReadTransaction,
  slot: AssessmentSlot,
  maySend: WorkspaceSourceRecipient,
  use: string = purpose,
  held?: ReadonlySet<string>,
): Promise<WorkspaceAssessmentBasis | undefined> {
  if (!isWorkspaceAssessmentSlot(slot.slotType) || slot.mode !== 'following') return;
  const [current] = await readSlotDerivations(tx, {
    slotTypes: [slot.slotType], slotKey: slot.slotKey, id: slot.derivationId,
    lifecycles: ['effective'], currentOnly: true, onlyLive: true, limit: 1,
  });
  if (!current || current.selectionEndedTick !== null || current.effectiveTick === null) return undefined;
  if (BigInt(current.effectiveTick) < BigInt(current.gatherTick)) return undefined;
  const scope = optionalRecord(current.scopeKeys);
  const attempt = scope?.attemptId ?? recordAt(current.slotScopeKeys, 'submissionRef')?.id;
  const paper = scope?.paperId ?? recordAt(current.slotScopeKeys, 'releaseRef')?.id;
  if (attempt == null || paper == null) return;
  const attemptId = String(attempt);
  const paperId = String(paper);
  const manifest = trySync(() => parseManifest(current.manifest));
  if (!manifest || manifest.learner !== tx.learner) return;
  const facts = await authorizedAssessmentFacts(
    tx, slot, current, false, attemptId, paperId, manifest, maySend, use, held,
  );
  return facts ? { slot, facts } : undefined;
}

/** Read-only review of a stale formal assessment after pure grant changes; never returns a slot manifest input. */
export async function staleFormalAssessmentFacts(
  tx: ReadTransaction,
  slot: AssessmentSlot,
  maySend: WorkspaceSourceRecipient,
  use: string = purpose,
  held?: ReadonlySet<string>,
): Promise<WorkspaceAssessmentBasis['facts'] | undefined> {
  if (slot.slotType !== workbookFormalAssessmentType || slot.mode !== 'following') return;
  const [archived] = await readSlotDerivations(tx, {
    slotTypes: [slot.slotType], slotKey: slot.slotKey, id: slot.derivationId,
    lifecycles: ['stale'], isShadow: false, limit: 1,
  });
  if (!archived || archived.slotCurrentId !== null || archived.slotLastId !== archived.id ||
      archived.invalidatedTick === null || archived.selectionEndedTick !== null || archived.effectiveTick === null ||
      BigInt(archived.effectiveTick) < BigInt(archived.gatherTick) ||
      (archived.error as { reason?: unknown } | null)?.reason !== 'fact-access-changed' ||
      !isDeepStrictEqual(archived.scopeKeys, archived.slotScopeKeys)) return undefined;
  const paperId = recordAt(archived.slotScopeKeys, 'releaseRef')?.id;
  const attemptId = recordAt(archived.slotScopeKeys, 'submissionRef')?.id;
  if (paperId == null || attemptId == null) return;
  const scope = optionalRecord(archived.scopeKeys);
  const releaseRef = recordAt(archived.slotScopeKeys, 'releaseRef');
  const submissionRef = recordAt(archived.slotScopeKeys, 'submissionRef');
  const releaseEpoch = scope?.releaseEpoch, submissionEpoch = scope?.submissionEpoch;
  const manifest = trySync(() => parseManifest(archived.manifest));
  if (!manifest || manifest.learner !== tx.learner || manifest.purpose !== workbookAssessmentPurpose ||
      releaseRef?.id !== paperId || submissionRef?.id !== attemptId ||
      typeof releaseRef.rev !== 'number' || typeof submissionRef.rev !== 'number' ||
      typeof releaseEpoch !== 'string' || typeof submissionEpoch !== 'string' ||
      !manifest.inputs.some(input => input.kind === 'fact' && input.id === paperId && input.mode === 'pinned' &&
        input.rev === releaseRef.rev && input.accessEpoch === releaseEpoch) ||
      !manifest.inputs.some(input => input.kind === 'fact' && input.id === attemptId && input.mode === 'following' &&
        input.rev === submissionRef.rev && input.accessEpoch === submissionEpoch)) return undefined;
  return authorizedAssessmentFacts(
    tx, slot, archived, true, String(attemptId), String(paperId), manifest, maySend, use, held,
  );
}

export function readWorkspaceAppealGrades(
  tx: ReadTransaction,
  attempt: FactSnapshot,
  maySend: WorkspaceSourceRecipient,
  track: SourceTrack,
  cutoff?: Tick,
  use: string = purpose,
) {
  const { paperId, paper } = workbookAttempt(attempt.value);
  const reader = createExternalSourceReader(tx, {
    purpose: use, recipient: maySend, base: snapshotFactReaders(tx)(use, maySend), track: (fact, mode) => track(fact, mode!),
  });
  return readWorkbookAppealGrades(
    reader,
    paperId,
    attempt.ref,
    paper.questions,
    cutoff === undefined ? undefined : ref => workbookWitnessesBy(tx, [ref], cutoff),
  );
}

export async function readWorkspaceAttemptAssessments(
  tx: ReadTransaction,
  attempt: FactSnapshot,
  maySend: WorkspaceSourceRecipient,
  track: (basis: WorkspaceAssessmentBasis) => void,
  trackFact: SourceTrack,
  use: 'teaching' | 'background-research' = purpose,
  held?: ReadonlySet<string>,
) {
  const appeals = await readWorkspaceAppealGrades(tx, attempt, maySend, trackFact, undefined, use);
  const gradeIds = new Map<string, string>();
  const assessments = [...appeals.values()].map(grade => ({
    questionId: grade.itemId,
    verdict: grade.verdict,
    feedback: '正式申诉复核',
    evidence: [] as string[],
    ...(grade.score ? { score: grade.score } : {}),
  }));
  const activeHeld = held ?? await listMemoryHolds(tx);
  for (const { ref, attempt: _attempt, ...assessment } of await readTeachingAttemptAssessments(tx, attempt, {
    purpose: use,
    recipientEligible: maySend(attempt),
    held: activeHeld,
  })) {
    if (appeals.has(assessment.questionId)) continue;
    const basis = await workspaceAssessmentBasis(tx, ref as AssessmentSlot, maySend, use, activeHeld);
    if (basis) {
      track(basis);
      gradeIds.set(assessment.questionId, ref.derivationId);
      assessments.push(assessment);
    }
  }
  return { assessments, appeals, gradeIds };
}

export async function workspaceQuery(tx: ReadTransaction, args: Arguments, access: SourceAccess) {
  try {
    const { pageSize: _pageSize, ...sliceArgs } = args;
    const unappliedFilters = findUnsupportedWorkspaceQueryFields(sliceArgs);
    if (unappliedFilters.length) return { results: [], truncated: false, incomplete: false, unappliedFilters };
    const criteria = parseWorkspaceSearch(args);
    const { conceptId, hops = 2, direction = 'both' } = args;
    if (conceptId === undefined) {
      if (args.hops !== undefined || args.direction !== undefined || args.edgeKinds !== undefined)
        throw new WorkspaceSearchError('多跳查询需要 conceptId。');
      return await searchWorkspaceRecords(tx, criteria, access);
    }
    const invalid = validateWorkspaceGraphParams(
      isSourceFactId(conceptId),
      hops,
      direction,
      Boolean(criteria.query || criteria.related),
    );
    if (invalid) throw new WorkspaceSearchError(invalid as string);
    const requested = queryStrings(args.edgeKinds, 'edgeKinds', knowledgeEdgeKinds);
    const graph = await readKnowledgeGraph(
      tx,
      {
        conceptId: conceptId as string,
        hops: hops as 0 | 1 | 2,
        direction: direction as 'both' | 'inbound' | 'outbound',
        edgeKinds: knowledgeEdgeKinds.filter(k => requested.includes(k)),
        ...(criteria.cursor ? { cursor: criteria.cursor } : {}),
        filterDigest: {
          kinds: criteria.kinds, tags: criteria.tags, since: criteria.since,
          before: criteria.before ?? null, exposureFilter: criteria.exposureFilter,
        },
      },
      access,
      (source, fact, hop) => {
        const match = projectWorkspaceSearchResult(source, fact, criteria);
        return match ? { ...match, hop } : undefined;
      },
    );
    return graph && { ...graph, unappliedFilters: unappliedWorkspaceFilters(criteria) };
  } catch (error) {
    if (error instanceof WorkspaceSearchError) return { error: error.message, code: error.code, field: error.field };
    throw error;
  }
}

function pagesWithTitle(tx: ReadTransaction, title: string, limit: number) {
  return listFactIds(tx, {
    types: [textbookPageType], purpose: 'teaching', jsonField: ['title', title], order: 'changed_desc', limit,
  });
}

export async function workspaceSearch(
  tx: ReadTransaction,
  args: Arguments,
  track: SourceTrack,
  maySend: WorkspaceSourceRecipient,
  learnerRequest?: string,
): Promise<string> {
  const result = await workspaceQuery(tx, args, { recipient: 'workspace', track, maySend });
  if (result && 'error' in result && result.code) {
    const { cursor: _cursor, ...query } = args;
    return workspaceToolError(
      result.code,
      result.field ?? 'query',
      result.error,
      result.code === 'basis_stale' ? { tool: 'search_learning', args: query, why: '去掉旧分页位置，重新查询。' } : undefined,
    );
  }
  // An explicitly named page can still be openable when it isn't eligible
  // for ambient indexing. Return handles only. Opening the page remains a
  // separate, witnessed read, with a second check of every source.
  if (learnerRequest && result && 'results' in result && Object.keys(args).every(k => ['query', 'kind', 'kinds'].includes(k))) {
    const { query, kinds } = parseWorkspaceSearch(args);
    if (query && learnerRequest.includes(query) && (!kinds.length || kinds.includes('page'))) {
      const ids = await pagesWithTitle(tx, query, 8);
      const held = ids.length ? await listMemoryHolds(tx) : undefined;
      const namedPages = [];
      for (const id of ids) {
        if (result.results.some(r => r.id === id)) continue;
        const opened: Parameters<SourceTrack>[] = [];
        const page = await resolveSource(tx, id, {
          recipient: 'workspace', maySend, ...(held ? { held } : {}), track: (...w) => opened.push(w),
        });
        if (page?.kind !== 'page' || page.title !== query || opened.some(([f]) => held?.has(f.ref.id))) continue;
        opened.forEach(w => track(...w));
        namedPages.push({ id, title: page.title, rev: page.rev, open: { refs: JSON.stringify(page.sourceRef), lens: 'raw' } });
      }
      if (namedPages.length) return JSON.stringify({ ...result, namedPages });
    }
  }
  return result ? JSON.stringify(result) : workspaceSourceUnavailable;
}

export async function workspaceRead(
  tx: ReadTransaction,
  args: Arguments,
  track: SourceTrack,
  maySend: WorkspaceSourceRecipient,
  trackAssessment?: (basis: WorkspaceAssessmentBasis) => void,
): Promise<string> {
  if (args.id === 'learner') {
    const search = (kind: string) => searchWorkspaceRecords(tx, parseWorkspaceSearch({ kind }), { recipient: 'workspace', track, maySend });
    const [observations, attempts, overview] = await Promise.all([
      search('observation'),
      search('attempt'),
      readLearningOverview(tx, { callerPurpose: purpose, maySend: (_: unknown, s: FactSnapshot) => maySend(s), track }),
    ]);
    return JSON.stringify(
      buildLearnerModelPayload(
        observations?.results,
        attempts?.results,
        overview.goal.state === 'set' ? overview.goal.text : null,
        'items' in overview.tasks ? [...overview.tasks.items] : [],
      ),
    );
  }
  const reference = typeof args.id === 'string' ? parseLearningReference(args.id) : sourceRefV1(args.id);
  if (!reference) return workspaceToolError('invalid_args', 'id', '使用记录 id 或 sourceRef。学情概览使用 learner。');
  const offset = args.offset ?? 0;
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)
    return workspaceToolError('invalid_args', 'offset', 'offset 须为非负整数。');
  const value = await readWorkspaceReference(tx, reference, track, maySend, trackAssessment, offset);
  return value ? JSON.stringify(value) : workspaceSourceUnavailable;
}

export async function readWorkspaceReference(
  tx: ReadTransaction, reference: string | SourceRefV1, track: SourceTrack, maySend: WorkspaceSourceRecipient,
  trackAssessment?: (basis: WorkspaceAssessmentBasis) => void, offset = 0, held?: ReadonlySet<string>,
): Promise<OpenedLearningRecord | undefined> {
  const access = { recipient: 'workspace' as const, maySend, ...(held ? { held } : {}) };
  if (typeof reference !== 'string' && reference.fact.type === knowledgeEdgeType) {
    const edge = await openKnowledgeEdge(tx, reference, access);
    edge?.opened.forEach(w => track(...w));
    return edge?.value;
  }
  let attempt: FactSnapshot | undefined;
  const record = await resolveSource(tx, reference, {
    ...access,
    track(fact, mode, submissionOnly) {
      track(fact, mode, submissionOnly);
      if (fact.type === workbookAttemptType) attempt = fact;
    },
  });
  if (!record) {
    if (typeof reference === 'string' || reference.fact.type === knowledgeEdgeEvidenceType)
      return openKnowledgeEdgeEvidence(tx, reference, { ...access, track });
    return;
  }
  if (record.scope === 'submission_only') return record;
  const assessments =
    trackAssessment && attempt && attempt.ref.id === record.sourceRef.fact.id
    && record.sourceRef.anchor.kind === 'whole'
      ? (await readWorkspaceAttemptAssessments(
          tx, attempt, maySend, trackAssessment, track, undefined, held,
        )).assessments
      : [];
  return workspaceReadRecord(record, offset, assessments);
}
