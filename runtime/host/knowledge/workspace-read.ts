import { recallStudy } from '@mangekyo/executor-memory-engine/facade';
import { learningToolError } from '@mangekyo/teaching/tool-error';
import {
  createBusScope,
  isFactUnavailable,
  parseManifest,
  readSlotDerivations,
  type FactSnapshot,
  type ManifestInput,
  type ReadTransaction,
  type Revision,
  type Tick,
} from '@mangekyo/kernel';
import { workbookWitnessesBy } from '@mangekyo/module-activity/views/evidence-read';
import { readTeachingAttemptAssessments } from '@mangekyo/module-activity/views/learning-attempt-read';
import { readLearningOverview } from '@mangekyo/module-activity/views/learning-overview';
import { isSourceFactId, parseLearningReference, sourceRefV1 } from '@mangekyo/module-activity/views/source-values';
import {
  workbookAttempt,
  workbookAttemptType,
  workbookFormalAssessmentType,
  workbookPaperType,
  workbookRubricAssessmentType,
} from '@mangekyo/module-activity/views/workbook-values';
import {
  parseWorkspaceSearch,
  projectWorkspaceRecall,
  projectWorkspaceSearchResult,
  queryStrings,
  runWorkspaceSearch,
  unappliedWorkspaceFilters,
  WorkspaceSearchError,
  type SearchFilters,
  type SearchQuery,
} from '@mangekyo/module-activity/views/workspace-search';
import { workspaceReadRecord } from '@mangekyo/module-activity/views/workspace';
import { knowledgeEdgeEvidenceType, knowledgeEdgeKinds, knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import {
  buildLearnerModelPayload,
  extractAssessmentManifestFacts,
  findUnsupportedWorkspaceQueryFields,
  validateWorkspaceGraphParams,
} from '@mangekyo/module-content/views/workspace-slice';
import { readWorkbookAppealGrades } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { createExternalSourceReader } from '../core/external-source-host.ts';
import { purpose, syntheticStudyRecords } from '../core/identity.ts';
import {
  openKnowledgeEdge,
  openKnowledgeEdgeEvidence,
  readKnowledgeGraph,
  resolveSource,
  sourcePurpose,
  sourceSearchExcerpt,
  type SourceAccess,
  type SourceTrack,
  type WorkspaceSource,
  type WorkspaceSourceRecipient,
} from '../knowledge/source-read.ts';
import { trySync } from '../core/read-support.ts';
import { openStudioRetrieval } from './studio-retrieval.ts';

export { parseWorkspaceSearch };

export const workspaceResult = (source: WorkspaceSource, fact: FactSnapshot, filters: SearchFilters) =>
  projectWorkspaceSearchResult(source, fact, filters, sourceSearchExcerpt);

export async function searchWorkspaceRecords(
  tx: ReadTransaction,
  criteria: SearchQuery,
  access: SourceAccess,
) {
  const searched = await runWorkspaceSearch(
    tx,
    criteria,
    { purpose: sourcePurpose(access), recipient: access.recipient, syntheticIds: [...syntheticStudyRecords] },
    async id => {
      const opened: Parameters<SourceTrack>[] = [];
      const source = await resolveSource(tx, id, { ...access, track: (...w) => opened.push(w) });
      if (!source) return undefined;
      const fact = opened.find(([witness]) => witness.ref.id === id)?.[0];
      return { source, ...(fact ? { fact } : {}), opened };
    },
    async () => {
      const anchors = criteria.related ? [criteria.related] : [];
      const ports = await openStudioRetrieval(tx, anchors, access.recipient === 'learner' ? 'learner' : access.maySend);
      const result = await recallStudy(tx, {
        scene: 'workspace_search', query: criteria.query, anchors, recipient: access.recipient,
      }, ports);
      return projectWorkspaceRecall(tx.learner, result);
    },
  );
  if (!searched) return undefined;
  const { witnesses, ...page } = searched;
  witnesses.forEach(w => access.track?.(...w));
  return page;
}

type Arguments = Record<string, unknown>;
export type AssessmentSlot = Extract<ManifestInput, { kind: 'slot' }>;
export type WorkspaceAssessmentBasis = { slot: AssessmentSlot; facts: Extract<ManifestInput, { kind: 'fact' }>[] };

export const isWorkspaceAssessmentSlot = (type: string) => type === workbookRubricAssessmentType || type === workbookFormalAssessmentType;

const toolErr = (...args: Parameters<typeof learningToolError>) => JSON.stringify(learningToolError(...args));
const workspaceSourceUnavailable = toolErr('not_found', 'id', '未找到当前可读的学习记录。', {
  tool: 'search_workspace',
  args: {},
  why: '查询当前已授权的学习记录。',
});

async function readAssessmentSlotManifest(tx: ReadTransaction, slot: AssessmentSlot) {
  const [current] = await readSlotDerivations(tx, {
    slotTypes: [slot.slotType], slotKey: slot.slotKey, id: slot.derivationId,
    lifecycles: ['effective'], currentOnly: true, onlyLive: true, limit: 1,
  });
  if (!current || current.selectionEndedTick !== null || current.effectiveTick === null) return undefined;
  if (BigInt(current.effectiveTick) < BigInt(current.gatherTick)) return undefined;
  const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
  const attemptId = obj(current.scopeKeys)?.attemptId ?? obj(obj(current.slotScopeKeys)?.submissionRef)?.id;
  const paperId = obj(current.scopeKeys)?.paperId ?? obj(obj(current.slotScopeKeys)?.releaseRef)?.id;
  return attemptId == null || paperId == null
    ? undefined
    : { manifest: current.manifest, attempt_id: String(attemptId), paper_id: String(paperId) };
}

export async function workspaceAssessmentBasis(
  tx: ReadTransaction,
  slot: AssessmentSlot,
  maySend: WorkspaceSourceRecipient,
): Promise<WorkspaceAssessmentBasis | undefined> {
  if (!isWorkspaceAssessmentSlot(slot.slotType) || slot.mode !== 'following') return;
  const current = await readAssessmentSlotManifest(tx, slot);
  const manifest = current && trySync(() => parseManifest(current.manifest));
  if (!current || !manifest || manifest.learner !== tx.learner) return;
  const facts = extractAssessmentManifestFacts(manifest.inputs, current.attempt_id, syntheticStudyRecords);
  if (!facts || !facts.some(f => f.id === current.attempt_id) || !facts.some(f => f.id === current.paper_id)) return;
  const bus = createBusScope(tx, {
    actor: 'companion',
    purpose,
    maySend,
    defaultPreset: 'assessmentBasis',
    presets: new Map([['assessmentBasis', (f: FactSnapshot) => f.type]]),
  });
  try {
    for (let offset = 0; offset < facts.length; offset += 8) {
      const { witnesses } = await bus.resolve(
        facts.slice(offset, offset + 8).map(ref => ({ ...ref, rev: ref.rev as Revision })),
        'assessmentBasis',
      );
      if (
        witnesses.some(
          w =>
            (w.id === current.attempt_id && w.type !== workbookAttemptType) || (w.id === current.paper_id && w.type !== workbookPaperType),
        )
      )
        return;
    }
  } catch (error) {
    if (isFactUnavailable(error)) return;
    throw error;
  }
  return { slot, facts };
}

export function readWorkspaceAppealGrades(
  tx: ReadTransaction,
  attempt: FactSnapshot,
  maySend: WorkspaceSourceRecipient,
  track: SourceTrack,
  cutoff?: Tick,
) {
  const { paperId, paper } = workbookAttempt(attempt.value);
  const reader = createExternalSourceReader(tx, { purpose, recipient: maySend, track: (fact, mode) => track(fact, mode!) });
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
) {
  const appeals = await readWorkspaceAppealGrades(tx, attempt, maySend, trackFact);
  const assessments = [...appeals.values()].map(grade => ({
    questionId: grade.itemId,
    verdict: grade.verdict,
    feedback: '正式申诉复核',
    evidence: [] as string[],
    ...(grade.score ? { score: grade.score } : {}),
  }));
  for (const { ref, attempt: _attempt, ...assessment } of await readTeachingAttemptAssessments(tx, attempt, {
    purpose,
    recipientEligible: maySend(attempt),
  })) {
    if (appeals.has(assessment.questionId)) continue;
    const basis = await workspaceAssessmentBasis(tx, ref as AssessmentSlot, maySend);
    if (basis) {
      track(basis);
      assessments.push(assessment);
    }
  }
  return { assessments, appeals };
}

export async function workspaceQuery(tx: ReadTransaction, args: Arguments, access: SourceAccess) {
  try {
    const unappliedFilters = findUnsupportedWorkspaceQueryFields(args);
    if (unappliedFilters.length) return { results: [], truncated: false, unappliedFilters };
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
      Boolean(criteria.query || criteria.related || criteria.cursor),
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
      },
      access,
      (source, fact, hop) => {
        const match = workspaceResult(source, fact, criteria);
        return match ? { ...match, hop } : undefined;
      },
    );
    return graph && { ...graph, unappliedFilters: unappliedWorkspaceFilters(criteria) };
  } catch (error) {
    if (error instanceof WorkspaceSearchError) return { error: error.message, code: error.code, field: error.field };
    throw error;
  }
}

