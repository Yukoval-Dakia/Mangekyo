import { executeStudyMethodTool } from '../../modules/companion/study-method-host.ts';
import { readTeachingTurn } from './reading.ts';
import { adaptWorkspaceResult, learningHostDefinitions, learningToolFallback, toolFailure, workspaceToolAliases, type LearningTools } from '../../executors/teaching/learning-tools.ts';
import { executeNotionRead, notionReadDefinition, notionReadWriteKeys } from '../../executors/teaching/notion-read-tool.ts';
import { readLearnerClock, type Db, type ReadTransaction } from '../../kernel/src/host-api.ts';
import { parseManifest } from '../../kernel/src/derivations/manifest.ts';
import { revalidateManifest } from '../../kernel/src/derivations/revalidate.ts';
import { recordLocalRead } from '../../kernel/src/work/effects.ts';
import { canonicalJsonString } from '../../kernel/src/commands/canonical.ts';
import { captureSourceType } from '../../modules/capture/source.ts';
import { createLearningToolsHost } from '../../modules/companion/learning-tools-studio-host.ts';
import type { ContextBundle, MemoryIntent, RegionPage } from '../../modules/companion/recall-packet.ts';
import { purpose, studioHost, studioLearner, toWitness } from './identity.ts';
import { confirmNotionRead, createNotionReader, type openStudioNotion } from './notion.ts';
import { readLearningSdk } from './learning-sdk.ts';
import { verifyRetentionBases, type RetentionBasis } from './learner-radar.ts';
import type { WorkspaceSourceRecipient } from './source-read.ts';
import { workspaceInput, type openWorkspaceTools, type WorkspaceWitness } from './workspace-agent.ts';
import { learningPythonReadLabel, questionExposureReceiptVersion } from '../../executors/teaching/question-read-receipts.ts';
import { questionReceiptsCurrent } from './question-exposure.ts';

const scope = {learner:studioLearner};
export function openLearningTools(options: {
  db: Db; turn: string; manageBeliefs: boolean; methodTemplates?: boolean; workspace: ReturnType<typeof openWorkspaceTools>; maySend: WorkspaceSourceRecipient;
  authorize(tx: ReadTransaction): Promise<void>; authorizeRemote(): Promise<boolean>;
  track(witness: WorkspaceWitness): void;
  trackRetention(basis: RetentionBasis): void;
  readContext(intent: MemoryIntent, step: number, expand?: RegionPage, query?: string): Promise<ContextBundle | undefined>;
  onDelivered: NonNullable<LearningTools['onDelivered']>;
  saveBelief(args: Record<string,unknown>, step: number): Promise<string>;
  notion?: Pick<ReturnType<typeof openStudioNotion>, 'readTool'>;
}): LearningTools {
  const {db,turn,maySend,authorize} = options;
  const valid = async (facts: readonly WorkspaceWitness[], retention: readonly RetentionBasis[]) => confirmNotionRead(db,studioLearner,async (tx,check) => {
    await authorize(tx);
    const manifest = parseManifest({version:1,learner:tx.learner,purpose,gatherTick:await readLearnerClock(tx),inputs:facts.map(workspaceInput)});
    if ((await revalidateManifest(tx,manifest)).kind !== 'valid' || !await questionReceiptsCurrent(tx,turn,'dispatch')) return false;
    const read = createNotionReader(tx, { purpose, recipient: maySend, check });
    for (const witness of facts) await read.reopen({ ...workspaceInput(witness), type: witness.type });
    return verifyRetentionBases(tx, retention, maySend);
  });
  return createLearningToolsHost({
    purpose, executeStudyMethodTool, studioHost: studioHost as never, readTeachingTurn, adaptWorkspaceResult: adaptWorkspaceResult as never,
    learningHostDefinitions, learningToolFallback, toolFailure: toolFailure as never, workspaceToolAliases,
    canonicalJsonString: canonicalJsonString as never, captureSourceType,
    executeNotionRead, notionReadDefinition, notionReadWriteKeys, readLearningSdk: readLearningSdk as never,
    recordPythonRead: (request, read) => recordLocalRead(db, { ...scope, ownerKind: 'session', ownerId: turn,
      stepKey: String((request as {step: number}).step), label: learningPythonReadLabel, input: (request as {input: never}).input }, read, authorize),
    validateReadBasis: (facts, retention) => valid(facts as WorkspaceWitness[], retention as RetentionBasis[]),
    learningPythonReadLabel, questionExposureReceiptVersion, toWitness,
  }, options as never) as LearningTools;
}

