import { listStoredQuestionIds } from '../host-core/studio-reads.ts';
import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import type { PythonDeriverHost } from '../../executors/python-deriver/host.ts';
import { authorQuestionsWithModel, type PythonCheckVerifier } from '../../executors/teaching/skills/question-author-skill.ts';
import {
  commandId, createCommandReadContext, factId, isFactNotFound, isFactReadDenied, listCompletedEffects,
  stableId,
  type CommandHooks, type Db, type DbTransaction, type EvidenceEventV1, type FactId, type Json,
  type ReadTransaction, type Revision, type Tick,
} from '../../kernel/src/host-api.ts';
import { assertDeletionWatermark, deletionWatermark } from '../../kernel/src/lifecycle.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { recordLocalRead } from '../../kernel/src/work/effects.ts';
import { readConceptAttemptEvidence } from '../../modules/activity/concept-evidence.ts';
import {
  bankProposalView, inspectTeachingBankQuestion, parsePaper, parseProposal, questionSourceMaterialIds,
  recordedReferences, selectBankQuestions, storedIqdbQuestionView, type QuestionRef,
} from '../../modules/activity/iqdb-selection.ts';
import { setWorkspaceTeachingCommand } from '../../modules/activity/workspace-values.ts';
import { intakeFactType } from '../../modules/capture/intake-values.ts';
import { foldArchetypeClusters } from '../../modules/content/archetype-folding.ts';
import { assetType, parseAsset, questionPrompt, questionSolutionFields, resolveQuestionSharedMaterials } from '../../modules/content/asset.ts';
import { resolveKnowledgeEntity, type ResolvableEntityInput } from '../../modules/content/entity-resolver.ts';
import { parseExamSpecProfile, type ExamSpecProfile } from '../../modules/content/exam-spec.ts';
import { verifyVerbatimGrounding } from '../../modules/content/reading-preflight.ts';
import { intakeSharedParentSources, materialType, refreshIntakeQuestionSourcesCommand } from '../../modules/content/intake-question-bank.ts';
import { intakeGraphSteps, listIntakeQuestionEdgeIds, syncIntakeQuestionGraphCommand } from '../../modules/content/intake-question-graph.ts';
import { knowledgeEdgeType, parseKnowledgeEdge } from '../../modules/content/knowledge-edge.ts';
import { buildAuthoredQuestionCommands } from '../../modules/content/question-authoring.ts';
import { classifySetQuestionTeachingError, parseQuestionMetaDraft, parseSetQuestionTeachingInput, questionMetaDraftId } from '../../modules/content/question-state.ts';
import { findUnexposedVariantInPool } from '../../modules/content/variant-pool.ts';
import { buildConceptAuthoringContext } from '../../modules/learner/authoring-context.ts';
import {
  assignSelectionEventNovelty, buildSelectionEvidenceSlice, buildUnifiedExposureLocks,
  finalizeQuestionSelection, recallSelectionCandidates, sanitizeSelectionPlan,
  type QuestionSelectionPlan, type SelectionQuestionMeta,
} from '../../modules/learner/question-selection.ts';
import type { FlowGraphSnapshot } from '../../modules/learner/record-flow.ts';
import { widenedRevOr } from '../../modules/learner/widened-rev.ts';
import { foldingInputsFromSnapshots } from '../../modules/plan/archetype-folding-input.ts';
import {
  clientRequest, RequestError, requestError, resolveAuthorizedProvider,
  rethrowEndpointError, runConfirmedEndpointEffect,
} from '../host-core/endpoint-kit.ts';
import { parseRequest, purpose, storageRead, studioHost } from '../host-core/identity.ts';
import { intakeIdFor } from '../host-core/intake-lifecycle.ts';
import { authoringWitnesses, loadAuthorizedRecordFlowSnapshot } from '../host-core/record-flow.ts';
import { enqueueQuestionVerification, readCurrentQuestionVerification } from './iqdb-verification.ts';
import { projectQuestionBankStructure } from './question-projection.ts';

const PROPOSAL_LABEL = 'iqdb-proposal';
const NON_BASIS_SOURCES = new Set([
  'activity.workbookAttempt',
  'activity.workbookPaper',
  'activity.retentionPosttestSubmission',
  'activity.recallSubmission',
]);

export type QuestionRefItem = { readonly id: FactId; readonly rev: Revision };
export type IssueBank = (
  tx: DbTransaction,
  input: { requestId: string; questionRefs: readonly QuestionRefItem[]; deletionWatermark: string },
) => Promise<{ id: FactId }>;

export type IqdbAuthoringDeps = {
  savePaper?: (input: Record<string, unknown>) => Promise<{ id: string }>;
  loadProvider?: () => Promise<ProviderSettings>;
  authorQuestions?: typeof authorQuestionsWithModel;
  pythonVerifier?: PythonCheckVerifier;
  pythonHost?: PythonDeriverHost;
  examSpec?: ExamSpecProfile;
  groundedPassageText?: string;
};

export type SelectionEvidenceAttempt = {
  readonly submission: { readonly id: string; readonly rev: number };
  readonly itemId?: string | undefined;
  readonly questionId: string;
  readonly basisRefs: readonly { readonly id: string; readonly type?: string | undefined }[];
  readonly occurredAt: string;
  readonly recordedTick: Tick;
  readonly helpLevel: string;
  readonly conceptId: string;
  readonly outcome: 'correct' | 'incorrect' | 'partial' | 'unknown';
  readonly scoreNorm?: number | undefined;
  readonly errorStage?: string | undefined;
  readonly criteria?: readonly unknown[] | undefined;
  readonly [key: string]: unknown;
};

