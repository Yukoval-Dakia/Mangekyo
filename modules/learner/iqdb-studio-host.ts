import type { AuthoringWitnessInput } from '@mangekyo/module-content/facts/textbook-authoring';
import {
  listStoredQuestionIds,
  commandId,
  createCommandReadContext,
  factId,
  isFactNotFound,
  isFactReadDenied,
  listCompletedEffects,
  stableId,
  type CommandId,
  type CommandReceipt,
  type DbTransaction,
  type FactId,
  type FactSnapshot,
  type Json,
  type ReadContext,
  type ReadTransaction,
  type Revision,
} from '@mangekyo/kernel';
import { foldArchetypeClusters } from '@mangekyo/module-content/facts/archetype-folding';
import { assetType, parseAsset, questionPrompt, questionSolutionFields, resolveQuestionSharedMaterials } from '@mangekyo/module-content/facts/asset-contract';
import { intakeSharedParentSources, refreshIntakeQuestionSourcesCommand } from '@mangekyo/module-content/facts/intake-question-bank';
import { intakeGraphSteps, listIntakeQuestionEdgeIds, syncIntakeQuestionGraphCommand } from '@mangekyo/module-content/facts/intake-question-graph';
import { knowledgeEdgeType, parseKnowledgeEdge } from '@mangekyo/module-content/facts/knowledge-edge';
import { classifySetQuestionTeachingError, parseQuestionMetaDraft, parseSetQuestionTeachingInput, questionMetaDraftId } from '@mangekyo/module-content/facts/question-state';
import type { AuthoredQuestionDraftInput } from '@mangekyo/module-content/facts/question-authoring';
import { buildConceptAuthoringContext, type ConceptAuthoringContext } from './authoring-context.ts';
import { conceptLinksFromSnap, loadExposedQuestionIds, resolveProposalConceptIds, selectionEvidenceRows } from './iqdb-selection-host.ts';
import {
  buildSelectionEvidenceSlice,
  buildUnifiedExposureLocks,
  finalizeQuestionSelection,
  recallSelectionCandidates,
  sanitizeSelectionPlan,
  type QuestionSelectionPlan,
  type SelectionQuestionMeta,
} from './question-selection.ts';
import type { FlowGraphSnapshot } from './record-flow.ts';
import { widenedRevOr } from './widened-rev.ts';

const PROPOSAL_LABEL = 'iqdb-proposal';
const NON_BASIS_SOURCES = new Set([
  'activity.workbookAttempt',
  'activity.workbookPaper',
  'activity.retentionPosttestSubmission',
  'activity.recallSubmission',
]);

export type QuestionRefItem = { readonly id: FactId; readonly rev: Revision };
export type IssueBankCallback = (
  tx: DbTransaction,
  input: { requestId: string; questionRefs: readonly QuestionRefItem[]; deletionWatermark: string },
) => Promise<{ id: FactId }>;

