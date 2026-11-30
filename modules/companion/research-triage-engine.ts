import {
  commandId,
  createAuthorizedFactReader,
  createCommandReadContext,
  factId,
  isFactUnavailable,
  listFactIds,
  parseManifest,
  readLearnerClock,
  stableId,
  type BusWitness,
  type CommandId,
  type CommandReceipt,
  type DbTransaction,
  type FactId,
  type FactSnapshot,
  type Json,
  type LearnerId,
  type ReadContext,
  type ReadTransaction,
  type Tick,
} from '@mangekyo/kernel';
import { independentlyAuthoredPaper, sameWorkbookJson, setWorkbookResearchUse, workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType, WorkbookSourceMismatch } from '@mangekyo/module-activity/facts/workbook-values';
import { readActivitySubmissionBirth, workbookLinkCandidates } from '@mangekyo/module-activity/facts/evidence-read';
import { posttestIssuanceType } from '@mangekyo/module-activity/facts/retention-posttest';
import { knowledgeEdgeType } from '@mangekyo/module-content/facts/knowledge-edge';
import { bindLinkedCitationRead, questionOrigin } from './activity-evidence.ts';
import { ClaimInputError } from './claim.ts';
import {
  existingUnderstandings as existingUnderstandingsSupport,
  eligibleExtraction as eligibleExtractionSupport,
  learnerGovernedSince as learnerGovernedSinceSupport,
  openUnderstandingCitations as openUnderstandingCitationsSupport,
  type ResearchHostDeps,
} from './research-host-support.ts';
import { researchPurpose, researchSettingsType, researchWorksheetType, retentionReviewPermissionType } from './research.ts';
import { coverage, noop, projectResearchOverview, projectReviewTodo, researchTriageRequest, response, reviewAction, reviewGoal } from './research-triage-policy.ts';
import type { TriageSnapshot } from './research-triage-snapshot.ts';
import {
  conversationExtractionInstructions,
  extractionInstructions,
  extractorProfile,
  extractUnderstandings,
  publishUnderstandingCommand,
} from './understanding.ts';
import { isWorksheetProfile, type WorkerConsent } from './worker-consent.ts';
import { completedWorksheetEvent, reviewDedupKey, summarizeReviewAttempt, worksheetInventoryItem } from './worksheet-policy.ts';

export const scoutEffectIdentity = (settingsId: FactId, dedupKey: string) =>
  ({ ownerKind: 'session', ownerId: settingsId, stepKey: dedupKey, label: 'background-research-scout-v1' }) as const;

const RETRY_SHEET_LIFETIME_MS = 24 * 60 * 60 * 1000;
const RECENT_WINDOW = 8;
const DETAIL_LIMIT = 4;

export type TriageEnginePorts<TodoSpecT extends { dedupKey: string; sourceFactRev: { id: FactId; revision: number; accessEpoch: string; anchor?: string | undefined }; settingsRevision: number; expiresAtMs: number }> = {
  readonly goalType: string;
  readonly organizerTaskType: string;
  readonly retentionReviewAnchor: string;
  readonly textSlice: (text: string, start: number, length: number) => { content: string; nextOffset: number | null };
  readonly researchReader: (tx: ReadTransaction) => Pick<ReadContext, 'fact'>;
  readonly whenAvailable: <T>(fn: () => Promise<T>) => Promise<T | null>;
  readonly readWorksheetById: (tx: ReadTransaction, id: FactId) => Promise<Parameters<typeof worksheetInventoryItem>[0] | null>;
  readonly readTodo: (tx: ReadTransaction, id: string) => Promise<{ id: string; state: string; resultId?: string | null; spec: TodoSpecT; revision?: number } | null | undefined>;
  readonly activeRetentionReview: (tx: ReadTransaction, fact: FactSnapshot) => Promise<unknown>;
  readonly independentScoutSource: (tx: ReadTransaction, fact: FactSnapshot) => Promise<boolean>;
  readonly reviewMaterialAvailable: (tx: ReadTransaction, paper: ReturnType<typeof workbookAttempt>['paper']) => Promise<boolean>;
  readonly worksheetPublication: (tx: ReadTransaction, id: FactId, rev: number, epoch: Tick) => Promise<{ factId: FactId }>;
  readonly canProcessPricedEffect: (tx: ReadTransaction, id: ReturnType<typeof scoutEffectIdentity>) => Promise<boolean>;
  readonly readResearchForeground: (tx: ReadTransaction, reviewed: Tick) => Promise<{ events: readonly { event_id: string }[] & readonly Json[]; coverage: ReturnType<typeof coverage> }>;
  readonly readLearningOverview: (tx: ReadTransaction) => Promise<Parameters<typeof projectResearchOverview>[0]>;
  readonly readRetentionRadar: (tx: ReadTransaction) => Promise<Parameters<typeof researchTriageRequest>[0]['retention']>;
};

