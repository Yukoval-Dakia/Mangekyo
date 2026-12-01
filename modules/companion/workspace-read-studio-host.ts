import { createBusScope, isFactUnavailable, parseManifest, type FactSnapshot, type ManifestInput, type ReadTransaction, type Revision, type Tick } from '@mangekyo/kernel';
import { readWorkbookAppealGrades } from '@mangekyo/module-learner/facts/workbook-appeal-grade';
import { readTeachingAttemptAssessments } from '@mangekyo/module-activity/facts/learning-attempt-read';
import { isSourceFactId, parseLearningReference, sourceRefV1 } from '@mangekyo/module-activity/facts/source-values';
import { workbookAttempt, workbookAttemptType, workbookFormalAssessmentType, workbookPaperType, workbookRubricAssessmentType } from '@mangekyo/module-activity/facts/workbook-values';
import { knowledgeEdgeEvidenceType, knowledgeEdgeType } from '@mangekyo/module-content/facts/knowledge-edge';
import { buildLearnerModelPayload, extractAssessmentManifestFacts, findUnsupportedWorkspaceQueryFields, validateWorkspaceGraphParams } from '@mangekyo/module-content/facts/workspace-slice';

type Arguments = Record<string, unknown>;
export type AssessmentSlot = Extract<ManifestInput, { kind: 'slot' }>;
export type WorkspaceAssessmentBasis = { slot: AssessmentSlot; facts: Extract<ManifestInput, { kind: 'fact' }>[] };
export type HostSourceTrack = (fact: FactSnapshot, mode?: 'pinned' | 'following') => void;
export type HostMaySend = ((fact: FactSnapshot) => boolean) & {notionRecipientId?: string};

export type WorkspaceReadHostPorts = {
  readonly purpose: string;
  readonly syntheticStudyRecords: ReadonlySet<string>;
  readonly learningToolError: (kind: string, field: string | undefined, message: string, next?: unknown) => unknown;
  readonly readAssessmentSlotManifest: (tx: ReadTransaction, slot: AssessmentSlot) => Promise<{ manifest: unknown; attempt_id: string; paper_id: string } | undefined>;
  readonly createNotionReader: (tx: ReadTransaction, options: {purpose: string; recipient: HostMaySend; track: (fact: FactSnapshot, mode?: 'pinned' | 'following') => void}) => any;
  readonly workbookWitnessesBy: (tx: ReadTransaction, refs: readonly unknown[], cutoff: Tick) => unknown;
  readonly readLearningOverview: (tx: ReadTransaction, access: unknown) => Promise<{goal: {state: string; text: string | null}; tasks: Record<string, unknown>}>;
  readonly workspaceReadRecord: (record: unknown, offset: number, assessments: readonly unknown[]) => unknown;
  readonly resolveSource: (...args: any[]) => Promise<any>;
  readonly openKnowledgeEdge: (...args: any[]) => Promise<any>;
  readonly openKnowledgeEdgeEvidence: (...args: any[]) => Promise<any>;
  readonly readKnowledgeGraph: (...args: any[]) => Promise<any>;
  readonly knowledgeEdgeKinds: readonly string[];
  readonly parseWorkspaceSearch: (args: Arguments) => any;
  readonly queryStrings: (value: unknown, field: string, allowed?: readonly string[]) => string[];
  readonly unappliedWorkspaceFilters: (criteria: unknown) => unknown;
  readonly WorkspaceSearchError: new (message: string, ...rest: any[]) => Error;
  readonly searchWorkspaceRecords: (tx: ReadTransaction, criteria: unknown, access: unknown, semantic?: unknown) => Promise<unknown>;
  readonly workspaceResult: (source: unknown, fact: FactSnapshot, criteria: unknown) => unknown;
};

export function isWorkspaceAssessmentSlot(type: string) { return type === workbookRubricAssessmentType || type === workbookFormalAssessmentType; }