export type IqdbStudioPorts<Inspected extends { public: { id: FactId; rev: Revision; status: string; title: string; prompt: string }; reviewed?: boolean; version: unknown }, ProposalInput extends { requestId: string; questionRefs: readonly QuestionRefItem[]; excludeQuestionIds?: readonly string[]; durationMinutes?: number | null }> = {
  readonly purpose: 'teaching';
  readonly verificationConfigured: boolean;
  readonly setWorkspaceTeachingCommand: string;
  readonly materialType: string;
  readonly intakeFactType: string;
  readonly hasTeachingModules: boolean;
  readonly hasActivityAndCapture: boolean;
  readonly makeError: (status: number, message: string, code?: string) => Error;
  readonly parseClientRequest: (value: unknown) => string;
  readonly validated: <T>(parse: () => T) => T;
  readonly parseProposal: (raw: Record<string, unknown>) => ProposalInput;
  readonly parsePaper: (raw: Record<string, unknown>) => { requestId: string; sourceRef?: QuestionRefItem; proposalId?: string };
  readonly selectBankQuestions: (input: ProposalInput, questions: readonly (Inspected['public'] & { teachingAuthorized: boolean })[]) => readonly QuestionRefItem[];
  readonly bankProposalView: (input: ProposalInput, proposalId: string, requested: readonly QuestionRefItem[], selected: readonly Inspected[]) => Record<string, unknown>;
  readonly recordedReferences: (saved: string) => readonly QuestionRefItem[];
  readonly questionSourceMaterialIds: (question: FactSnapshot, metadata: FactSnapshot) => Iterable<FactId>;
  readonly intakeIdFor: (materialId: FactId) => FactId;
  readonly inspectQuestion: (tx: ReadTransaction, id: FactId, pinned?: Revision) => Promise<Inspected | undefined>;
  readonly storedQuestionView: (tx: ReadTransaction, opts: { id: FactId; purposes: readonly string[]; teachingOnly: boolean; teachingPurpose: string }) => Promise<{ view: Omit<Inspected, "reviewed"> & { reviewed?: boolean }; teachingAuthorized: boolean } | undefined>;
  readonly enqueueVerification: (tx: DbTransaction, version: unknown) => Promise<void>;
  readonly foldingInputs: (snapshots: ReadonlyMap<string, FactSnapshot>) => Omit<Parameters<typeof foldArchetypeClusters>[0], 'requiredPurpose'>;
  readonly resolveEntity: Parameters<typeof resolveProposalConceptIds>[2];
  readonly readAttemptEvidence: (
    tx: ReadTransaction,
    read: ReadContext,
    links: ReturnType<typeof conceptLinksFromSnap>,
    unavail: (e: unknown) => boolean,
  ) => Promise<{ attempts: readonly { basisRefs: readonly { id: string; type: string }[]; questionId: FactId; questionRev: Revision }[] }>;
  readonly findUnexposedVariant: (opts: {
    sourceQuestionId: FactId;
    edges: readonly { id: FactId; edge: ReturnType<typeof parseKnowledgeEdge> }[];
    isExposed: (id: string) => Promise<boolean>;
  }) => Promise<{ questionId: string } | undefined>;
  readonly deriveInfoGain?: (slice: unknown) => Promise<Parameters<typeof finalizeQuestionSelection>[0]['infoGain']>;
  readonly recordProposalReceipt: (proposalId: string, input: Json, compute: () => Promise<string>, watermark: string) => Promise<string>;
  readonly assertWatermark: (tx: ReadTransaction, watermark: string) => Promise<void>;
  readonly readWatermark: (tx: ReadTransaction) => Promise<string>;
  readonly loadFlow: (tx: ReadTransaction, opts: { purpose: string; maySend?: (fact: FactSnapshot) => boolean }) => Promise<{ snap: FlowGraphSnapshot; snapshots: ReadonlyMap<string, FactSnapshot> }>;
  readonly authoringWitnesses: (snapshots: ReadonlyMap<string, FactSnapshot>, ids: readonly string[]) => AuthoringWitnessInput[];
  readonly snapshot: <T>(run: (tx: ReadTransaction) => Promise<T>) => Promise<T>;
  readonly lockedTx: <T>(run: (tx: DbTransaction) => Promise<T>) => Promise<T>;
  readonly readStorage: (tx: ReadTransaction) => ReadContext;
  readonly readTeaching: (tx: ReadTransaction) => ReadContext;
  readonly readStorageOrNull: (tx: ReadTransaction, id: FactId) => Promise<FactSnapshot | undefined>;
  readonly lockedTeachingCommand: <T>(
    run: (tx: DbTransaction, exec: (req: { learner: FactSnapshot['ref']['learner']; actor: 'learner'; purpose: string; type: string; id: CommandId; input: Json }) => Promise<CommandReceipt>) => Promise<T>,
  ) => Promise<T>;
  readonly execAuthorCommand?: (req: { actor: 'companion'; purpose: string; type: string; id: CommandId; input: Json }) => Promise<CommandReceipt>;
  readonly issueBank: IssueBankCallback;
  readonly savePaper?: (input: Record<string, unknown>) => Promise<{ id: string }>;
  readonly runAuthorModelCall: (params: {
    requestId: string;
    mode: 'concept_gap' | 'mistake_variant';
    conceptId?: FactId;
    sourceQuestionId?: FactId;
    attemptId?: FactId;
    count?: number;
    format?: 'text' | 'interactive' | 'auto';
    issuePaper: boolean;
    signal?: AbortSignal;
    prepareWithMaySend: (maySend: (fact: FactSnapshot) => boolean) => Promise<
      | { kind: 'pool'; id: FactId; rev: number; asset: Extract<ReturnType<typeof parseAsset>, { kind: 'question' }>; topic?: string; interactive: boolean }
      | { kind: 'ai'; context: ConceptAuthoringContext; witnesses: AuthoringWitnessInput[]; snapshots: ReadonlyMap<string, FactSnapshot> }
    >;
  }) => Promise<
    | { kind: 'pool'; id: FactId; rev: number; asset: Extract<ReturnType<typeof parseAsset>, { kind: 'question' }>; interactive: boolean }
    | {
        kind: 'authored';
        context: ConceptAuthoringContext;
        witnesses: AuthoringWitnessInput[];
        snapshots: ReadonlyMap<string, FactSnapshot>;
        authored: { questions: readonly (AuthoredQuestionDraftInput & { readonly sourceIds: readonly string[] })[] };
      }
  >;
  readonly buildAuthoredCommands: (input: {
    requestId: string;
    mode: 'concept_gap' | 'mistake_variant';
    drafts: readonly AuthoredQuestionDraftInput[];
    witnesses: AuthoringWitnessInput[];
    conceptIds: readonly string[];
    sourceQuestionId?: string;
    mistakeWitnessId?: string;
    existingQuestionPrompts: readonly string[];
    purpose: 'teaching';
  }) => Promise<{ questions: readonly { id: FactId; prompt: string; draftIndex: number }[]; commands: readonly { key: string; type: string; input: Record<string, unknown> & Json }[] }>;
};

