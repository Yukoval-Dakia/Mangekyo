import { readFactCollection, readValueRevisions } from '../../kernel/src/commands/fact-collection.ts';
import { gatherSnapshot } from '../../kernel/src/derivations/gather.ts';
import {
  commandId, createBusScope, factId, type CommandHooks, type Db, type FactSnapshot, type Json, type ReadTransaction,
} from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { allAssessments } from '../../modules/activity/learning-attempt-read.ts';
import { readGoal, readTasks } from '../../modules/activity/learning-overview.ts';
import { materialType, storagePurpose } from '../../modules/activity/library-values.ts';
import { organizerNoteType, organizerNoteView, prepareOrganizerNote } from '../../modules/activity/organizer-values.ts';
import { capturedPaperPlanning, collectFreshMaterialSources, collectPendingCorrectionSources, factSubmittedAt, todayCompletion, todayPaper, todaySettings, visibleIntakeRepractice } from '../../modules/activity/today-values.ts';
import { studyRecordType, studyTurnType, submitOfflinePack } from '../../modules/activity/values.ts';
import { workbookCorrectionType } from '../../modules/activity/workbook-correction.ts';
import { workbookAttemptType, workbookPaperType, workbookRubricAssessmentType } from '../../modules/activity/workbook-values.ts';
import { intakeFactType } from '../../modules/capture/intake-values.ts';
import todayDeriver from '../../modules/plan/derivers/today.ts';
import {
  openOrganizerTargetHost,
  organizerPlanWrites,
  projectOrganizerCandidatesForDay as projectCandidatesHost,
  runTodayHostGatherAndDerive,
  translateOrganizerHostError,
} from '../../modules/plan/organizer-host.ts';
import { planRuleType } from '../../modules/plan/rules.ts';
import { projectFreshMaterialCandidates, projectGraphAndBankCandidates, projectPendingCorrectionCandidates } from '../../modules/plan/today.ts';
import { collectGraphConceptSources, collectSingleConceptFaultWitnesses } from '../../modules/learner/record-flow.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { parseRequest, stableId, studioHost, studioLearner } from './identity.ts';
import { loadRecordFlowSnapshot } from './record-flow.ts';
import { clientRequest, RequestError } from './sessions.ts';

const validate = <Input, Value>(parse: (input: Input) => Value, input: Input): Value =>
  parseRequest(() => parse(input), '内容格式无效。');
export const translateOrganizerError = (error: unknown): Error =>
  translateOrganizerHostError(error, (s, m) => new RequestError(s, m), e => e instanceof RequestError);
const todayFactTypes = [planRuleType, materialType, intakeFactType, studyTurnType, workbookPaperType, workbookAttemptType, workbookRubricAssessmentType, workbookCorrectionType, studyRecordType];
const requestOf = (input: unknown) => clientRequest(input && typeof input === 'object' ? (input as Record<string, unknown>).requestId : undefined);

export const projectOrganizerCandidatesForDay = (
  papers: readonly FactSnapshot[], completed: ReadonlySet<string | null>, day: string, now: string,
  freshSources: ReturnType<typeof collectFreshMaterialSources>,
  pendingCorrections: ReturnType<typeof projectPendingCorrectionCandidates>,
  graphAndBank: ReturnType<typeof projectGraphAndBankCandidates>,
) => projectCandidatesHost(papers, completed, day, now, freshSources, pendingCorrections, graphAndBank, todayPaper, projectFreshMaterialCandidates);
export function openOrganizer(db: Db, activity: LoadedModule, plan: LoadedModule,
  hooks: CommandHooks = createStudioCommandHooks(), carePause?: { paused: (tx: ReadTransaction, now?: number) => Promise<boolean> },
  noModel?: () => Promise<boolean>) {
  const host = studioHost(db), access = { callerPurpose: storagePurpose, maySend: () => true };
  const bus = createBusScope({ db, learner: studioLearner }, {
    actor: 'learner', purpose: storagePurpose, maySend: access.maySend, defaultPreset: 'organizer',
    presets: new Map([['organizer', (fact: FactSnapshot) => fact]]),
  }, host.commandHandler([activity, plan], hooks));
  async function write(type: string, requestId: string, input: unknown, deletionWatermark?: string) {
    try {
      const { wrote: [ref] } = await bus.mutate({ ...(deletionWatermark === undefined ? {} : { deletionWatermark }), type, id: commandId(stableId('organizer-command', type, requestId)), input: input as Json });
      if (!ref) throw new RequestError(500, '这次写入没有返回记录。');
      return { id: ref.id, rev: ref.rev };
    } catch (error) {
      throw translateOrganizerError(error);
    }
  }
  return {
    snapshot: (includeHistory = true) => host.snapshot(async tx => {
      const read = host.read(tx, storagePurpose), taskOverview = await readTasks(tx, access, null);
      const tasks = 'items' in taskOverview ? taskOverview.items : [], notes = [];
      for await (const current of readFactCollection(tx, read, [organizerNoteType], { newestFirst: true })) {
        notes.push(organizerNoteView(current, includeHistory ? await readValueRevisions(tx, read, current.ref.id) : []));
      }
      return { tasks, notes };
    }),
    today: (params: URLSearchParams) => {
      const settings = validate(p => todaySettings(p, new Date().toISOString()), params);
      return host.snapshot(async tx => runTodayHostGatherAndDerive({
        tx, paused: (await carePause?.paused(tx)) === true, durationParam: params.get('duration'), settings, noModel,
        workbookPaperType, workbookAttemptType, studyRecordType, validate,
        gatherWith: work => gatherSnapshot({ ...db, snapshot: (_, fn) => fn(tx) }, { learner: studioLearner, purpose: storagePurpose },
          ctx => todayDeriver.gather(ctx, work)),
        iterateFacts: (inner, read) => readFactCollection(inner, read, todayFactTypes, { pinTypes: [workbookPaperType] }),
        readCurrentGoal: (inner, read) => readGoal(inner, access, read),
        todayCompletion, factSubmittedAt, todayPaper,
        loadGraphAndFaults: async (inner, goalId, pendingFacts, paused, read) => {
          const flowSnap = await loadRecordFlowSnapshot(inner), captures = paused ? undefined : await capturedPaperPlanning(pendingFacts, read);
          return {
            graphSources: collectGraphConceptSources(flowSnap, goalId),
            pendingCorrections: paused ? [] : [...projectPendingCorrectionCandidates(await collectPendingCorrectionSources(pendingFacts, await allAssessments(inner), host.read(inner, storagePurpose))), ...captures!.pending],
            freshSources: captures?.freshSources ?? [], visibleIntakePapers: paused ? new Set<string>() : await visibleIntakeRepractice(pendingFacts, read),
            singleConceptFaults: pendingByAttempt => collectSingleConceptFaultWitnesses(flowSnap, pendingByAttempt),
          };
        },
      }));
    },
    open: (params: URLSearchParams) => openOrganizerTargetHost(params, bus, {
      materialType, workbookPaperType, validate, makeError: (s, m) => new RequestError(s, m),
    }),
    ...organizerPlanWrites({ clientRequest, validate, write, submitOfflinePack }),
    note: async (input: unknown) => {
      const requestId = requestOf(input), command = validate(data => prepareOrganizerNote(data, factId(stableId('organizer-note', requestId))), input);
      return write(command.type, requestId, command.input);
    },
  };
}