/** Map vetted controlled-attempt evidence to canonical events; unwitnessed independence becomes an omission. */
export function selectionEvidenceRows(attempts: readonly SelectionEvidenceAttempt[], snap?: FlowGraphSnapshot) {
  const groups = new Map<string, SelectionEvidenceAttempt[]>();
  for (const row of attempts) {
    const key = `${row.submission.id}:${row.submission.rev}:${row.itemId ?? row.questionId}`;
    const held = groups.get(key);
    if (held) held.push(row); else groups.set(key, [row]);
  }
  const grouped = [...groups.values()];
  const noveltyQuestionId = (row: SelectionEvidenceAttempt) =>
    row.itemId && ['activity.workbookPaper', 'activity.retentionPaper'].includes(row.basisRefs.find(ref => ref.id === row.questionId)?.type ?? snap?.factsById.get(row.questionId)?.type ?? '')
      ? `${row.questionId}#${row.itemId}` : row.questionId;
  const novelties = assignSelectionEventNovelty(grouped.map(rows => ({ questionId: noveltyQuestionId(rows[0]!), occurredAt: rows[0]!.occurredAt, recordedTick: rows[0]!.recordedTick })), snap);
  const events: EvidenceEventV1[] = [];
  const witnessedSubs = new Set(grouped.filter(rows => rows[0]!.helpLevel !== 'unknown').map(rows => `${rows[0]!.submission.id}:${rows[0]!.submission.rev}`));
  const omissions = new Map<string, { readonly ref: { readonly id: string; readonly rev: number }; readonly item_id?: string; readonly reason: string }>();
  grouped.forEach((rows, index) => {
    const first = rows[0]!, itemId = first.itemId ?? first.questionId;
    if (first.helpLevel === 'unknown') {
      const subKey = `${first.submission.id}:${first.submission.rev}`;
      const omitItem = first.itemId ?? (witnessedSubs.has(subKey) ? first.questionId : undefined);
      omissions.set(`${subKey}:${omitItem ?? ''}`, { ref: { id: first.submission.id, rev: first.submission.rev }, ...(omitItem ? { item_id: omitItem } : {}), reason: 'unwitnessed-independence' });
      return;
    }
    events.push({
      ref: `${first.submission.id}#${itemId}`, rev: first.submission.rev,
      fact_ref: { id: first.submission.id, rev: first.submission.rev }, item_id: itemId, occurred_at: first.occurredAt,
      concept_ids: [...new Set(rows.map(row => row.conceptId))].sort(), item_novelty: novelties[index]!,
      help_level: first.helpLevel, outcome: first.outcome, claim_ids: [],
      ...(first.scoreNorm === undefined ? {} : { score_norm: first.scoreNorm }),
      ...((first.outcome === 'incorrect' || first.outcome === 'partial') && first.errorStage !== undefined ? { error_stage: first.errorStage } : {}),
      ...(first.criteria?.length ? { criteria: first.criteria } : {}),
    } as EvidenceEventV1);
  });
  events.sort((left, right) => (Date.parse(left.occurred_at) - Date.parse(right.occurred_at)) || left.ref.localeCompare(right.ref));
  return { events, omissions: [...omissions.values()] };
}

export function conceptLinksFromSnap(
  snap: { factsById: ReadonlyMap<string, { id: string; rev: number; type: string; data: unknown }> },
  authorizedQuestions?: ReadonlyMap<string, number>,
  assetFactType = 'content.asset',
) {
  const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const ulid = /^[0-9A-HJKMNP-TV-Z]{26}$/, links = [];
  for (const fact of snap.factsById.values()) {
    if (fact.type !== 'content.knowledgeEdge') continue;
    const data = record(fact.data);
    if (data.kind !== 'targets_concept') continue;
    const fromUse = record(record(data.from).sourceUse), toUse = record(record(data.to).sourceUse);
    const questionId = String(fromUse.id ?? ''), questionRev = Number(fromUse.rev), conceptId = String(toUse.id ?? ''), qFact = snap.factsById.get(questionId);
    if (!ulid.test(questionId) || !ulid.test(conceptId) || !qFact || !snap.factsById.has(conceptId) || !Number.isSafeInteger(questionRev) || questionRev < 1) continue;
    if (authorizedQuestions && qFact.type === assetFactType && !authorizedQuestions.has(questionId)) continue;
    links.push({
      questionId: factId(questionId), questionRev: questionRev as Revision, conceptId: factId(conceptId),
      edgeRef: { id: factId(fact.id), rev: fact.rev as Revision, type: 'content.knowledgeEdge' },
    });
  }
  return links;
}