export function createIqdbStudioHost<
  Inspected extends { public: { id: FactId; rev: Revision; status: string; title: string; prompt: string }; reviewed?: boolean; version: unknown },
  ProposalInput extends { requestId: string; questionRefs: readonly QuestionRefItem[]; excludeQuestionIds?: readonly string[]; durationMinutes?: number | null },
>(ports: IqdbStudioPorts<Inspected, ProposalInput>) {
  async function listQuestions(tx: ReadTransaction, { teachingOnly = false }: { teachingOnly?: boolean } = {}) {
    const { rows } = await listStoredQuestionIds(tx, assetType, ports.purpose);
    const questions: (Inspected['public'] & { teachingAuthorized: boolean })[] = [];
    for (const { id, purpose: purposes } of rows) {
      const strict = purposes.includes('teaching') || purposes.includes('all') ? await ports.inspectQuestion(tx, id) : undefined;
      const opened = strict
        ? { view: strict, teachingAuthorized: true }
        : await ports.storedQuestionView(tx, { id, purposes, teachingOnly, teachingPurpose: ports.purpose });
      if (opened) questions.push({ ...opened.view.public, teachingAuthorized: opened.teachingAuthorized });
    }
    return questions;
  }

  return {
    questions: () =>
      ports.snapshot(async tx => {
        const questions = await listQuestions(tx);
        const { snapshots } = await ports.loadFlow(tx, { purpose: 'storage' });
        const archetypeFolding = foldArchetypeClusters({ ...ports.foldingInputs(snapshots), requiredPurpose: 'storage' });
        return { questions, archetypeFolding };
      }),

    proposals: async ({ deletionWatermark: _, ...raw }: Record<string, unknown>, watermark: string) => {
      const input = ports.validated(() => ports.parseProposal(raw));
      const proposalId = stableId(PROPOSAL_LABEL, input.requestId);
      let selectionPlan: ReturnType<typeof finalizeQuestionSelection> | undefined;
      let selectedRefs = input.questionRefs;

      if (!input.questionRefs.length) {
        const prepared = await ports.snapshot(async tx => {
          await ports.assertWatermark(tx, watermark);
          const { snap } = await ports.loadFlow(tx, { purpose: ports.purpose });
          const questions = await listQuestions(tx, { teachingOnly: true });
          const authQ = new Map<string, number>(questions.map(q => [q.id, q.rev]));
          const authorizedSnap: FlowGraphSnapshot = {
            ...snap,
            factsById: new Map(
              [...snap.factsById].filter(([id, f]) => !(f.type === assetType && (f.data as { kind?: unknown } | null)?.kind === 'question' && !authQ.has(id))),
            ),
          };
          const metas = new Map<string, SelectionQuestionMeta>();
          const read = createCommandReadContext(tx, ports.purpose);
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
          const resolvedConceptIds = resolveProposalConceptIds(authorizedSnap, input as never, ports.resolveEntity, assetType);
          const selectionRequest = resolvedConceptIds.length ? { ...input, conceptIds: resolvedConceptIds } : input;
          const candidates = recallSelectionCandidates(selectionRequest as never, { snap: authorizedSnap, questions, questionMetas: metas });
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
          const attemptRows = await ports.readAttemptEvidence(tx, read, links, unavail);
          const vettedAttempts = [];
          for (const row of attemptRows.attempts) {
            const inline = row.basisRefs.some(b => b.id === row.questionId && (b.type === 'activity.workbookPaper' || b.type === 'activity.retentionPaper'));
            const qFact = inline ? undefined : authorizedSnap.factsById.get(row.questionId);
            if (inline || (qFact && (qFact.type !== assetType || (await authRev(row.questionId, row.questionRev))))) {
              vettedAttempts.push(row);
            }
          }
          const evidenceRows = selectionEvidenceRows(vettedAttempts as never, authorizedSnap);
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
            snap: authorizedSnap,
            candidates,
            exposureLocks,
            slice: slice.slice,
            keywordRefs: ports.selectBankQuestions(input, questions),
            selectionRequest,
          };
        });
        const hasReceipt = await ports
          .snapshot(tx => listCompletedEffects(tx, { ownerKind: 'session', ownerId: proposalId, label: PROPOSAL_LABEL }))
          .then(({ rows }) => rows.length > 0);
        const infoGain: Parameters<typeof finalizeQuestionSelection>[0]['infoGain'] = !hasReceipt && ports.deriveInfoGain
          ? await ports.deriveInfoGain(prepared.slice)
          : { kind: 'unavailable', reason: '未配置推导器。' };
        const livePlan = finalizeQuestionSelection({
          request: prepared.selectionRequest as never,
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

      const saved = await ports.recordProposalReceipt(
        proposalId,
        input as unknown as Json,
        async () => JSON.stringify({ ...input, questionRefs: selectedRefs, ...(selectionPlan ? { selectionPlan } : {}) }),
        watermark,
      );
      const persisted = JSON.parse(saved) as { selectionPlan?: QuestionSelectionPlan };
      return ports.lockedTx(async tx => {
        await ports.assertWatermark(tx, watermark);
        const requested = ports.recordedReferences(saved);
        const selected: Inspected[] = [];
        for (const ref of requested) {
          const opened = await ports.inspectQuestion(tx, ref.id, ref.rev);
          if (!opened) continue;
          if (ports.verificationConfigured && opened.public.status === 'needs_verification' && !opened.reviewed) {
            await ports.enqueueVerification(tx, opened.version);
          }
          selected.push(opened);
        }
        const view = ports.bankProposalView(input, proposalId, requested, selected);
        const plan = persisted.selectionPlan
          ? sanitizeSelectionPlan(
              persisted.selectionPlan,
              (await ports.loadFlow(tx, { purpose: ports.purpose })).snap,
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
      const input = ports.validated(() => ports.parsePaper(raw));
      return ports.lockedTx(async tx => {
        await ports.assertWatermark(tx, watermark);
        const refs = input.sourceRef
          ? [input.sourceRef]
          : await listCompletedEffects(tx, { ownerKind: 'session', ownerId: input.proposalId!, label: PROPOSAL_LABEL }).then(({ rows: [saved] }) => {
              if (!saved) throw ports.makeError(404, '找不到这份题库提案。');
              return ports.recordedReferences(saved.result as string);
            });
        if (!refs.length) throw ports.makeError(409, '请重新选择当前获准且已独立验收的固定题版。');
        return ports.issueBank(tx, { requestId: input.requestId, questionRefs: refs, deletionWatermark: watermark });
      });
    },

    setTeaching: async (id: string, raw: Record<string, unknown>) => {
      if (!ports.hasTeachingModules) throw ports.makeError(503, '当前服务不支持题库教学授权。');
      const { questionId, requestId, expectedRev, allowed, includeSourceMaterial } = ports.validated(() => parseSetQuestionTeachingInput(id, raw));
      try {
        return await ports.lockedTeachingCommand(async (tx, lockedExec) => {
          const read = ports.readStorage(tx);
          const question = await read.fact(questionId, { mode: 'following' });
          if (question.type !== assetType || question.ref.rev !== expectedRev) {
            throw ports.makeError(409, '题目基版已变化，请刷新后再试。');
          }
          const metadata = await read.fact(await questionMetaDraftId(question.ref), { mode: 'following' });
          const shared = allowed && includeSourceMaterial ? await intakeSharedParentSources(read, question) : undefined;
          const materialIds = new Set(ports.questionSourceMaterialIds(question, metadata));
          if (shared) materialIds.add(shared.material.ref.id);
          const sources = await Promise.all(
            [...materialIds].map(async materialId => {
              const material = await read.fact(materialId, { mode: 'following' });
              const intakeId = await ports.readStorageOrNull(tx, ports.intakeIdFor(materialId)).then(f => f?.ref.id);
              return {
                id: materialId,
                rev: material.ref.rev,
                ...(intakeId ? { intakeId } : {}),
                teaching: material.purpose.includes('teaching') || material.purpose.includes('all'),
              };
            }),
          );
          const pending = allowed && includeSourceMaterial ? sources.filter(s => !s.teaching) : [];
          if (pending.length && !ports.hasActivityAndCapture) {
            throw ports.makeError(409, '题目来源未授权教学用途，请先开放对应来源材料的教学权限。');
          }
          for (const s of pending) {
            const current = await ports.readStorage(tx).fact(s.id, { mode: 'following' });
            if (current.ref.rev !== s.rev) throw ports.makeError(409, '题目来源版本已变化，请刷新后再试。');
          }
          for (const s of pending) {
            await lockedExec({
              learner: tx.learner,
              actor: 'learner',
              purpose: 'storage',
              type: ports.setWorkspaceTeachingCommand,
              id: commandId(stableId('iqdb-question-source-teaching', questionId, s.id, requestId)),
              input: { id: s.id, expectedRev: s.rev, enabled: true, ...(s.intakeId ? { intakeId: s.intakeId } : {}) },
            });
          }
          const execute = (type: string, target: FactId, rev: Revision, enable?: boolean) => lockedExec({
            learner: tx.learner,
            actor: 'learner',
            purpose: 'storage',
            type,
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
              for (const step of intakeGraphSteps) await lockedExec({
                learner: tx.learner, actor: 'learner', purpose: 'storage', type: syncIntakeQuestionGraphCommand,
                id: commandId(stableId('iqdb-intake-graph', questionId, requestId, step)),
                input: { id: questionId, expectedRev: rev, edgeIds, step },
              });
            }
          }
          const sourceMaterialAuthorized = sources.every(s => s.teaching || pending.some(p => p.id === s.id));
          return {
            id: questionId,
            rev,
            teachingAuthorized: allowed,
            changed: receipt.wrote.length > 0 || questionRev !== expectedRev,
            sourceMaterialAuthorized,
          };
        });
      } catch (error) {
        const mapped = classifySetQuestionTeachingError(error, {
          notFound: isFactNotFound(error),
          deniedReason: isFactReadDenied(error) ? error.reason : undefined,
        });
        if (mapped) throw ports.makeError(mapped.status, mapped.message);
        throw error;
      }
    },

    author: async (raw: Record<string, unknown>, signal?: AbortSignal) => {
      if (!ports.execAuthorCommand) throw ports.makeError(503, '当前服务不支持题库自主命题。');
      const requestId = ports.parseClientRequest(raw.requestId);
      const mode = raw.mode;
      if (mode !== 'concept_gap' && mode !== 'mistake_variant') throw ports.makeError(400, '出题模式无效。');
      const optId = (v: unknown, msg: string) => {
        if (v === undefined) return undefined;
        if (typeof v !== 'string') throw ports.makeError(400, msg);
        try {
          return factId(v);
        } catch {
          throw ports.makeError(400, msg);
        }
      };
      const conceptId = optId(raw.conceptId, '知识点标识无效。');
      const sourceQuestionId = optId(raw.sourceQuestionId, '原题标识无效。');
      const attemptId = optId(raw.attemptId, '作答标识无效。');
      const count = raw.count;
      if (count !== undefined && (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 3)) {
        throw ports.makeError(400, '出题数量须为 1 到 3。');
      }
      const issuePaper = raw.issuePaper === true;
      const forceGenerate = raw.forceGenerate === true;
      const format = raw.format;
      if (format !== undefined && format !== 'text' && format !== 'interactive' && format !== 'auto') {
        throw ports.makeError(400, '题型格式无效。');
      }

      type QAsset = Extract<ReturnType<typeof parseAsset>, { kind: 'question' }>;
      const issueAuthorPaper = async (title: string, items: { id: FactId; rev: number; asset: QAsset }[]) => {
        const plain = items.filter(i => !i.asset.blocks.some(b => b.body.kind === 'interaction') && i.asset.assessment_contract === undefined);
        if (!issuePaper || !ports.savePaper || !plain.length) return {};
        const questions = await ports.snapshot(tx => Promise.all(plain.map(async i => {
          const sol = questionSolutionFields(i.asset);
          const rubric = sol.rubric || sol.answer
            ? [sol.answer && `参考答案：${sol.answer}`, sol.rubric].filter(Boolean).join('\n')
            : '请独立完成并核对解析。';
          const sharedMaterials = await resolveQuestionSharedMaterials(ports.readTeaching(tx), i.asset);
          if (i.asset.blocks.some(block => block.body.kind === 'sharedMaterial') && !sharedMaterials.length)
            throw ports.makeError(409, '组合题的共用题干暂不可读取。');
          return { kind: 'rubric' as const, prompt: questionPrompt(i.asset), rubric, ...(sharedMaterials.length ? { sharedMaterials } : {}) };
        })));
        const paper = await ports.savePaper({
          requestId: stableId('iqdb-author-paper', requestId),
          materialId: null,
          title: title.slice(0, 120) || '针对性巩固练习',
          questions,
        });
        return { paperId: paper.id, paperHref: `/papers/${encodeURIComponent(paper.id)}` };
      };

      const callResult = await ports.runAuthorModelCall({
        requestId,
        mode,
        ...(conceptId ? { conceptId } : {}),
        ...(sourceQuestionId ? { sourceQuestionId } : {}),
        ...(attemptId ? { attemptId } : {}),
        ...(count !== undefined ? { count } : {}),
        ...(format !== undefined ? { format } : {}),
        issuePaper,
        ...(signal ? { signal } : {}),
        prepareWithMaySend: maySend =>
          ports.snapshot(async tx => {
            const { snap, snapshots } = await ports.loadFlow(tx, { purpose: ports.purpose, maySend });
            const context = buildConceptAuthoringContext(
              {
                mode,
                ...(conceptId ? { conceptId } : {}),
                ...(sourceQuestionId ? { sourceQuestionId } : {}),
                ...(attemptId ? { attemptId } : {}),
              },
              snap,
            );
            if (mode === 'mistake_variant' && !forceGenerate && context.sourceQuestion?.id) {
              const edges: { id: FactId; edge: ReturnType<typeof parseKnowledgeEdge> }[] = [];
              for (const s of snapshots.values()) {
                if (s.type === knowledgeEdgeType) {
                  try {
                    edges.push({ id: s.ref.id, edge: parseKnowledgeEdge(s.value) });
                  } catch { /* ignore invalid edge */ }
                }
              }
              const exposed = await loadExposedQuestionIds(tx);
              const sourceQ = factId(context.sourceQuestion.id);
              const poolQuestion = async (qId: string) => {
                const s = snapshots.get(qId);
                if (s?.type !== assetType) return false;
                const inspection = await ports.inspectQuestion(tx, qId as FactId);
                if (!inspection || inspection.public.status !== 'release_ready') return false;
                try {
                  const asset = parseAsset(s.value);
                  return asset.kind === 'question' && Boolean(questionPrompt(asset).trim());
                } catch {
                  return false;
                }
              };
              const hit = await ports.findUnexposedVariant({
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
              throw ports.makeError(404, '当前还没有足够的学习资料或原题记录作为出题依据。', 'no_sufficient_basis');
            }
            if (mode === 'mistake_variant' && !context.sourceQuestion?.prompt?.trim()) {
              throw ports.makeError(400, '缺少原题题干，无法生成变式。', 'invalid_input');
            }
            const witnesses = ports.authoringWitnesses(snapshots, [
              ...context.witnessFactIds,
              ...(context.concept ? [context.concept.id] : []),
              ...(context.sourceQuestion ? [context.sourceQuestion.id] : []),
              ...context.sourceSnippets.map(s => s.id),
              ...context.mistakes.map(m => m.attemptId),
            ]);
            return { kind: 'ai' as const, context, witnesses, snapshots };
          }),
      });

      if (callResult.kind === 'pool') {
        const prompt = questionPrompt(callResult.asset);
        const issued = issuePaper
          ? await ports.lockedTx(async tx =>
              ports.issueBank(tx, {
                requestId: stableId('iqdb-author-paper', requestId),
                questionRefs: [{ id: callResult.id, rev: callResult.rev as Revision }],
                deletionWatermark: await ports.readWatermark(tx),
              }),
            )
          : undefined;
        const paper = issued ? { paperId: issued.id, paperHref: `/papers/${encodeURIComponent(issued.id)}` } : {};
        return {
          source: 'variant_pool' as const,
          questions: [
            {
              id: callResult.id,
              prompt,
              href: `/materials/records/${encodeURIComponent(callResult.id)}`,
              format: callResult.interactive ? 'interactive' : 'text',
            },
          ],
          ...paper,
        };
      }

      const { context, witnesses, snapshots, authored } = callResult;
      const drafts = authored.questions.map(q => ({
        ...q,
        sourceIds: q.sourceIds.filter(sId => {
          const t = snapshots.get(sId)?.type;
          return Boolean(t && !NON_BASIS_SOURCES.has(t));
        }),
      }));
      const conceptIds = [...new Set([...(context.concept ? [context.concept.id] : []), ...(context.sourceQuestion?.conceptIds ?? [])])];
      const mistakeWitnessId = context.sourceQuestion?.attemptId ?? context.mistakes[0]?.attemptId;
      const built = await ports.buildAuthoredCommands({
        requestId,
        mode,
        drafts,
        witnesses,
        conceptIds,
        ...(context.sourceQuestion ? { sourceQuestionId: context.sourceQuestion.id } : {}),
        ...(mistakeWitnessId ? { mistakeWitnessId } : {}),
        existingQuestionPrompts: context.existingQuestionPrompts,
        purpose: ports.purpose,
      });
      const verifiedIds = new Set(built.questions.filter(q => authored.questions[q.draftIndex]?.verification?.status === 'verified').map(q => q.id));
      const savedAssets: { id: FactId; rev: number; asset: QAsset }[] = [];
      for (const cmd of built.commands) {
        const receipt = await ports.execAuthorCommand({
          actor: 'companion',
          purpose: ports.purpose,
          type: cmd.type,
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