async function readTriageDeltas<TodoSpecT extends { dedupKey: string; sourceFactRev: { id: FactId; revision: number; accessEpoch: string; anchor?: string | undefined }; settingsRevision: number; expiresAtMs: number }>(
  tx: ReadTransaction,
  reviewed: Tick,
  ports: TriageEnginePorts<TodoSpecT>,
) {
  const { rows } = await tx.query<{ id: string; type: string; rank: number }>(
    `SELECT id, type, rank::int FROM (
       SELECT id, type, changed_tick, row_number() OVER (PARTITION BY type ORDER BY changed_tick DESC, id) AS rank
       FROM facts WHERE learner_id=$1 AND type IN ($3, $4, $5, $6, $7, $10)
        AND (CASE WHEN type=$5 THEN created_tick ELSE changed_tick END) > $2::bigint AND $8=ANY(purpose) AND retracted_rev IS NULL
     ) changed WHERE rank <= $9 ORDER BY changed_tick, id`,
    [
      tx.learner,
      reviewed,
      researchSettingsType,
      workbookAttemptType,
      researchWorksheetType,
      ports.goalType,
      ports.organizerTaskType,
      researchPurpose,
      DETAIL_LIMIT + 1,
      retentionReviewPermissionType,
    ],
  );
  const events: Record<string, Json> = {};
  const read = ports.researchReader(tx);
  let discovery = false;
  let completed = 0;
  for (const row of rows) {
    if (row.rank > DETAIL_LIMIT) continue;
    if (row.type === researchWorksheetType) {
      const opened = await ports.readWorksheetById(tx, factId(row.id));
      if (!opened || !('todoId' in opened.worksheet) || !opened.worksheet.digest) continue;
      const { worksheet, fact } = opened;
      const todo = await ports.readTodo(tx, worksheet.todoId);
      if (todo?.state !== 'completed' || todo.resultId !== worksheet.id) continue;
      events[row.id] = completedWorksheetEvent(fact, worksheet, worksheet.digest, todo as never);
      completed += 1;
      continue;
    }
    const fact = await ports.whenAvailable(() => read.fact(factId(row.id), { mode: 'following' }));
    if (!fact?.purpose.includes(researchPurpose)) continue;
    const add = (kind: string, payload: Json) => {
      events[row.id] = { event_id: row.id, kind, fact_ref: fact.ref.id, fact_rev: fact.ref.rev, payload };
    };
    if (row.type === ports.goalType || row.type === ports.organizerTaskType) {
      add('goal_or_task_changed', { fact_type: row.type });
    } else {
      discovery = true;
      if (row.type === researchSettingsType) add('research_enabled', {});
      else if (row.type === retentionReviewPermissionType) {
        if (await ports.activeRetentionReview(tx, fact)) add('authorized_retention_miss', { status: 'missed' });
      } else {
        add('authorized_attempt_changed', { submitted_at: workbookAttempt(fact.value).submittedAt });
      }
    }
  }
  const completionRows = rows.filter(row => row.type === researchWorksheetType).length;
  return { events, discovery: discovery || completed > 0, coverage: coverage(completed, completionRows, DETAIL_LIMIT) };
}