export async function loadExposedQuestionIds(tx: ReadTransaction): Promise<ReadonlySet<string>> {
  const item = `COALESCE(e.help->'mount'->'item'->>'itemId',e.help->'target'->'item'->>'itemId',e.help->'answer'->'target'->'item'->>'itemId')`;
  const act = `COALESCE(e.help->'mount'->>'activityId',e.help->'target'->>'activityId',e.help->'answer'->'target'->>'activityId')`;
  const teachingFact = (f: string, r: string) =>
    `${f}.retracted_rev IS NULL`
    + ` AND ${f}.purpose && ARRAY['teaching','all']::text[]`
    + ` AND ${r}.purpose && ARRAY['teaching','all']::text[]`
    + ` AND ${r}.kind = 'value'`
    + ` AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=${f}.learner_id AND t.kind='fact' AND t.id=${f}.id)`;
  const issuedBankPaper = (f: string, r: string) =>
    `${f}.retracted_rev IS NULL`
    + ` AND ((${f}.purpose && ARRAY['teaching','all']::text[] AND ${r}.purpose && ARRAY['teaching','all']::text[])`
    + ` OR (${f}.purpose && ARRAY['workbook-assessment']::text[] AND ${r}.purpose && ARRAY['workbook-assessment']::text[] AND ${r}.data ? 'assessmentRelease'))`
    + ` AND ${r}.kind = 'value'`
    + ` AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=${f}.learner_id AND t.kind='fact' AND t.id=${f}.id)`;
  const revJoin = 'FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev) '
    + `WHERE f.learner_id=$1 AND ${teachingFact('f', 'r')}`;
  const paperQuestions = `SELECT q->'sourceQuestionRef'->>'id' AS id FROM facts f
     JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev),
     jsonb_array_elements(COALESCE(r.data->'questions','[]'::jsonb)) q
     WHERE f.learner_id=$1 AND f.type='activity.workbookPaper' AND ${issuedBankPaper('f', 'r')}`;
  const presentationQuestions = `SELECT q->'sourceQuestionRef'->>'id' AS id FROM facts f
     JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     JOIN facts paper ON paper.learner_id=f.learner_id AND paper.id=r.data->'paper'->>'id'
     JOIN fact_revs pr ON pr.learner_id=paper.learner_id AND pr.fact_id=paper.id
       AND pr.rev=CASE WHEN (r.data->'paper'->>'rev') ~ '^[1-9][0-9]{0,8}$' THEN (r.data->'paper'->>'rev')::integer END,
     jsonb_array_elements(COALESCE(pr.data->'questions','[]'::jsonb)) q
     WHERE f.learner_id=$1 AND f.type='activity.workbookPresentation'
       AND ${teachingFact('f', 'r')} AND ${teachingFact('paper', 'pr')}
       AND r.data->>'kind'='question'
       AND COALESCE(r.data->>'phase','') <> 'permit'
       AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(r.data->'items','[]'::jsonb)) it(id)
         WHERE it.id=q->>'id')`;
  const { rows } = await tx.query<{ id: string }>(
    `WITH e AS (SELECT COALESCE(r.data->'paper'->'questions','[]'::jsonb) qs, NULL::jsonb help ${revJoin}
       AND f.type IN ('activity.workbookAttempt','activity.retentionPosttestSubmission')
       UNION ALL SELECT '[]'::jsonb, r.data ${revJoin} AND f.type IN ('activity.helpExposure','activity.recallSubmission'))
     SELECT DISTINCT id FROM (SELECT q->'sourceQuestionRef'->>'id' id FROM e, jsonb_array_elements(qs) q
       UNION ALL SELECT help->>'itemId' FROM e WHERE help ? 'itemId'
       UNION ALL SELECT help->'content'->>'id' FROM e WHERE help ? 'content' UNION ALL SELECT ${item} FROM e
       UNION ALL SELECT q->'sourceQuestionRef'->>'id' FROM e JOIN facts p ON p.learner_id=$1
         AND p.type='activity.workbookPaper' AND p.id=${act} JOIN fact_revs pr ON (pr.learner_id,pr.fact_id,pr.rev)=(p.learner_id,p.id,p.current_rev),
         jsonb_array_elements(COALESCE(pr.data->'questions','[]'::jsonb)) q WHERE ${teachingFact('p', 'pr')} AND q->>'id'=${item}
       UNION ALL ${paperQuestions} UNION ALL ${presentationQuestions}) s WHERE id IS NOT NULL`, [tx.learner]);
  return new Set(rows.map(r => r.id));
}

function resolveProposalConceptIds(
  snap: FlowGraphSnapshot,
  input: { readonly need: string; readonly coverage: readonly string[]; readonly conceptIds?: readonly string[] },
): readonly string[] {
  const concepts: ResolvableEntityInput[] = [];
  for (const [id, fact] of snap.factsById) {
    if (!fact.data || typeof fact.data !== 'object') continue;
    const d = fact.data as Record<string, unknown>;
    const isConceptFact =
      fact.type === 'knowledge.concept' ||
      ((fact.type === assetType || fact.type === 'activity.workspaceEntry') && d.kind === 'concept');
    if (!isConceptFact) continue;
    const title = [d.title, d.canonicalName, d.canonical_name, d.name]
      .find((v): v is string => typeof v === 'string' && v.trim().length > 0)?.trim() ?? '';
    if (!title) continue;
    const aliases = Array.isArray(d.aliases) ? d.aliases.filter((a): a is string => typeof a === 'string') : [];
    const embedding = d.embedding && typeof d.embedding === 'object' ? (d.embedding as ResolvableEntityInput['embedding']) : undefined;
    const rawMerged = typeof d.merged_into === 'string' ? d.merged_into : typeof d.mergedInto === 'string' ? d.mergedInto : undefined;
    const mergedInto = rawMerged ? factId(rawMerged) : undefined;
    concepts.push({ id: factId(id), kind: 'concept', canonicalName: title, aliases, ...(embedding ? { embedding } : {}), ...(mergedInto ? { merged_into: mergedInto } : {}) });
  }
  const merged = new Set<string>();
  const parentById = new Map<string, string>();
  for (const c of concepts) if (c.merged_into) parentById.set(c.id, c.merged_into);
  const rootOf = (id: string): string => {
    let cur = id;
    const seen = new Set<string>([cur]);
    while (parentById.has(cur)) {
      const next = parentById.get(cur)!;
      if (seen.has(next)) break;
      seen.add(next);
      cur = next;
    }
    return cur;
  };
  const membersByRoot = new Map<string, Set<string>>();
  for (const c of concepts) {
    const root = rootOf(c.id);
    const group = membersByRoot.get(root) ?? new Set<string>([root]);
    group.add(c.id);
    membersByRoot.set(root, group);
  }
  const addWithMerged = (id: string) => {
    merged.add(id);
    for (const member of membersByRoot.get(rootOf(id)) ?? []) merged.add(member);
  };
  for (const explicitId of input.conceptIds ?? []) addWithMerged(explicitId);
  if (!concepts.length) return [...merged];
  const needFull = input.need.trim();
  const needParts = needFull.split(/[\s,，、;；/]+/).filter(t => t.length >= 2);
  const queries = [...new Set([...input.coverage, ...(needFull.length >= 2 ? [needFull] : []), ...needParts])].slice(0, 24);
  for (const query of queries) {
    const res = resolveKnowledgeEntity({ kind: 'concept', name: query }, concepts);
    if (res.targetId) addWithMerged(res.targetId);
    else if (res.decision === 'needs_agent_disambiguation') {
      for (const c of res.candidates) if (c.score > 0.7) addWithMerged(c.entityId);
    }
  }
  return [...merged];
}

