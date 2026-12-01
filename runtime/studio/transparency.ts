import { readAndFreezeExamScoreForecast } from '../../modules/plan/exam-score-forecast-host.ts';
import { projectArtifactMountTrace } from '../../executors/teaching/artifact-trace.ts';
import { effectBudgetUsage } from '../../kernel/src/work/effects.ts';
import { projectGraphMastery, withCapturedPaperReview } from '../../modules/activity/graph-mastery-evidence.ts';
import { readActiveNotionSelectionSummary } from '../../modules/capture/notion-source.ts';
import { snapshotFactReaders } from '../../kernel/src/host-api.ts';
import type { Db, FactSnapshot, LearnerId, ReadTransaction, Tick } from '../../kernel/src/host-api.ts';
import { createTransparencyHost } from '../../modules/companion/transparency-studio-host.ts';
import { openHypothesisObject } from './hypothesis-object.ts';
import { purpose as teachingPurpose, slotType, stableId, studioLearner } from './identity.ts';
import { factId } from '../../kernel/src/host-api.ts';
import { readCurrentQuestionVerification } from './iqdb-verification.ts';
import { createKnowledgeGraphAccess } from './knowledge-graph.ts';
import { readAuthorizedRetention } from './learner-radar.ts';
import { claimUndoToken } from './memory-claims.ts';
import { createNotionReader, hasRemoteNotion, notionReadScope, savedNotionWitnesses, verifyNotionFact, type CheckNotionRead } from './notion.ts';
import { loadAuthorizedRecordFlowSnapshot } from './record-flow.ts';
import { readWorksheetById, researchReader } from './research-sources.ts';
import { openUnderstandingCitations } from './research-understanding.ts';
import { openMemoryNetwork } from './memory-network.ts';
import { RequestError } from './sessions.ts';
import type { TextbookPulseHost } from './textbook-pulse.ts';
import { readWorkbookAssessment } from './workbook-assessment.ts';

export function openTransparency(db: Db, pulseHost?: TextbookPulseHost, learner: LearnerId = studioLearner,
  extras?: { readonly gardening?: (tx: ReadTransaction, check: CheckNotionRead) => Promise<unknown> }) {
  const networkHost = openMemoryNetwork(db);
  const settingsId = factId(stableId('research-settings', learner));
  const readScope = <T>(run: (tx: ReadTransaction, check: CheckNotionRead) => Promise<T>) => notionReadScope(db, learner, { readOnly: true }).read(run);
  const readFactsClock = async (tx: ReadTransaction) =>
    ((await tx.query<{ clock: string | null }>('SELECT max(changed_tick)::text AS clock FROM facts WHERE learner_id=$1', [tx.learner])).rows[0]?.clock ?? '0') as Tick;
  const invalidPurpose = (): never => { throw new RequestError(400, '图谱读取用途无效。'); };
  const host = createTransparencyHost({
    teachingPurpose, slotType, hasRemoteNotion,
    createNotionReader: createNotionReader as never, verifyNotionFact: verifyNotionFact as never,
    savedNotionWitnesses: savedNotionWitnesses as never, openHypothesisObject,
    createKnowledgeGraphAccess, readAuthorizedRetention, claimUndoToken, readCurrentQuestionVerification,
    readFactsClock, readWorkbookAssessment, loadAuthorizedRecordFlowSnapshot, openUnderstandingCitations,
    projectArtifactMountTrace, readWorksheetById: readWorksheetById as never, researchReader: researchReader as never,
    effectBudgetUsage, readAndFreezeExamScoreForecast, snapshotFactReaders: snapshotFactReaders as never,
    projectGraphMastery: projectGraphMastery as never, withCapturedPaperReview: withCapturedPaperReview as never,
    readActiveNotionSelectionSummary: readActiveNotionSelectionSummary as never,
  }, {
    settingsId, pulseHost, readScope, gardening: extras?.gardening,
    examScope: notionReadScope(db, learner).read as never,
    readNetwork: input => networkHost.readNetwork(input as never),
  });
  return {
    masterySnapshot: host.masterySnapshot,
    examForecast: host.examForecast,
    knowledgeGraph: (query?: URLSearchParams) => host.knowledgeGraph(query, invalidPurpose),
    memoryOverview: host.memoryOverview,
    aiActivity: host.aiActivity,
  };
}
