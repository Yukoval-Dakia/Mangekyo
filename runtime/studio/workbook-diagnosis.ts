import { revisionsOnlyChangeGrants } from '../../kernel/src/commands/fact-collection.ts';
import {
  createAuthorizedFactReader, createCommandReadContext, isFactNotFound, isFactReadDenied,
  type FactSnapshot, type ReadTransaction, type Tick,
} from '../../kernel/src/index.ts';
import type { SourceRefV1 } from '../../modules/activity/source-values.ts';
import { openWorkbookDiagnosisSource as openSource, openWorkbookQuestionSources as openQuestions, readReleasedAssessment as readReleased, readWorkbookDiagnosis as readDiagnosis, type StudioDiagnosisDeps } from '../../modules/activity/studio-diagnosis-host.ts';
import { createWorkbookDiagnosisContext } from '../../modules/companion/workbook-diagnosis-context.ts';
import type { WorkbookAttempt } from '../../modules/activity/workbook-values.ts';
import { readAuthorizedKnowledgeGraph } from '../../modules/content/knowledge-graph-overview.ts';
import { purpose } from './identity.ts';
import { createKnowledgeGraphAccess } from './knowledge-graph.ts';
import { readAuthorizedRetention } from './learner-radar.ts';
import { resolveSource } from './source-read.ts';
import { readSavedWorkbookAssessment } from './workbook-assessment.ts';
import { readWorkspaceAttemptAssessments } from './workspace-read.ts';
import { diagnosisCrystals, readMistakeCrystals } from '../../modules/companion/mistake-crystal-read.ts';

let cachedDeps: StudioDiagnosisDeps | undefined;
function getDeps(): StudioDiagnosisDeps {
  return cachedDeps ??= {
    purpose, isFactNotFound, isFactReadDenied,
    revisionsOnlyChangeGrants: revisionsOnlyChangeGrants as StudioDiagnosisDeps['revisionsOnlyChangeGrants'],
    createAuthorizedFactReader: createAuthorizedFactReader as StudioDiagnosisDeps['createAuthorizedFactReader'],
    createCommandReadContext: createCommandReadContext as StudioDiagnosisDeps['createCommandReadContext'],
    resolveSource: resolveSource as StudioDiagnosisDeps['resolveSource'],
    readSavedWorkbookAssessment: readSavedWorkbookAssessment as StudioDiagnosisDeps['readSavedWorkbookAssessment'],
    readWorkspaceAttemptAssessments: readWorkspaceAttemptAssessments as StudioDiagnosisDeps['readWorkspaceAttemptAssessments'],
    diagnosisContext: createWorkbookDiagnosisContext({
      purpose, resolveSource: (tx, input, access) => resolveSource(tx, input, access as never),
      readGraph: (tx, read, use) => readAuthorizedKnowledgeGraph(tx, createKnowledgeGraphAccess(tx, read, use)),
      async readForecasts(tx, use, { maySend, track }) {
        const rows = await readAuthorizedRetention(tx, { callerPurpose: use, maySend }, async fact => {
          if (!maySend(fact)) return false;
          track(fact, 'following');
          return true;
        });
        return rows.forecasts as never;
      },
      now: () => new Date().toISOString(),
    }),
  };
}
type Access = Parameters<typeof openSource>[3];
export type { Access as WorkbookDiagnosisAccess };
export function openWorkbookDiagnosisSource(tx: ReadTransaction, reference: string | SourceRefV1, access: Access) { return openSource(getDeps(), tx, reference, access); }
export function openWorkbookQuestionSources(tx: ReadTransaction, submission: FactSnapshot, access: Access, itemId?: string) { return openQuestions(getDeps(), tx, submission, access, itemId); }
export function readReleasedAssessment(tx: ReadTransaction, attempt: WorkbookAttempt, submission: FactSnapshot, access: Access, cutoff?: Tick) { return readReleased(getDeps(), tx, attempt, submission, access, cutoff); }
export async function readWorkbookDiagnosis(tx: ReadTransaction, reference: string | SourceRefV1, access: Access) {
  const diagnosis = await readDiagnosis(getDeps(), tx, reference, access);
  return diagnosis && { ...diagnosis, mistake_crystals: diagnosisCrystals(diagnosis, (await readMistakeCrystals(tx, access.maySend)).crystals) };
}