async function readTriageInventory<TodoSpecT extends { dedupKey: string; sourceFactRev: { id: FactId; revision: number; accessEpoch: string; anchor?: string | undefined }; settingsRevision: number; expiresAtMs: number }>(
  tx: ReadTransaction,
  ports: TriageEnginePorts<TodoSpecT>,
) {
  const rows = await listFactIds(tx, { types: [researchWorksheetType], purpose: researchPurpose, order: 'created_desc', limit: DETAIL_LIMIT + 1 });
  const items: Record<string, Json> = {};
  for (const id of rows.slice(0, DETAIL_LIMIT)) {
    const opened = await ports.readWorksheetById(tx, id);
    if (!opened) continue;
    const { worksheet } = opened;
    if ('todoId' in worksheet) {
      const todo = await ports.readTodo(tx, worksheet.todoId);
      if (todo?.state !== 'completed' || todo.resultId !== id) continue;
    }
    items[id] = worksheetInventoryItem(opened, ports.textSlice(worksheet.title, 0, 80).content);
  }
  return { items, coverage: coverage(Object.keys(items).length, rows.length, DETAIL_LIMIT) };
}

async function readTriageReviewAttempts<TodoSpecT extends { dedupKey: string; sourceFactRev: { id: FactId; revision: number; accessEpoch: string; anchor?: string | undefined }; settingsRevision: number; expiresAtMs: number }>(
  tx: ReadTransaction,
  discovery: boolean,
  settingsRevision: number,
  now: number,
  mode: 'all-local' | 'free' | 'paid',
  ports: TriageEnginePorts<TodoSpecT>,
  settingsId?: FactId,
) {
  const { rows } = await tx.query<{ id: string; recent: boolean }>(
    `WITH attempts AS (
       SELECT f.id, f.type, f.created_tick, r.data, row_number() OVER (ORDER BY f.created_tick DESC, f.id) <= $4 AS recent
       FROM facts f JOIN fact_revs r ON (r.learner_id, r.fact_id, r.rev) = (f.learner_id, f.id, f.current_rev)
       WHERE f.learner_id=$1 AND f.type IN ($2, $6) AND $3=ANY(f.purpose) AND $3=ANY(r.purpose) AND f.retracted_rev IS NULL
     ) SELECT id, recent FROM attempts
     WHERE (type=$2 AND (recent OR ($5 AND data @> '{"feedback":[{"result":"incorrect"}]}')))
        OR (type=$6 AND $5 AND data @> '{"allowed":true}') ORDER BY created_tick DESC, id`,
    [tx.learner, workbookAttemptType, researchPurpose, RECENT_WINDOW, discovery, retentionReviewPermissionType],
  );
  const facts: Record<string, Json> = {};
  const read = ports.researchReader(tx);
  let intent: Record<string, unknown> & { sourceFactRev: { id: FactId; revision: FactSnapshot['ref']['rev']; accessEpoch: Tick; anchor: string } } | undefined;
  let olderCandidate: Json | undefined;
  let paidCandidate: Json | undefined;

  for (const { id: rawId, recent } of rows) {
    if (!recent && intent) break;
    const id = factId(rawId);
    const fact = await ports.whenAvailable(() => read.fact(id, { mode: 'following' }));
    if (!fact) continue;
    const retention = fact.type === retentionReviewPermissionType;
    if (retention && !(await ports.activeRetentionReview(tx, fact))) continue;
    const attempt = retention ? undefined : workbookAttempt(fact.value);
    if (attempt?.paper.questions.some(question => question.sourceQuestionRef)) continue;
    const anchor = retention ? ports.retentionReviewAnchor : attempt?.feedback.find(item => item.result === 'incorrect')?.questionId;
    const independent = attempt && independentlyAuthoredPaper(attempt.paper);
    if (discovery && !intent && anchor) {
      const eligibleLane = mode === 'paid'
        ? independent && (await ports.independentScoutSource(tx, fact))
        : (mode === 'all-local' || !independent) && (!attempt || (await ports.reviewMaterialAvailable(tx, attempt.paper)));
      if (!eligibleLane) continue;
      const sourceFactRev = { id, revision: fact.ref.rev, accessEpoch: fact.accessEpoch, anchor };
      const dedupKey = reviewDedupKey(sourceFactRev);
      const pub = await ports.worksheetPublication(tx, id, fact.ref.rev, fact.accessEpoch);
      const known = await tx.query(
        `SELECT 1 FROM facts WHERE learner_id=$1 AND id=$2 UNION ALL SELECT 1 FROM work
         WHERE family='todo' AND learner_id=$1 AND dedup_key=$3 AND spec->'sourceFactRev'=$4::jsonb AND spec->>'settingsRevision'=$5 LIMIT 1`,
        [tx.learner, pub.factId, dedupKey, JSON.stringify(sourceFactRev), String(settingsRevision)],
      );
      if (!known.rowCount && (!settingsId || (await ports.canProcessPricedEffect(tx, scoutEffectIdentity(settingsId, dedupKey))))) {
        intent = {
          dedupKey,
          workerProfile: 'deterministic_compute',
          trigger: { kind: 'immediate' },
          goal: reviewGoal,
          refs: [],
          sourceFactRev,
          settingsRevision,
          autonomyTier: 1,
          budgetCap: 0,
          expiresAtMs: now + RETRY_SHEET_LIFETIME_MS,
        };
      }
    }
    const summary = summarizeReviewAttempt(fact, attempt, anchor, attempt && ports.textSlice(attempt.paper.title, 0, 100).content);
    if (mode === 'paid' && intent?.sourceFactRev.id === id) {
      paidCandidate = summary.data;
      facts[id] = summary;
      break;
    }
    if (recent) facts[id] = summary;
    else if (intent?.sourceFactRev.id === id) olderCandidate = summary;
  }
  return { facts, intent: intent as unknown as TodoSpecT | undefined, olderCandidate, paidCandidate };
}

