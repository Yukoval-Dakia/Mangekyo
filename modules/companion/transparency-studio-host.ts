import {
  createCommandReadContext, factId, isFactUnavailable, parseManifest, readable, revalidateManifest, manifestFactInputs,
  type BusWitness, type FactSnapshot, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel';
import { mapConceptForecastInputs, readConceptAttemptEvidence } from '@mangekyo/module-activity/facts/concept-evidence';
import { studyTurn } from '@mangekyo/module-activity/facts/values';
import { composeKnowledgeGraphResponse, openPendingTextbookProposal, readAuthorizedKnowledgeGraph } from '@mangekyo/module-content/facts/knowledge-graph-overview';
import { extractProbabilisticForecastInputs } from '@mangekyo/module-learner/facts/diagnosis-slice';
import { extractConceptForecastSignals, projectBatchConceptMastery, projectCalibrationSummary, type CalibrationInputRecord } from '@mangekyo/module-learner/facts/knowledge-mastery';
import { projectMetacognitivePatterns } from '@mangekyo/module-plan/facts/metacognitive-patterns';
import { projectRetentionHandoff, readAiActivity } from './ai-activity.ts';
import type { MemoryNetworkView } from './memory-network.ts';
import { openObjectiveCitations } from './belief-studio-host.ts';
import { authorizeResearchTodoSpec, readActiveMisconceptionConceptIds, readMemoryOverview } from './memory-overview.ts';
import { researchPurpose } from './research.ts';
import { gatherWeaknessOverview } from './weakness-overview.ts';

type AnyFn = (...args: any[]) => any;
type Check = (fact: FactSnapshot) => Promise<void>;

export type TransparencyHostPorts = {
  readonly teachingPurpose: string;
  readonly slotType: string;
  readonly hasRemoteNotion: () => boolean;
  readonly createNotionReader: (tx: ReadTransaction, options: Record<string, unknown>) => any;
  readonly verifyNotionFact: AnyFn;
  readonly savedNotionWitnesses: (tx: ReadTransaction, inputs: any) => Promise<readonly {id: string; rev: number; epoch: string}[]>;
  readonly openHypothesisObject: AnyFn;
  readonly createKnowledgeGraphAccess: AnyFn;
  readonly readAuthorizedRetention: AnyFn;
  readonly claimUndoToken: (command: string, id: string) => string;
  readonly readCurrentQuestionVerification: AnyFn;
  readonly readFactsClock: (tx: ReadTransaction) => Promise<Tick>;
  readonly readWorkbookAssessment: AnyFn;
  readonly loadAuthorizedRecordFlowSnapshot: AnyFn;
  readonly openUnderstandingCitations: AnyFn;
  readonly projectArtifactMountTrace: unknown;
  readonly readWorksheetById: AnyFn;
  readonly researchReader: (tx: ReadTransaction) => {fact(id: unknown, options: {mode: 'following'}): Promise<FactSnapshot>};
  readonly effectBudgetUsage: (tx: ReadTransaction) => Promise<{ readonly settled: bigint; readonly held: bigint }>;
  readonly readAndFreezeExamScoreForecast: (...args: any[]) => unknown;
  readonly projectGraphMastery: (...args: any[]) => Promise<{mastery: any}>;
  readonly withCapturedPaperReview: (...args: any[]) => Promise<any>;
  readonly readActiveNotionSelectionSummary: (tx: ReadTransaction, read: unknown, open: (id: any) => Promise<FactSnapshot | null | undefined>, selectionId: string) => Promise<{ readonly title: string; readonly summary: string; readonly sourceCount: number } | undefined>;
  readonly snapshotFactReaders: (tx: ReadTransaction) => (use: string, maySend: (fact: FactSnapshot) => boolean) => any;
};

export type TransparencyHostWiring = {
  readonly settingsId: any;
  readonly pulseHost?: {python: unknown} | undefined;
  readonly readScope: <T>(run: (tx: ReadTransaction, check: Check) => Promise<T>) => Promise<T>;
  readonly examScope: <T>(run: (tx: ReadTransaction, check: Check) => Promise<T>) => Promise<T>;
  readonly readNetwork: (input: Record<string, unknown>) => Promise<MemoryNetworkView>;
  readonly gardening?: ((tx: ReadTransaction, check: Check) => Promise<unknown>) | undefined;
};

export function createTransparencyHost(ports: TransparencyHostPorts, wiring: TransparencyHostWiring) {
  const { settingsId, pulseHost, readScope, readNetwork } = wiring;
  const gatedReader = (tx: ReadTransaction, readers: ReturnType<TransparencyHostPorts['snapshotFactReaders']>, use: string, check: Check) =>
    ports.createNotionReader(tx, { purpose: use, check, remoteOnly: true, base: readers(use, () => true) });
  const notionCheck = (tx: ReadTransaction, use: string, check: Check) => async (fact: FactSnapshot) =>
    Boolean(await readable(() => ports.verifyNotionFact(tx, fact, use, check, true)));
  const hypothesisCheck = (check: Check): Check => async fact => { if (ports.hasRemoteNotion()) await check(fact); };
  const hypothesisReaders = (tx: ReadTransaction, check: Check) => ({
    openHypothesisObject: (data: unknown) => ports.openHypothesisObject(tx, data, () => true, hypothesisCheck(check)),
    openObjectiveCitations: (refs: Parameters<typeof openObjectiveCitations>[1]) => openObjectiveCitations(tx, refs, ports.teachingPurpose, () => true),
  });
  const graphAccess = (tx: ReadTransaction, read: ReturnType<typeof gatedReader>, use: string, check: Check) =>
    ports.createKnowledgeGraphAccess(tx, read, use, check, read.preloadFollowing);
  const readRetention = (tx: ReadTransaction, check: Check, callerPurpose = ports.teachingPurpose) =>
    ports.readAuthorizedRetention(tx, { callerPurpose, maySend: () => true }, notionCheck(tx, callerPurpose, check));

  async function readMasterySnapshot(tx: ReadTransaction, use: string, check: Check, asOf: string, retentionUse = ports.teachingPurpose) {
    const readers = ports.snapshotFactReaders(tx), read = gatedReader(tx, readers, use, check), readCtx = { ...createCommandReadContext(tx, use), fact: read.fact };
    const graph = await readAuthorizedKnowledgeGraph(tx, graphAccess(tx, read, use, check));
    const misconceptions = await readActiveMisconceptionConceptIds(tx, { readStorage: read, isUnavailable: isFactUnavailable, ...hypothesisReaders(tx, check) });
    const { attempts, incompleteConceptIds } = await readConceptAttemptEvidence(tx, readCtx, graph.questionConceptLinks, isFactUnavailable);
    const retention = await readRetention(tx, check, retentionUse);
    const conceptIds = graph.nodes.map(node => node.id);
    let mastery;
    if (pulseHost) {
      const reopen = async (refs: readonly BusWitness[]) => {
        const opened: BusWitness[] = [];
        for (const ref of refs) {
          try {
            const fact = await read.reopen(ref);
            if (fact.ref.id === ref.id && fact.ref.rev === ref.rev && fact.accessEpoch === ref.accessEpoch &&
                (!ref.type || fact.type === ref.type)) opened.push(ref);
          } catch {}
        }
        return opened;
      };
      const clock = await ports.readFactsClock(tx);
      mastery = (await ports.projectGraphMastery({ tx, links: graph.questionConceptLinks, read, python: pulseHost.python, reopen, isUnavailable: isFactUnavailable,
        scope: { learner: tx.learner, purpose: use, recipientId: tx.learner, asOf, clockWatermark: clock }, concepts: conceptIds, activeMisconceptionConceptIds: misconceptions })).mastery;
    } else {
      const { rows, conceptsByQuestion } = mapConceptForecastInputs(extractProbabilisticForecastInputs(retention.forecasts as never) as never, graph.questionConceptLinks);
      mastery = projectBatchConceptMastery({ asOf, conceptIds, attempts, forecasts: extractConceptForecastSignals(rows, new Set(conceptIds), conceptsByQuestion), incompleteConceptIds, activeMisconceptionConceptIds: misconceptions });
    }
    return { readers, read, readCtx, graph, attempts, retention, mastery: await ports.withCapturedPaperReview(tx, { ...readCtx, slot: ports.readCurrentQuestionVerification(tx) }, use, graph.questionConceptLinks, mastery) };
  }

  return {
    masterySnapshot: (tx: ReadTransaction, check: Check, asOf: string) => readMasterySnapshot(tx, 'storage', check, asOf, 'storage'),
    examForecast: () => ports.readAndFreezeExamScoreForecast(wiring.examScope,
      (tx: ReadTransaction, check: Check, asOf: string) => readMasterySnapshot(tx, 'storage', check, asOf, 'storage')),
    knowledgeGraph(query: {get(name: string): string | null} | undefined, invalidPurpose: (requested: string) => never) {
      const requested = query?.get('purpose');
      if (requested && requested !== 'storage' && requested !== ports.teachingPurpose) invalidPurpose(requested);
      return readScope(async (tx, check) => {
        const asOf = new Date().toISOString(), { graph, mastery } = await readMasterySnapshot(tx, requested ?? 'storage', check, asOf);
        return composeKnowledgeGraphResponse(asOf, graph, mastery);
      });
    },
    memoryOverview: () => readScope(async (tx, check) => {
      const asOf = new Date().toISOString(), { readers, read: readStorage, readCtx: storageCtx, graph, attempts, retention, mastery } = await readMasterySnapshot(tx, 'storage', check, asOf);
      const weaknessSummary = await gatherWeaknessOverview(tx, {
        asOf, read: storageCtx, attemptEvidence: attempts, nodes: graph.nodes, links: graph.questionConceptLinks, mastery, isUnavailable: isFactUnavailable,
        formalFor: async (paper, ref) => { const view = await ports.readWorkbookAssessment(tx, paper.assessmentRelease!, ref, { purpose: 'storage' }); return 'result' in view ? view.result : undefined; },
      });
      const overview = await readMemoryOverview(tx, asOf, {
        readStorage, readTeaching: gatedReader(tx, readers, ports.teachingPurpose, check), isUnavailable: isFactUnavailable, undoTokenFor: ports.claimUndoToken as never,
        ...hypothesisReaders(tx, check), openUnderstandingCitations: refs => ports.openUnderstandingCitations(tx, refs, 'storage'),
        checkObjectScopeFact: notionCheck(tx, 'storage', check),
        isRevocableCompanionTurn: fact => fact.type === 'activity.studyTurn' && !fact.purpose.includes('all') && studyTurn(fact.value).caseId === 'companion',
        readCalibration: async () => projectCalibrationSummary(retention.reconciliations.flatMap(({ view }: any) => view.kind === 'reconciliation' ? [view as CalibrationInputRecord] : [])),
      });
      const { snap } = await ports.loadAuthorizedRecordFlowSnapshot(tx,
        { purpose: 'storage', include: async (_: unknown, fact: FactSnapshot) => notionCheck(tx, 'storage', check)(fact) });
      const memoryNetwork = await readNetwork({ tx, snap, mastery,
        weaknessConceptIds: weaknessSummary.priorityConcepts.map(item => item.conceptId),
        overview, mayReadForTeaching: async (id: string) => Boolean(await readable(() => readers(ports.teachingPurpose, () => true).fact(factId(id), { mode: 'following' }))) });
      return { ...overview, weaknessSummary, ...projectMetacognitivePatterns({ snap, asOfAt: asOf }), memoryNetwork,
        ...(wiring.gardening ? { gardening: await wiring.gardening(tx, check) } : {}) };
    }),
    aiActivity: () => readScope(async (tx, check) => {
      const asOf = new Date().toISOString(), readers = ports.snapshotFactReaders(tx), readResearch = ports.researchReader(tx);
      const readStorage = gatedReader(tx, readers, 'storage', check), readTeaching = gatedReader(tx, readers, ports.teachingPurpose, check);
      return readAiActivity(tx, asOf, {
        feedbackSlotType: ports.slotType, readStorage, readTeaching, isUnavailable: isFactUnavailable,
        readBankQuestion: { ...createCommandReadContext(tx, ports.teachingPurpose), fact: readTeaching.fact as never, slot: ports.readCurrentQuestionVerification(tx) },
        authorizeTodo: rawSpec => authorizeResearchTodoSpec(rawSpec, { settingsId, readResearch: readResearch as never, isUnavailable: isFactUnavailable, verifyFact: notionCheck(tx, researchPurpose, check) }),
        projectTrace: ports.projectArtifactMountTrace as never,
        async validateTurnManifest(rawManifest: unknown) {
          const manifest = await readable(async () => parseManifest(rawManifest)).catch(() => undefined);
          if (!manifest || (await revalidateManifest(tx, manifest, ports.teachingPurpose)).kind !== 'valid') return undefined;
          for (const w of await ports.savedNotionWitnesses(tx, manifest.inputs)) {
            const f = await readable(() => readTeaching.fact(factId(w.id), { mode: 'pinned', rev: w.rev as Revision }));
            if (!f || (f as FactSnapshot).accessEpoch !== w.epoch) return undefined;
          }
          return (await manifestFactInputs(tx, manifest.inputs)).map(input => input.id);
        },
        async openResearchWorksheet(id: string) {
          const opened = await ports.readWorksheetById(tx, id);
          return opened ? { title: opened.worksheet.title, summary: opened.worksheet.steps[0] ?? '后台教研复习单已就绪', basisCount: 1,
            href: opened.source ? `/api/papers/${opened.source.paperId}/attempts/${opened.worksheet.source.attemptId}/research` : null } : undefined;
        },
        readRetentionHandoffs: async () => { const { forecasts, reconciliations } = await readRetention(tx, check); return [...forecasts, ...reconciliations].map(({ view }) => projectRetentionHandoff(view)); },
        openNotionSelection: (selectionId: string) => ports.readActiveNotionSelectionSummary(tx, createCommandReadContext(tx, 'storage'), (id: any) => readable(() => readStorage.fact(id, { mode: 'following' })), selectionId),
        readBudgetUsage: () => ports.effectBudgetUsage(tx),
        readGraphProposals: async () => (await readAuthorizedKnowledgeGraph(tx, graphAccess(tx, readStorage, 'storage', check))).pendingProposals,
        openTextbookProposal: (_proposalId: string, input: unknown) => openPendingTextbookProposal(readStorage, input, isFactUnavailable),
      });
    }),
  };
}