export function createWorkspaceReadHost(ports: WorkspaceReadHostPorts) {
  const workspaceSourceUnavailable = JSON.stringify(ports.learningToolError('not_found', 'id', '未找到当前可读的学习记录。', { tool: 'search_workspace', args: {}, why: '查询当前已授权的学习记录。' }));

  async function workspaceAssessmentBasis(tx: ReadTransaction, slot: AssessmentSlot, maySend: HostMaySend): Promise<WorkspaceAssessmentBasis | undefined> {
    if (!isWorkspaceAssessmentSlot(slot.slotType) || slot.mode !== 'following') return;
    const current = await ports.readAssessmentSlotManifest(tx, slot);
    if (!current) return;
    let manifest;
    try { manifest = parseManifest(current.manifest); } catch { return; }
    if (manifest.learner !== tx.learner) return;
    const facts = extractAssessmentManifestFacts(manifest.inputs, current.attempt_id, ports.syntheticStudyRecords);
    if (!facts || !facts.some(f => f.id === current.attempt_id) || !facts.some(f => f.id === current.paper_id)) return;
    const bus = createBusScope(tx, { actor: 'companion', purpose: ports.purpose, maySend, defaultPreset: 'assessmentBasis', presets: new Map([['assessmentBasis', (fact: FactSnapshot) => fact.type]]) });
    try {
      for (let offset = 0; offset < facts.length; offset += 8) {
        const { witnesses } = await bus.resolve(facts.slice(offset, offset + 8).map(ref => ({ ...ref, rev: ref.rev as Revision })), 'assessmentBasis');
        if (witnesses.some(w => (w.id === current.attempt_id && w.type !== workbookAttemptType) || (w.id === current.paper_id && w.type !== workbookPaperType))) return;
      }
    } catch (error) { if (isFactUnavailable(error)) return; throw error; }
    return { slot, facts };
  }

  function readWorkspaceAppealGrades(tx: ReadTransaction, attempt: FactSnapshot, maySend: HostMaySend, track: HostSourceTrack, cutoff?: Tick) {
    const { paperId, paper } = workbookAttempt(attempt.value);
    const reader = ports.createNotionReader(tx, { purpose: ports.purpose, recipient: maySend, track: (fact, mode) => track(fact, mode!) });
    return readWorkbookAppealGrades(reader as never, paperId, attempt.ref, paper.questions,
      cutoff === undefined ? undefined : ref => ports.workbookWitnessesBy(tx, [ref], cutoff) as never);
  }

  async function readWorkspaceAttemptAssessments(tx: ReadTransaction, attempt: FactSnapshot, maySend: HostMaySend,
    track: (basis: WorkspaceAssessmentBasis) => void, trackFact: HostSourceTrack) {
    const appeals = await readWorkspaceAppealGrades(tx, attempt, maySend, trackFact);
    const assessments = [...appeals.values()].map(grade => ({ questionId: grade.itemId, verdict: grade.verdict,
      feedback: '正式申诉复核', evidence: [] as string[], ...(grade.score ? { score: grade.score } : {}) }));
    for (const { ref, attempt: _attempt, ...assessment } of await readTeachingAttemptAssessments(tx, attempt,
      { purpose: ports.purpose, recipientEligible: maySend(attempt) } as never)) {
      if (appeals.has(assessment.questionId)) continue;
      const basis = await workspaceAssessmentBasis(tx, ref as AssessmentSlot, maySend);
      if (basis) { track(basis); assessments.push(assessment); }
    }
    return { assessments, appeals };
  }

  async function workspaceQuery(tx: ReadTransaction, args: Arguments, access: unknown, semantic?: unknown) {
    try {
      const unappliedFilters = findUnsupportedWorkspaceQueryFields(args);
      if (unappliedFilters.length) return { results: [], truncated: false, unappliedFilters };
      const criteria = ports.parseWorkspaceSearch(args), { conceptId, hops = 2, direction = 'both' } = args;
      if (conceptId === undefined) {
        if (args.hops !== undefined || args.direction !== undefined || args.edgeKinds !== undefined) throw new ports.WorkspaceSearchError('多跳查询需要 conceptId。');
        return await ports.searchWorkspaceRecords(tx, criteria, access, semantic);
      }
      const invalid = validateWorkspaceGraphParams(isSourceFactId(conceptId), hops, direction, Boolean(criteria.query || criteria.related || criteria.cursor));
      if (invalid) throw new ports.WorkspaceSearchError(invalid as string);
      const requested = ports.queryStrings(args.edgeKinds, 'edgeKinds', ports.knowledgeEdgeKinds);
      const graph = await ports.readKnowledgeGraph(tx, { conceptId: conceptId as string, hops: hops as 0 | 1 | 2,
        direction: direction as 'both' | 'inbound' | 'outbound', edgeKinds: ports.knowledgeEdgeKinds.filter(kind => requested.includes(kind)) },
        access, (source: unknown, fact: FactSnapshot, hop: number) => { const match = ports.workspaceResult(source, fact, criteria); return match ? { ...(match as object), hop } : undefined; });
      if (graph) return { ...graph, unappliedFilters: ports.unappliedWorkspaceFilters(criteria) };
    } catch (error) { if (error instanceof ports.WorkspaceSearchError) return { error: error.message, code: (error as any).code, field: (error as any).field }; throw error; }
    return undefined;
  }

  async function workspaceSearch(tx: ReadTransaction, args: Arguments, track: HostSourceTrack, maySend: HostMaySend): Promise<string> {
    const result = await workspaceQuery(tx, args, { recipient: 'workspace', track, maySend }) as any;
    if (result && 'error' in result && result.code) {
      const { cursor: _cursor, ...query } = args;
      return JSON.stringify(ports.learningToolError(result.code, result.field, result.error,
        result.code === 'basis_stale' ? { tool: 'search_workspace', args: query, why: '去掉旧分页位置，重新查询。' } : undefined));
    }
    return result ? JSON.stringify(result) : workspaceSourceUnavailable;
  }

  async function workspaceRead(tx: ReadTransaction, args: Arguments, track: HostSourceTrack, maySend: HostMaySend,
    trackAssessment?: (basis: WorkspaceAssessmentBasis) => void): Promise<string> {
    if (args.id === 'learner') {
      const [observations, attempts] = await Promise.all([
        workspaceSearch(tx, { kind: 'observation' }, track, maySend).then(JSON.parse),
        workspaceSearch(tx, { kind: 'attempt' }, track, maySend).then(JSON.parse),
      ]);
      const overview = await ports.readLearningOverview(tx, { callerPurpose: ports.purpose, maySend: (_: unknown, snapshot: FactSnapshot) => maySend(snapshot), track });
      return JSON.stringify(buildLearnerModelPayload(observations.results, attempts.results,
        overview.goal.state === 'set' ? overview.goal.text : null, 'items' in overview.tasks ? overview.tasks.items as never[] : []));
    }
    const reference = typeof args.id === 'string' ? parseLearningReference(args.id) : sourceRefV1(args.id);
    if (!reference) return JSON.stringify(ports.learningToolError('invalid_args', 'id', '使用记录 id 或 sourceRef。学情概览使用 learner。'));
    const offset = args.offset ?? 0;
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)
      return JSON.stringify(ports.learningToolError('invalid_args', 'offset', 'offset 须为非负整数。'));
    if (typeof reference !== 'string' && reference.fact.type === knowledgeEdgeType) {
      const edge = await ports.openKnowledgeEdge(tx, reference, { recipient: 'workspace', maySend });
      if (!edge) return workspaceSourceUnavailable;
      for (const witness of edge.opened) track(witness[0], witness[1]);
      return JSON.stringify(edge.value);
    }
    let attempt: FactSnapshot | undefined;
    const record = await ports.resolveSource(tx, reference, { recipient: 'workspace', maySend,
      track(fact: FactSnapshot, mode: 'pinned' | 'following' | undefined) { track(fact, mode); if (fact.type === workbookAttemptType) attempt = fact; } });
    if (!record) {
      const proof = (typeof reference === 'string' || reference.fact.type === knowledgeEdgeEvidenceType)
        && await ports.openKnowledgeEdgeEvidence(tx, reference, { recipient: 'workspace', maySend, track });
      return proof ? JSON.stringify(proof) : workspaceSourceUnavailable;
    }
    const assessments = trackAssessment && attempt && attempt.ref.id === record.sourceRef.fact.id && record.sourceRef.anchor.kind === 'whole'
      ? (await readWorkspaceAttemptAssessments(tx, attempt, maySend, trackAssessment, track)).assessments : [];
    return JSON.stringify(ports.workspaceReadRecord(record, offset, assessments));
  }

  return { workspaceAssessmentBasis, readWorkspaceAppealGrades, readWorkspaceAttemptAssessments, workspaceQuery, workspaceSearch, workspaceRead, isWorkspaceAssessmentSlot };
}