export async function prepareResearchTriageEngine<TodoSpecT extends { dedupKey: string; sourceFactRev: { id: FactId; revision: number; accessEpoch: string; anchor?: string | undefined }; settingsRevision: number; expiresAtMs: number }>(
  tx: ReadTransaction,
  reviewed: Tick,
  settingsRevision: number,
  now: number,
  paidConfigured: boolean,
  eligible: (spec: TodoSpecT) => Promise<boolean>,
  ports: TriageEnginePorts<TodoSpecT>,
) {
  const background = await readTriageDeltas(tx, reviewed, ports);
  const foreground = await ports.readResearchForeground(tx, reviewed);
  const { events, discovery } = background;
  for (const event of foreground.events) events[(event as { event_id: string }).event_id] = event;
  if (!Object.keys(events).length) return null;
  const { facts, intent, olderCandidate } = await readTriageReviewAttempts(tx, discovery, settingsRevision, now, paidConfigured ? 'free' : 'all-local', ports);
  const { rows } = await tx.query<{ todo_id: string }>(
    `SELECT slot_key AS todo_id FROM work WHERE family='todo' AND learner_id = $1 AND state IN ('pending','ready','waiting')
     ORDER BY registered_tick DESC, todo_id LIMIT $2`,
    [tx.learner, RECENT_WINDOW + 1],
  );
  const todos: Record<string, Json> = {};
  for (const { todo_id } of rows.slice(0, RECENT_WINDOW)) {
    const todo = await ports.readTodo(tx, todo_id);
    if (todo && (await eligible(todo.spec))) todos[todo.id] = projectReviewTodo(todo as never);
  }
  const overview = projectResearchOverview(await ports.readLearningOverview(tx), DETAIL_LIMIT, ports.textSlice);
  const inventory = await readTriageInventory(tx, ports);
  const retention = await ports.readRetentionRadar(tx);
  const prefix = { facts, todos, inventory: inventory.items, forecasts: {}, memos: {}, work: {}, signals: {}, chain: null, budget: { remaining: 0 } };
  const snapshot: TriageSnapshot = {
    ...prefix,
    events,
    facts: intent && olderCandidate ? { ...facts, [intent.sourceFactRev.id]: olderCandidate } : facts,
  };
  const action = intent && reviewAction(intent.sourceFactRev.id);
  const request = researchTriageRequest({
    prefix,
    events,
    olderCandidate,
    settingsRevision,
    overview,
    retention,
    recentWindow: RECENT_WINDOW,
    todoCoverage: coverage(Object.keys(todos).length, rows.length, RECENT_WINDOW),
    inventoryCoverage: inventory.coverage,
    foregroundCoverage: foreground.coverage,
    backgroundCoverage: background.coverage,
    action,
  });
  return { snapshot, request, intent, action };
}