export async function workspaceSearch(
  tx: ReadTransaction,
  args: Arguments,
  track: SourceTrack,
  maySend: WorkspaceSourceRecipient,
): Promise<string> {
  const result = await workspaceQuery(tx, args, { recipient: 'workspace', track, maySend });
  if (result && 'error' in result && result.code) {
    const { cursor: _cursor, ...query } = args;
    return toolErr(
      result.code,
      result.field ?? 'query',
      result.error,
      result.code === 'basis_stale' ? { tool: 'search_workspace', args: query, why: '去掉旧分页位置，重新查询。' } : undefined,
    );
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
    const [observations, attempts, overview] = await Promise.all([
      workspaceSearch(tx, { kind: 'observation' }, track, maySend).then(JSON.parse),
      workspaceSearch(tx, { kind: 'attempt' }, track, maySend).then(JSON.parse),
      readLearningOverview(tx, { callerPurpose: purpose, maySend: (_: unknown, s: FactSnapshot) => maySend(s), track }),
    ]);
    return JSON.stringify(
      buildLearnerModelPayload(
        observations.results,
        attempts.results,
        overview.goal.state === 'set' ? overview.goal.text : null,
        'items' in overview.tasks ? [...overview.tasks.items] : [],
      ),
    );
  }
  const reference = typeof args.id === 'string' ? parseLearningReference(args.id) : sourceRefV1(args.id);
  if (!reference) return toolErr('invalid_args', 'id', '使用记录 id 或 sourceRef。学情概览使用 learner。');
  const offset = args.offset ?? 0;
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)
    return toolErr('invalid_args', 'offset', 'offset 须为非负整数。');
  if (typeof reference !== 'string' && reference.fact.type === knowledgeEdgeType) {
    const edge = await openKnowledgeEdge(tx, reference, { recipient: 'workspace', maySend });
    if (!edge) return workspaceSourceUnavailable;
    for (const witness of edge.opened) track(witness[0], witness[1]);
    return JSON.stringify(edge.value);
  }
  let attempt: FactSnapshot | undefined;
  const record = await resolveSource(tx, reference, {
    recipient: 'workspace',
    maySend,
    track(fact, mode) {
      track(fact, mode);
      if (fact.type === workbookAttemptType) attempt = fact;
    },
  });
  if (!record) {
    const proof =
      (typeof reference === 'string' || reference.fact.type === knowledgeEdgeEvidenceType) &&
      (await openKnowledgeEdgeEvidence(tx, reference, { recipient: 'workspace', maySend, track }));
    return proof ? JSON.stringify(proof) : workspaceSourceUnavailable;
  }
  const assessments =
    trackAssessment && attempt && attempt.ref.id === record.sourceRef.fact.id && record.sourceRef.anchor.kind === 'whole'
      ? (await readWorkspaceAttemptAssessments(tx, attempt, maySend, trackAssessment, track)).assessments
      : [];
  return JSON.stringify(workspaceReadRecord(record, offset, assessments));
}