export const inspectQuestion = (tx: ReadTransaction, id: FactId, pinned?: QuestionRef['rev']) =>
  inspectTeachingBankQuestion({ ...createCommandReadContext(tx, purpose), slot: readCurrentQuestionVerification(tx) }, storageRead(tx), id, pinned)
    .catch(e => (isFactNotFound(e) || isFactReadDenied(e) ? undefined : Promise.reject(e)));

export function openIqdb(
  db: Db,
  verificationConfigured: boolean,
  issueBank: IssueBank,
  content?: LoadedModule,
  hooks?: CommandHooks,
  activity?: LoadedModule,
  capture?: LoadedModule,
  authoring?: IqdbAuthoringDeps,
) {
  const host = studioHost(db);
  const modules = [content, activity, capture].filter((m): m is LoadedModule => Boolean(m));
  const cross = activity ? { crossModuleWrites: { [setWorkspaceTeachingCommand]: { set_purpose: [materialType, intakeFactType] } } } : undefined;
  const exec = modules.length && hooks ? host.boundHandler(modules, hooks, undefined, cross) : undefined;
  const authorFn = authoring?.authorQuestions ?? authorQuestionsWithModel;
  const validated = <T>(parse: () => T) => parseRequest(parse, '题库请求无效。');

  async function listQuestions(tx: ReadTransaction, { teachingOnly = false }: { teachingOnly?: boolean } = {}) {
    const { rows } = await listStoredQuestionIds(tx, assetType, purpose);
    const questions: (NonNullable<Awaited<ReturnType<typeof inspectQuestion>>>['public'] & { teachingAuthorized: boolean })[] = [];
    for (const { id, purpose: purposes } of rows) {
      const strict = purposes.includes('teaching') || purposes.includes('all') ? await inspectQuestion(tx, id) : undefined;
      const opened = strict
        ? { view: strict, teachingAuthorized: true }
        : await storedIqdbQuestionView(tx, { id, purposes, teachingOnly, teachingPurpose: purpose });
      if (opened) questions.push({ ...opened.view.public, teachingAuthorized: opened.teachingAuthorized });
    }
    return questions;
  }

  return {
    questions: () =>
      host.snapshot(async tx => {
        const questions = await listQuestions(tx);
        const { rows } = await projectQuestionBankStructure(tx, questions);
        const { snapshots } = await loadAuthorizedRecordFlowSnapshot(tx, { purpose: 'storage' });
        const archetypeFolding = foldArchetypeClusters({ ...foldingInputsFromSnapshots(snapshots), requiredPurpose: 'storage' });
        return { questions: rows, archetypeFolding };
      }),

    proposals: async ({ deletionWatermark: _, ...raw }: Record<string, unknown>, watermark: string) => {
      const input = validated(() => parseProposal(raw));
      const proposalId = stableId(PROPOSAL_LABEL, input.requestId);
      let selectionPlan: ReturnType<typeof finalizeQuestionSelection> | undefined;
      let selectedRefs = input.questionRefs;

      if (!input.questionRefs.length) {
        const prepared = await host.snapshot(async tx => {
          await assertDeletionWatermark(tx, watermark);
          const { snap } = await loadAuthorizedRecordFlowSnapshot(tx, { purpose });
          const questions = await listQuestions(tx, { teachingOnly: true });
          const authQ = new Map<string, number>(questions.map(q => [q.id, q.rev]));
          const authorizedSnap: FlowGraphSnapshot = {
            ...snap,
            factsById: new Map(
              [...snap.factsById].filter(([id, f]) => !(f.type === assetType && (f.data as { kind?: unknown } | null)?.kind === 'question' && !authQ.has(id))),
            ),
          };
          const metas = new Map<string, SelectionQuestionMeta>();
          const read = createCommandReadContext(tx, purpose);
          const unavail = (e: unknown) => isFactNotFound(e) || isFactReadDenied(e);
          const authRev = async (id: FactId, rev: Revision) => {
            const cur = authQ.get(id);
            return cur !== undefined && (cur === rev || Boolean(await widenedRevOr(read, id, rev, cur as Revision, unavail)));
          };
          for (const question of questions) {
            const metadata = await read
              .fact(await questionMetaDraftId({ learner: tx.learner, id: question.id, rev: question.rev }), { mode: 'following' })
              .catch(error => (unavail(error) ? undefined : Promise.reject(error)));
            if (metadata) {
              const draft = parseQuestionMetaDraft(metadata.value);
              if (draft.id === question.id && draft.expectedRev === question.rev) metas.set(question.id, draft.append_metadata ?? {});
            }
          }
          const resolvedConceptIds = resolveProposalConceptIds(authorizedSnap, input);
          const selectionRequest = resolvedConceptIds.length ? { ...input, conceptIds: resolvedConceptIds } : input;
          const candidates = recallSelectionCandidates(selectionRequest, { snap: authorizedSnap, questions, questionMetas: metas });
          const exposureLocks = buildUnifiedExposureLocks({
            snap: authorizedSnap,
            exposedQuestionIds: await loadExposedQuestionIds(tx),
            ...(input.excludeQuestionIds?.length ? { sources: { explicitExclude: input.excludeQuestionIds } } : {}),
          });
          const links = [];
          for (const l of conceptLinksFromSnap(authorizedSnap, authQ)) {
            if (authorizedSnap.factsById.get(l.questionId)?.type !== assetType || (await authRev(l.questionId, l.questionRev))) {
              links.push(l);
            }
          }
          const attemptRows = await readConceptAttemptEvidence(tx, read, links, unavail);
          const vettedAttempts: SelectionEvidenceAttempt[] = [];
          for (const row of attemptRows.attempts) {
            const inline = row.basisRefs.some(b => b.id === row.questionId && (b.type === 'activity.workbookPaper' || b.type === 'activity.retentionPaper'));
            const qFact = inline ? undefined : authorizedSnap.factsById.get(row.questionId);
            if (inline || (qFact && (qFact.type !== assetType || (await authRev(row.questionId, row.questionRev))))) {
              vettedAttempts.push(row as unknown as SelectionEvidenceAttempt);
            }
          }
          const evidenceRows = selectionEvidenceRows(vettedAttempts, authorizedSnap);
          const slice = buildSelectionEvidenceSlice({
            clockWatermark: watermark,
            asOfAt: new Date().toISOString(),
            exposureLocks,
            events: evidenceRows.events,
            omissions: evidenceRows.omissions,
            candidates,
            snap: authorizedSnap,
            ...(input.durationMinutes === undefined ? {} : { budgetMin: input.durationMinutes }),
          });
          return {
            snap: authorizedSnap, candidates, exposureLocks, slice: slice.slice,
            keywordRefs: selectBankQuestions(input, questions), selectionRequest,
          };
        });
        const hasReceipt = await host
          .snapshot(tx => listCompletedEffects(tx, { ownerKind: 'session', ownerId: proposalId, label: PROPOSAL_LABEL }))
          .then(({ rows }) => rows.length > 0);
        const infoGain: Parameters<typeof finalizeQuestionSelection>[0]['infoGain'] = !hasReceipt && authoring?.pythonHost
          ? { kind: 'unavailable', reason: 'information-gain deriver retired' }
          : { kind: 'unavailable', reason: '未配置推导器。' };
        const livePlan = finalizeQuestionSelection({
          request: prepared.selectionRequest,
          candidates: prepared.candidates,
          exposureLocks: prepared.exposureLocks,
          infoGain,
          snap: prepared.snap,
        });
        const mapped = new Set(prepared.candidates.filter(c => c.conceptIds.length).map(c => c.id));
        const exposed = new Set(prepared.exposureLocks.lockIds);
        const engineIds = new Set(livePlan.selected.map(item => item.id));
        const keywordSupplement = prepared.keywordRefs.filter(ref => !exposed.has(ref.id) && !mapped.has(ref.id) && !engineIds.has(ref.id)).slice(0, 5);
        selectionPlan = livePlan;
        selectedRefs = [
          ...livePlan.selected.map(selected => ({ id: factId(selected.id), rev: selected.rev as Revision })),
          ...keywordSupplement,
        ].slice(0, 20);
      }

      const saved = await recordLocalRead(
        db,
        { ...host.scope, ownerKind: 'session', ownerId: proposalId, stepKey: 'plan', label: PROPOSAL_LABEL, input: input as unknown as Json },
        async () => JSON.stringify({ ...input, questionRefs: selectedRefs, ...(selectionPlan ? { selectionPlan } : {}) }),
        tx => assertDeletionWatermark(tx, watermark),
      ).catch(e => Promise.reject(
        e instanceof Error && e.message === 'Workspace read receipt does not match the request'
          ? new RequestError(409, '这个请求标识已经用于另一份提案。') : e,
      ));

      const persisted = JSON.parse(saved) as { selectionPlan?: QuestionSelectionPlan };
      return host.lockedTx(async tx => {
        await assertDeletionWatermark(tx, watermark);
        const requested = recordedReferences(saved);
        const selected: NonNullable<Awaited<ReturnType<typeof inspectQuestion>>>[] = [];
        for (const ref of requested) {
          const opened = await inspectQuestion(tx, ref.id, ref.rev);
          if (!opened) continue;
          if (verificationConfigured && opened.public.status === 'needs_verification' && !opened.reviewed) {
            await enqueueQuestionVerification(tx, opened.version);
          }
          selected.push(opened);
        }
        const view = bankProposalView(input, proposalId, requested, selected);
        const plan = persisted.selectionPlan
          ? sanitizeSelectionPlan(
              persisted.selectionPlan,
              (await loadAuthorizedRecordFlowSnapshot(tx, { purpose })).snap,
              new Map(selected.map(q => [q.public.id, q.public.rev])),
              new Map((await listQuestions(tx, { teachingOnly: true })).map(q => [q.id, q.rev])),
            )
          : undefined;
        return plan
          ? {
              ...view,
              selectionPlan: plan,
              estimatedMinutes: plan.estimatedMinutes,
              selected: plan.selected,
              eliminated: plan.eliminated,
              coverageReport: plan.coverageReport,
              deriverStatus: plan.deriverStatus,
              exposureLockCount: plan.exposureLockCount,
            }
          : view;
      });
    },

    papers: async ({ deletionWatermark: _, ...raw }: Record<string, unknown>, watermark: string) => {
      const input = validated(() => parsePaper(raw));
      return host.lockedTx(async tx => {
        await assertDeletionWatermark(tx, watermark);
        const refs = input.sourceRef
          ? [input.sourceRef]
          : await listCompletedEffects(tx, { ownerKind: 'session', ownerId: input.proposalId!, label: PROPOSAL_LABEL }).then(({ rows: [saved] }) => {
              if (!saved) throw requestError(404, '找不到这份题库提案。');
              return recordedReferences(saved.result as string);
            });
        if (!refs.length) throw requestError(409, '请重新选择当前获准且已独立验收的固定题版。');
        return issueBank(tx, { requestId: input.requestId, questionRefs: refs, deletionWatermark: watermark });
      });
    },

    setTeaching: async (id: string, raw: Record<string, unknown>) => {
      if (!exec) throw requestError(503, '当前服务不支持题库教学授权。');
      const { questionId, requestId, expectedRev, allowed, includeSourceMaterial } = validated(() => parseSetQuestionTeachingInput(id, raw));
      try {
        return await host.lockedCommand(modules, hooks!, async (tx, lockedExec) => {
          const read = host.read(tx, 'storage');
          const question = await read.fact(questionId, { mode: 'following' });
          if (question.type !== assetType || question.ref.rev !== expectedRev) {
            throw requestError(409, '题目基版已变化，请刷新后再试。');
          }
          const metadata = await read.fact(await questionMetaDraftId(question.ref), { mode: 'following' });
          const shared = allowed && includeSourceMaterial ? await intakeSharedParentSources(read, question) : undefined;
          const materialIds = new Set(questionSourceMaterialIds(question, metadata));
          if (shared) materialIds.add(shared.material.ref.id);
          const sources = await Promise.all(
            [...materialIds].map(async materialId => {
              const material = await read.fact(materialId, { mode: 'following' });
              const intakeId = await host.readOrNull(tx, 'storage', intakeIdFor(materialId), { mode: 'following' }).then(f => f?.ref.id);
              return {
                id: materialId, rev: material.ref.rev,
                ...(intakeId ? { intakeId } : {}),
                teaching: material.purpose.includes('teaching') || material.purpose.includes('all'),
              };
            }),
          );
          const pending = allowed && includeSourceMaterial ? sources.filter(s => !s.teaching) : [];
          if (pending.length && !(activity && capture)) {
            throw requestError(409, '题目来源未授权教学用途，请先开放对应来源材料的教学权限。');
          }
          for (const s of pending) {
            const current = host.read(tx, 'storage').fact(s.id, { mode: 'following' });
            if ((await current).ref.rev !== s.rev) throw requestError(409, '题目来源版本已变化，请刷新后再试。');
          }
          for (const s of pending) {
            await lockedExec({
              learner: tx.learner, actor: 'learner', purpose: 'storage',
              type: setWorkspaceTeachingCommand,
              id: commandId(stableId('iqdb-question-source-teaching', questionId, s.id, requestId)),
              input: { id: s.id, expectedRev: s.rev, enabled: true, ...(s.intakeId ? { intakeId: s.intakeId } : {}) },
            });
          }
          const execute = (type: string, target: FactId, rev: Revision, enable?: boolean) => lockedExec({
            learner: tx.learner, actor: 'learner', purpose: 'storage', type,
            id: commandId(target === questionId && type === 'content.setQuestionTeaching'
              ? stableId('iqdb-question-teaching', questionId, requestId)
              : stableId('iqdb-shared-source-teaching', type, questionId, target, requestId)),
            input: { id: target, expectedRev: rev, ...(enable === undefined ? {} : { allowed: enable }) },
          });
          const refresh = async (target: FactId, rev: Revision) => {
            const receipt = await execute(refreshIntakeQuestionSourcesCommand, target, rev);
            return receipt.wrote.find(w => w.id === target)?.rev ?? rev;
          };
          let questionRev = question.ref.rev;
          if (shared) {
            const parent = shared.parent.ref;
            const parentRev = await refresh(parent.id, parent.rev);
            await execute('content.setQuestionTeaching', parent.id, parentRev, true);
            questionRev = await refresh(questionId, questionRev);
          }
          const receipt = await execute('content.setQuestionTeaching', questionId, questionRev, allowed);
          const rev = receipt.wrote.find(w => w.id === questionId)?.rev ?? questionRev;
          if (shared) {
            const edgeIds = await listIntakeQuestionEdgeIds(tx, [questionId, shared.parent.ref.id]);
            if (edgeIds.length) {
              for (const step of intakeGraphSteps) {
                await lockedExec({
                  learner: tx.learner, actor: 'learner', purpose: 'storage', type: syncIntakeQuestionGraphCommand,
                  id: commandId(stableId('iqdb-intake-graph', questionId, requestId, step)),
                  input: { id: questionId, expectedRev: rev, edgeIds, step },
                });
              }
            }
          }
          const sourceMaterialAuthorized = sources.every(s => s.teaching || pending.some(p => p.id === s.id));
          return {
            id: questionId, rev, teachingAuthorized: allowed,
            changed: receipt.wrote.length > 0 || questionRev !== expectedRev,
            sourceMaterialAuthorized,
          };
        }, cross);
      } catch (error) {
        const mapped = classifySetQuestionTeachingError(error, {
          notFound: isFactNotFound(error),
          deniedReason: isFactReadDenied(error) ? error.reason : undefined,
        });
        if (mapped) throw requestError(mapped.status, mapped.message);
        throw error;
      }
    },

    author: async (raw: Record<string, unknown>, signal?: AbortSignal) => {
      if (!exec) throw requestError(503, '当前服务不支持题库自主命题。');
      const requestId = clientRequest(raw.requestId);
      const mode = raw.mode;
      if (mode !== 'concept_gap' && mode !== 'mistake_variant') throw requestError(400, '出题模式无效。');
      const optId = (v: unknown, msg: string) => {
        if (v === undefined) return undefined;
        if (typeof v !== 'string') throw requestError(400, msg);
        try { return factId(v); } catch { throw requestError(400, msg); }
      };
      const conceptId = optId(raw.conceptId, '知识点标识无效。');
      const sourceQuestionId = optId(raw.sourceQuestionId, '原题标识无效。');
      const attemptId = optId(raw.attemptId, '作答标识无效。');
      const count = raw.count;
      if (count !== undefined && (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 3)) {
        throw requestError(400, '出题数量须为 1 到 3。');
      }
      const issuePaper = raw.issuePaper === true;
      const forceGenerate = raw.forceGenerate === true;
      const format = raw.format;
      if (format !== undefined && format !== 'text' && format !== 'interactive' && format !== 'auto') {
        throw requestError(400, '题型格式无效。');
      }

      type QAsset = Extract<ReturnType<typeof parseAsset>, { kind: 'question' }>;
      const issueAuthorPaper = async (title: string, items: { id: FactId; rev: number; asset: QAsset }[]) => {
        if (!issuePaper || !items.length) return {};
        const bankReady = items.filter(
          (i) => i.asset.blocks.some((b) => b.body.kind === 'interaction') || i.asset.assessment_contract !== undefined,
        );
        if (bankReady.length) {
          const issued = await host.lockedTx(async (tx) =>
            issueBank(tx, {
              requestId: stableId('iqdb-author-paper', requestId),
              questionRefs: items.map((i) => ({ id: i.id, rev: i.rev as Revision })),
              deletionWatermark: await deletionWatermark(tx),
            }),
          );
          return { paperId: issued.id, paperHref: `/papers/${encodeURIComponent(issued.id)}` };
        }
        if (!authoring?.savePaper) return {};
        const questions = await host.snapshot(tx => Promise.all(items.map(async i => {
          const sol = questionSolutionFields(i.asset);
          const rubric = sol.rubric || sol.answer
            ? [sol.answer && `参考答案：${sol.answer}`, sol.rubric].filter(Boolean).join('\n')
            : '请独立完成并核对解析。';
          const sharedMaterials = await resolveQuestionSharedMaterials(host.read(tx, purpose), i.asset);
          if (i.asset.blocks.some(block => block.body.kind === 'sharedMaterial') && !sharedMaterials.length)
            throw requestError(409, '组合题的共用题干暂不可读取。');
          return { kind: 'rubric' as const, prompt: questionPrompt(i.asset), rubric, ...(sharedMaterials.length ? { sharedMaterials } : {}) };
        })));
        const paper = await authoring.savePaper({
          requestId: stableId('iqdb-author-paper', requestId),
          materialId: null,
          title: title.slice(0, 120) || '针对性巩固练习',
          questions,
        });
        return { paperId: paper.id, paperHref: `/papers/${encodeURIComponent(paper.id)}` };
      };

      const resolution = (await resolveAuthorizedProvider({ task: 'authoring', loadProvider: authoring?.loadProvider }))!;
      const prepared = await host.snapshot(async tx => {
        const { snap, snapshots } = await loadAuthorizedRecordFlowSnapshot(tx, { purpose, maySend: resolution.maySend });
        const context = buildConceptAuthoringContext({
          mode,
          ...(conceptId ? { conceptId } : {}),
          ...(sourceQuestionId ? { sourceQuestionId } : {}),
          ...(attemptId ? { attemptId } : {}),
        }, snap);
        if (mode === 'mistake_variant' && !forceGenerate && context.sourceQuestion?.id) {
          const edges: { id: FactId; edge: ReturnType<typeof parseKnowledgeEdge> }[] = [];
          for (const s of snapshots.values()) {
            if (s.type === knowledgeEdgeType) {
              try { edges.push({ id: s.ref.id, edge: parseKnowledgeEdge(s.value) }); } catch { /* ignore invalid edge */ }
            }
          }
          const exposed = await loadExposedQuestionIds(tx);
          const sourceQ = factId(context.sourceQuestion.id);
          const poolQuestion = async (qId: string) => {
            const s = snapshots.get(qId);
            if (s?.type !== assetType) return false;
            const inspection = await inspectQuestion(tx, qId as FactId);
            if (!inspection || inspection.public.status !== 'release_ready') return false;
            try {
              const asset = parseAsset(s.value);
              return asset.kind === 'question' && Boolean(questionPrompt(asset).trim());
            } catch { return false; }
          };
          const hit = await findUnexposedVariantInPool({
            sourceQuestionId: sourceQ,
            edges,
            isExposed: async qId => exposed.has(qId) || !(await poolQuestion(qId)),
          });
          const cand = hit ? snapshots.get(hit.questionId) : undefined;
          const asset = cand?.type === assetType ? parseAsset(cand.value) : undefined;
          const interactive = asset?.kind === 'question' && asset.blocks.some(block => block.body.kind === 'interaction');
          const formatHit = format === 'text' ? !interactive : format !== 'interactive' || interactive;
          if (cand && asset?.kind === 'question' && questionPrompt(asset).trim() && formatHit) {
            return { kind: 'pool' as const, id: cand.ref.id, rev: cand.ref.rev, asset, topic: context.topic, interactive };
          }
        }
        if (!context.hasSufficientBasis) {
          throw requestError(404, '当前还没有足够的学习资料或原题记录作为出题依据。', 'no_sufficient_basis');
        }
        if (mode === 'mistake_variant' && !context.sourceQuestion?.prompt?.trim()) {
          throw requestError(400, '缺少原题题干，无法生成变式。', 'invalid_input');
        }
        const witnesses = authoringWitnesses(snapshots, [
          ...context.witnessFactIds,
          ...(context.concept ? [context.concept.id] : []),
          ...(context.sourceQuestion ? [context.sourceQuestion.id] : []),
          ...context.sourceSnippets.map(s => s.id),
          ...context.mistakes.map(m => m.attemptId),
        ]);
        return { kind: 'ai' as const, context, witnesses, snapshots };
      });

      if (prepared.kind === 'pool') {
        const prompt = questionPrompt(prepared.asset);
        const issued = issuePaper
          ? await host.lockedTx(async tx =>
              issueBank(tx, {
                requestId: stableId('iqdb-author-paper', requestId),
                questionRefs: [{ id: prepared.id, rev: prepared.rev as Revision }],
                deletionWatermark: await deletionWatermark(tx),
              }),
            )
          : undefined;
        const paper = issued ? { paperId: issued.id, paperHref: `/papers/${encodeURIComponent(issued.id)}` } : {};
        return {
          source: 'variant_pool' as const,
          questions: [{
            id: prepared.id, prompt,
            href: `/materials/records/${encodeURIComponent(prepared.id)}`,
            format: prepared.interactive ? 'interactive' : 'text',
          }],
          ...paper,
        };
      }

      const effectInput = {
        mode, ...(conceptId ? { conceptId } : {}), ...(sourceQuestionId ? { sourceQuestionId } : {}),
        ...(attemptId ? { attemptId } : {}), ...(count ? { count } : {}), ...(format ? { format } : {}),
        ...(issuePaper ? { issuePaper } : {}), provider: resolution.provider.model,
      };
      const authored = await runConfirmedEndpointEffect(db, {
        scope: 'iqdb-author', requestId, input: effectInput as Json, facts: prepared.snapshots, maySend: resolution.maySend, purpose, signal,
        missing: () => new Error('出题模型未给出确定回执。'),
      }, providerEffectId => authorFn(prepared.context, {
        mode, ...(count !== undefined ? { count } : {}), ...(format === undefined ? {} : { format }),
        provider: resolution.provider, requestId: providerEffectId, verify: true,
        ...(signal ? { signal } : {}), ...(authoring?.pythonVerifier ? { pythonVerifier: authoring.pythonVerifier } : {}),
      }));

      const examSpec = raw.examSpec !== undefined ? parseExamSpecProfile(raw.examSpec) : authoring?.examSpec;
      const groundedPassageText = typeof raw.groundedPassageText === 'string' && raw.groundedPassageText.trim()
        ? raw.groundedPassageText
        : authoring?.groundedPassageText;
      const { context, witnesses, snapshots } = prepared;
      if (groundedPassageText) {
        for (const q of authored.questions) {
          const check = verifyVerbatimGrounding(q.prompt, groundedPassageText);
          if (!check.grounded && raw.requireVerbatim === true) {
            throw requestError(422, '生成的阅读题干包含未落在权威原文中的句子，已拒绝入库。', 'ungrounded_passage');
          }
        }
      }
      const drafts = authored.questions.map(q => ({
        ...q,
        sourceIds: q.sourceIds.filter(sId => {
          const t = snapshots.get(sId)?.type;
          return Boolean(t && !NON_BASIS_SOURCES.has(t));
        }),
      }));
      const conceptIds = [...new Set([...(context.concept ? [context.concept.id] : []), ...(context.sourceQuestion?.conceptIds ?? [])])];
      const mistakeWitnessId = context.sourceQuestion?.attemptId ?? context.mistakes[0]?.attemptId;
      const built = await buildAuthoredQuestionCommands({
        learner: host.scope.learner,
        requestId, mode, drafts, witnesses, conceptIds,
        ...(context.sourceQuestion ? { sourceQuestionId: context.sourceQuestion.id } : {}),
        ...(mistakeWitnessId ? { mistakeWitnessId } : {}),
        existingQuestionPrompts: context.existingQuestionPrompts,
        purpose,
      }).catch(rethrowEndpointError);
      const verifiedIds = new Set(built.questions.filter(q => authored.questions[q.draftIndex]?.verification?.status === 'verified').map(q => q.id));
      const savedAssets: { id: FactId; rev: number; asset: QAsset }[] = [];
      for (const cmd of built.commands) {
        const receipt = await exec({
          actor: 'companion', purpose, type: cmd.type,
          id: commandId(stableId('iqdb-author', requestId, cmd.key)),
          input: cmd.input,
        });
        if (cmd.type === 'content.saveQuestion' && verifiedIds.has(factId(String(cmd.input.id)))) {
          const qId = factId(String(cmd.input.id));
          const rev = receipt.wrote.find(w => w.id === qId)?.rev ?? 1;
          savedAssets.push({ id: qId, rev, asset: parseAsset(cmd.input.asset) as QAsset });
        }
      }
      const paper = await issueAuthorPaper(context.topic ? `${context.topic}巩固练习` : '针对性巩固练习', savedAssets);
      return {
        source: 'ai_authored' as const,
        ...(examSpec ? { examSpec: { region: examSpec.region, examType: examSpec.examType, subject: examSpec.subject, status: examSpec.status } } : {}),
        questions: built.questions.map(({ draftIndex, ...q }) => {
          const matched = authored.questions[draftIndex];
          const verification = matched?.verification;
          return {
            ...q,
            href: `/materials/records/${encodeURIComponent(q.id)}`,
            ...(matched?.format ? { format: matched.format } : {}),
            ...(verification ? { verification } : {}),
          };
        }),
        ...paper,
      };
    },
  };
}