export async function preparePaidResearchTriageEngine<TodoSpecT extends { dedupKey: string; sourceFactRev: { id: FactId; revision: number; accessEpoch: string; anchor?: string | undefined }; settingsRevision: number; expiresAtMs: number }>(
  tx: ReadTransaction,
  settingsId: FactId,
  settingsRevision: number,
  now: number,
  grant: WorkerConsent | null,
  ports: TriageEnginePorts<TodoSpecT>,
) {
  const { facts, intent, paidCandidate } = await readTriageReviewAttempts(tx, true, settingsRevision, now, 'paid', ports, settingsId);
  if (!intent || !paidCandidate) return null;
  const action = reviewAction(intent.sourceFactRev.id, grant && isWorksheetProfile(grant.profile) ? grant.profile : undefined);
  const { id, revision: rev, accessEpoch } = intent.sourceFactRev;
  return {
    snapshot: { facts, todos: {}, inventory: {}, forecasts: {}, memos: {}, work: {}, signals: {}, events: {}, chain: null, budget: { remaining: 0 } } satisfies TriageSnapshot,
    intent,
    action,
    manifest: parseManifest({
      version: 1,
      learner: tx.learner,
      purpose: researchPurpose,
      gatherTick: await readLearnerClock(tx),
      inputs: [{ kind: 'fact', id, rev: rev as FactSnapshot['ref']['rev'], accessEpoch, mode: 'following' }],
    }),
    paidInput: { candidate: paidCandidate, menu: [noop, action], response_format: response(noop) },
  };
}

export async function readRecordedCorrectionHost<RecordedCorrectionT extends { source: BusWitness; originalQuestion: BusWitness; researchAuthorization?: BusWitness; frozenPaper?: BusWitness; admittedAt: Tick; correctedAt: string }>(
  tx: ReadTransaction,
  id: FactId,
  deps: {
    readonly workbookCorrectionType: string;
    readonly recordWorkbookCorrection: string;
    readonly parseCorrection: (v: unknown) => { attempt: { id: FactId; rev: number }; accessEpoch: Tick; paperId: FactId; itemId: string; correctedAt: string };
    readonly openCorrectionTarget: (read: ReadContext, correction: unknown) => Promise<{ attempt: { basis?: readonly { id: FactId }[]; paper: ReturnType<typeof workbookPaper> } }>;
    readonly memoFacts: (load: ReadContext['fact']) => Pick<ReadContext, 'fact'>;
    readonly whenAvailable: <T>(fn: () => Promise<T>) => Promise<T | null>;
  },
) {
  const explicitResearch = (fact: FactSnapshot) => fact.purpose.includes(researchPurpose);
  const witness = ({ ref, type, accessEpoch }: FactSnapshot, mode: BusWitness['mode']): BusWitness => ({ ...ref, type, accessEpoch, mode });
  return deps.whenAvailable(async () => {
    const erasureBasis = new Set<FactId>();
    const storage = createCommandReadContext(tx, 'storage');
    const read = {
      ...storage,
      ...deps.memoFacts(async <Value>(fId: FactId, options: Parameters<ReadContext["fact"]>[1]) => {
        const fact = await storage.fact<Value>(fId, options);
        erasureBasis.add(fId);
        return fact;
      }),
    };
    const source = await read.fact(id, { mode: 'following' });
    if (source.type !== deps.workbookCorrectionType || source.ref.rev !== 1) return null;
    const correction = deps.parseCorrection(source.value);
    const grant = await createAuthorizedFactReader(tx, researchPurpose, explicitResearch).fact(correction.attempt.id, { mode: 'following' });
    if (grant.type !== workbookAttemptType || grant.ref.rev !== correction.attempt.rev || grant.accessEpoch !== correction.accessEpoch) return null;
    const { rows: [birth] } = await tx.query<{ tick: Tick }>(
      `SELECT r.tick::text FROM fact_revs r JOIN commands c ON (c.learner_id,c.id)=(r.learner_id,r.command_id)
       JOIN fact_revs g ON (g.learner_id,g.fact_id,g.rev)=(r.learner_id,$4,$5)
       JOIN commands a ON (a.learner_id,a.id)=(g.learner_id,g.command_id)
       WHERE r.learner_id=$1 AND r.fact_id=$2 AND r.rev=1 AND r.author='learner' AND r.kind='value'
         AND c.type=$3 AND c.state='done' AND g.author='learner' AND g.kind='value' AND g.tick<r.tick
         AND a.type=$6 AND a.state='done' AND a.input#>'{input,allowed}'='true'::jsonb`,
      [tx.learner, id, deps.recordWorkbookCorrection, grant.ref.id, grant.ref.rev, setWorkbookResearchUse],
    );
    if (!birth) return null;
    const submitted = await readActivitySubmissionBirth(tx, grant.ref, workbookAttemptType);
    if (!submitted?.unchanged || BigInt(submitted.tick) >= BigInt(birth.tick)) return null;
    const { attempt } = await deps.openCorrectionTarget(read, correction);
    for (const entry of attempt.basis ?? []) erasureBasis.add(entry.id);
    const release = attempt.paper.assessmentRelease?.releaseRef;
    const item = attempt.paper.questions.find(question => question.id === correction.itemId);
    if (release?.id !== correction.paperId || item?.kind !== 'bank') return null;
    const paper = await read.fact(release.id, { mode: 'pinned', rev: release.rev });
    if (paper.type !== workbookPaperType || !sameWorkbookJson(workbookPaper(paper.value), attempt.paper)) return null;
    const question = await read.fact(factId(item.sourceQuestionRef.id), { mode: 'pinned', rev: item.sourceQuestionRef.rev, requirePurpose: 'teaching' });
    const recorded = {
      source: witness(source, 'following'),
      originalQuestion: witness(question, 'pinned'),
      researchAuthorization: witness(grant, 'following'),
      frozenPaper: witness(paper, 'pinned'),
      admittedAt: birth.tick,
      correctedAt: correction.correctedAt,
    } as RecordedCorrectionT;
    const reopen = async (ref: { id: FactId }, p: string) =>
      p === researchPurpose ? grant : p === 'teaching' ? question : ref.id === id ? source : paper;
    return { recorded, reopen, erasureBasis: [...erasureBasis] };
  }).catch(error => {
    if (error instanceof WorkbookSourceMismatch) return null;
    throw error;
  });
}

export async function unavailableVariantPoolReason(
  tx: ReadTransaction,
  question: { id: FactId; rev: FactSnapshot['ref']['rev'] },
  teachingRead: (tx: ReadTransaction) => Pick<ReadContext, 'fact'>,
  whenAvailable: <T>(fn: () => Promise<T>) => Promise<T | null>,
): Promise<'coverage_unknown' | 'no_unexposed_variant'> {
  const edges = await workbookLinkCandidates(tx, knowledgeEdgeType, question, await readLearnerClock(tx), ['variant_of'], 'unspoiled-variant');
  const read = teachingRead(tx);
  for (const edge of edges) {
    if (await whenAvailable(() => read.fact(edge.id, { mode: 'following' }))) return 'coverage_unknown';
  }
  return 'no_unexposed_variant';
}

const EXTRACTION_WINDOW_MS = 86_400_000;

export function createUnderstandingExtractionExecutor<WorkRefT>(options: {
  readonly learner: LearnerId;
  readonly understandingHostDeps: ResearchHostDeps;
  readonly maySend?: (fact: FactSnapshot) => boolean;
  readonly budgetCap: number;
  readonly route: string;
  readonly isPaid: boolean;
  readonly paidProfile?: string;
  readonly claimUndoToken: (cmd: CommandId, id: FactId) => string;
  readonly snapshot: <T>(run: (tx: ReadTransaction) => Promise<T>) => Promise<T>;
  readonly readTodo: (tx: ReadTransaction, id: string) => Promise<{ state: string; revision: number; spec: { settingsRevision: number; expiresAtMs: number; sourceFactRev: { anchor?: string | undefined } } } | null | undefined>;
  readonly readReadyWork: (tx: ReadTransaction, ref: WorkRefT) => Promise<unknown>;
  readonly cancelWork: (ref: WorkRefT, todoId: string) => Promise<unknown>;
  readonly failWork: (ref: WorkRefT, todoId: string) => Promise<unknown>;
  readonly finishWork: (ref: WorkRefT) => Promise<unknown>;
  readonly completeTodoInTx: (tx: DbTransaction, tick: Tick, ref: WorkRefT, todo: unknown, resultId: FactId) => Promise<boolean>;
  readonly invokeModel: (params: {
    todoId: string;
    sourceId: FactId;
    instructions: string;
    input: string;
    basisDigest?: string;
    matches: (tx: ReadTransaction) => Promise<void>;
    readOutput: (raw: string) => ReturnType<typeof extractUnderstandings>;
  }) => Promise<{ kind: string; result?: unknown }>;
  readonly publishCommand: (params: {
    command: CommandId;
    entries: unknown;
    afterFactsChanged: (tx: DbTransaction, tick: Tick) => Promise<void>;
    bindCommandRead: (tx: ReadTransaction, req: unknown, base: ReadContext) => ReadContext;
  }) => Promise<CommandReceipt>;
}) {
  if (options.isPaid && (!options.budgetCap || options.paidProfile !== extractorProfile)) return undefined;
  const { understandingHostDeps: deps, maySend, budgetCap, route } = options;

  return async function execute(ref: WorkRefT, todoId: string, settingsCurrent: (tx: ReadTransaction, rev: number) => Promise<boolean>) {
    const prepare = async (tx: ReadTransaction) => {
      const todo = await options.readTodo(tx, todoId);
      if (todo?.state !== 'dispatched' || !(await options.readReadyWork(tx, ref)) || !(await settingsCurrent(tx, todo.spec.settingsRevision))) {
        return null;
      }
      const source = await eligibleExtractionSupport(deps, tx, todo.spec as never, maySend, budgetCap, researchPurpose);
      if (!source || (await learnerGovernedSinceSupport(deps, tx, source.born, source.ref.id))) return null;
      const prior = options.isPaid || source.quoteOnly ? [] : await existingUnderstandingsSupport(deps, tx, source.ref.id, maySend);
      const target = prior.map((entry: { ref: { id: string }; data: { kind: string; text: string; scope: unknown; ttl?: string | null }; directions: unknown }) => ({
        id: entry.ref.id,
        kind: entry.data.kind,
        text: entry.data.text,
        scope: entry.data.scope,
        ttl: entry.data.ttl,
        directions: entry.directions,
      }));
      const input = JSON.stringify({
        source: { ref: source.ref, kind: source.kind, fragments: source.fragments },
        considered_at: new Date(todo.spec.expiresAtMs - EXTRACTION_WINDOW_MS).toISOString(),
        ...(!source.quoteOnly ? { existing: target } : {}),
      });
      return { todo, source, prior, input };
    };

    const prepared = await options.snapshot(prepare);
    if (!prepared) {
      const current = await options.snapshot(tx => options.readTodo(tx, todoId));
      if (current?.state === 'completed') await options.finishWork(ref);
      else await options.cancelWork(ref, todoId);
      return;
    }

    const matches = async (tx: ReadTransaction) => {
      const current = await prepare(tx);
      if (
        current?.input !== prepared.input ||
        current.source.basisDigest !== prepared.source.basisDigest ||
        JSON.stringify(current.prior) !== JSON.stringify(prepared.prior)
      ) {
        throw new ClaimInputError('抽取活动或既有理解已变更。');
      }
    };

    try {
      const { todo, source, prior, input } = prepared;
      const readOutput = (raw: string) => extractUnderstandings(raw, source, todo.spec.expiresAtMs - EXTRACTION_WINDOW_MS, prior);
      const instructions = source.quoteOnly ? conversationExtractionInstructions : extractionInstructions;
      const effect = await options.invokeModel({
        todoId,
        sourceId: source.ref.id,
        instructions,
        input,
        ...(source.basisDigest ? { basisDigest: source.basisDigest } : {}),
        matches,
        readOutput,
      });
      if (effect.kind !== 'done') {
        await options.failWork(ref, todoId);
        return;
      }
      const parsed = readOutput(
        JSON.stringify({
          entries: (effect.result as ReturnType<typeof extractUnderstandings>).map(({ target, data }) => ({ target, ...data })),
        }),
      );
      if (!parsed.length) {
        await options.cancelWork(ref, todoId);
        return;
      }

      const command = commandId(stableId('publish-understanding-v1', todoId));
      const entries = parsed.map(({ target, data }, index) => {
        const previous = target && prior.find((entry: { ref: { id: string } }) => entry.ref.id === target);
        const id = factId(
          target ??
            stableId(
              'extracted-understanding-v1',
              source.ref.id,
              String(source.ref.rev),
              ...(todo.spec.sourceFactRev.anchor ? [todo.spec.sourceFactRev.anchor] : []),
              String(index),
            ),
        );
        return {
          id,
          prior: previous ? previous.ref : null,
          data: {
            ...data,
            version: 2 as const,
            sticky: false,
            evidence_refs: [
              ...(previous ? previous.data.evidence_refs : []),
              ...data.evidence_refs.map(r => (source.basisDigest ? { ...r, basis_digest: source.basisDigest, ...questionOrigin(source, r.anchor, route) } : r)),
            ],
            undo_token: previous ? previous.data.undo_token : factId(options.claimUndoToken(command, id)),
          },
        };
      });

      const afterFactsChanged = async (tx: DbTransaction, tick: Tick) => {
        const current = await options.readTodo(tx, todoId);
        const citations = entries.flatMap(entry => entry.data.evidence_refs);
        if (
          current?.revision !== todo.revision ||
          !(await options.readReadyWork(tx, ref)) ||
          !(await settingsCurrent(tx, todo.spec.settingsRevision)) ||
          !(await eligibleExtractionSupport(deps, tx, todo.spec as never, maySend, budgetCap, researchPurpose)) ||
          (await openUnderstandingCitationsSupport(deps, tx, citations, researchPurpose, maySend)).length !== citations.length ||
          (await learnerGovernedSinceSupport(deps, tx, source.born, source.ref.id)) ||
          !(await options.completeTodoInTx(tx, tick, ref, current, entries[0]!.id))
        ) {
          throw new ClaimInputError('抽取工作已失效。');
        }
      };

      await options.publishCommand({
        command,
        entries,
        afterFactsChanged,
        bindCommandRead: (tx, _, base) =>
          bindLinkedCitationRead(base, async citation => {
            if (citation.question_evidence && citation.question_evidence.recipient !== route) return undefined;
            if (!(await openUnderstandingCitationsSupport(deps, tx, [citation], researchPurpose, maySend)).length) return undefined;
            return { teaching: !!(await openUnderstandingCitationsSupport(deps, tx, [citation], 'teaching', maySend)).length };
          }),
      });
      await options.finishWork(ref);
    } catch (error) {
      if (
        !(
          error instanceof ClaimInputError ||
          isFactUnavailable(error) ||
          (error instanceof Error && error.message === 'Effect identity already used with different input')
        )
      ) {
        throw error;
      }
      await options.cancelWork(ref, todoId);
    }
  };
}

export { posttestIssuanceType, publishUnderstandingCommand };
