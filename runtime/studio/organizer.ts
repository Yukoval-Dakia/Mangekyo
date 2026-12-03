import { readFactCollection, readValueRevisions } from '../../kernel/src/commands/fact-collection.ts';
import { gatherSnapshot } from '../../kernel/src/derivations/gather.ts';
import { recallStudyCandidates } from '../../executors/memory-engine/retrieve.ts';
import { commandId, createBusScope, factId, type CommandHooks, type Db, type FactSnapshot, type Json, type ReadTransaction } from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { allAssessments } from '../../modules/activity/learning-attempt-read.ts';
import { readGoal, readTasks } from '../../modules/activity/learning-overview.ts';
import { materialType, storagePurpose, textMaterial } from '../../modules/activity/library-values.ts';
import { organizerNoteType, organizerNoteView, prepareOrganizerNote } from '../../modules/activity/organizer-values.ts';
import { capturedPaperPlanning, collectPendingCorrectionSources, factSubmittedAt, todayCompletion, todayPaper, todaySettings, visibleIntakeRepractice } from '../../modules/activity/today-values.ts';
import { studyRecordType, studyTurnType, submitOfflinePack } from '../../modules/activity/values.ts';
import { workbookCorrectionType } from '../../modules/activity/workbook-correction.ts';
import { workbookAttemptType, workbookPaperType, workbookRubricAssessmentType } from '../../modules/activity/workbook-values.ts';
import { intakeFactType } from '../../modules/capture/intake-values.ts';
import { retrievalContentOrder, retrieveStudioContext } from '../../modules/companion/studio-retrieval.ts';
import { completeVocabRehearsal, nextVocabRehearsal, vocabRehearsalForDay, vocabRehearsalRef } from '../../modules/learner/vocab-rehearsal.ts';
import todayDeriver from '../../modules/plan/derivers/today.ts';
import { openOrganizerTargetHost, organizerPlanWrites, runTodayHostGatherAndDerive, translateOrganizerHostError } from '../../modules/plan/organizer-host.ts';
import { planRuleType } from '../../modules/plan/rules.ts';
import { projectPendingCorrectionCandidates } from '../../modules/plan/today.ts';
import { projectVocabRehearsal } from '../../modules/plan/vocab-rehearsal.ts';
import { readVocabPracticeWords } from '../../modules/learner/memorize-read.ts';
import { projectVocabDeckPractice } from '../../modules/plan/vocab-deck-practice.ts';
import { collectGraphConceptSources, collectSingleConceptFaultWitnesses } from '../../modules/learner/record-flow.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { conceptVisualEnhancementFor } from '../../modules/plan/concept-visual.ts';
import { endpointCommand, endpointRequestId, isRequestError, openStudioEndpointHost, requestError } from './endpoint-kit.ts';
import { parseRequest, purpose, stableId, studioLearner, studioModule } from './identity.ts';
import { studioRetrieval } from './memory-gateway.ts';
import { loadRecordFlowSnapshot } from './record-flow.ts';
import { clientRequest, RequestError } from './sessions.ts';
const validate = <Input, Value>(parse: (input: Input) => Value, input: Input): Value => parseRequest(() => parse(input), '内容格式无效。');
export const translateOrganizerError = (error: unknown): Error => translateOrganizerHostError(error, requestError, isRequestError);
const todayFactTypes = [planRuleType, materialType, intakeFactType, studyTurnType, workbookPaperType, workbookAttemptType, workbookRubricAssessmentType, workbookCorrectionType, studyRecordType];
export function openOrganizer(db: Db, activity: LoadedModule, plan: LoadedModule, hooks: CommandHooks = createStudioCommandHooks(),
  carePause?: { paused: (tx: ReadTransaction, now?: number) => Promise<boolean> }, noModel?: () => Promise<boolean>, now = () => new Date().toISOString()) {
  const host = openStudioEndpointHost(db), access = { callerPurpose: storagePurpose, maySend: () => true };
  const bus = createBusScope({ db, learner: studioLearner }, { actor: 'learner', purpose: storagePurpose, maySend: access.maySend, defaultPreset: 'organizer',
    presets: new Map([['organizer', (fact: FactSnapshot) => fact]]) }, host.commandHandler([activity, plan], hooks));
  async function write(type: string, requestId: string, input: unknown, deletionWatermark?: string) {
    const command = endpointCommand(storagePurpose, type, stableId('organizer-command', type, requestId), input as Json, deletionWatermark);
    const { wrote: [ref] } = await bus.mutate(command)
      .catch(error => { throw translateOrganizerError(error); });
    if (!ref) throw new RequestError(500, '这次写入没有返回记录。');
    return { id: ref.id, rev: ref.rev };
  }
  const writes = organizerPlanWrites({ clientRequest, validate, write, submitOfflinePack });
  const calendar = (params: URLSearchParams) => validate(p => todaySettings(p, now()), params);
  async function rehearsal(tx: ReadTransaction, id: unknown, rev: number, params: URLSearchParams) {
    const ref = validate(() => vocabRehearsalRef(id, rev), null), settings = calendar(params);
    const source = await vocabRehearsalForDay(host.read(tx, purpose), ref, settings.dayOf(settings.now));
    if (!source) throw new RequestError(404, '这条原句当前无法回看。');
    return source;
  }
  return {
    snapshot: (includeHistory = true, visualNoteId?: string | null) => host.snapshot(async tx => {
      const read = host.read(tx, storagePurpose), taskOverview = await readTasks(tx, access, null);
      const tasks = 'items' in taskOverview ? taskOverview.items : [], notes = [];
      for await (const current of readFactCollection(tx, read, [organizerNoteType], { newestFirst: true })) {
        const note = organizerNoteView(current, includeHistory ? await readValueRevisions(tx, read, current.ref.id) : []);
        const conceptVisual = note.id === visualNoteId && (!note.source || await read.fact(note.source.id, { mode: 'following' }).catch(() => undefined))
          ? conceptVisualEnhancementFor({ id: note.id, rev: note.rev, title: note.title, text: note.markdown }) : undefined;
        notes.push(conceptVisual ? { ...note, conceptVisual } : note);
      }
      return { tasks, notes };
    }),
    today: (params: URLSearchParams) => host.snapshot(async tx => runTodayHostGatherAndDerive({
        tx, paused: (await carePause?.paused(tx)) === true, durationParam: params.get('duration'), settings: calendar(params), noModel,
        debugOfflinePack: params.get('debugPack') === '1' || process.env.MANGEKYO_DEBUG_OFFLINE_PACK === '1',
        workbookPaperType, workbookAttemptType, studyRecordType, validate, todayCompletion, factSubmittedAt, todayPaper,
        rankCandidates: async (inner, candidates, at) => retrievalContentOrder(candidates, await retrieveStudioContext(inner, {
          scene: 'today_plan', query: '', anchors: candidates.map(candidate => candidate.open?.id ?? candidate.id), maxHard: 0,
        }, studioRetrieval(inner, 'learner'), recallStudyCandidates, undefined, new Date(at))),
        gatherWith: work => gatherSnapshot({ ...db, snapshot: (_, fn) => fn(tx) }, { learner: studioLearner, purpose: storagePurpose },
          ctx => todayDeriver.gather(ctx, work)),
        iterateFacts: (inner, read) => readFactCollection(inner, read, todayFactTypes, { pinTypes: [workbookPaperType] }),
        readCurrentGoal: (inner, read) => readGoal(inner, access, read),
        loadGraphAndFaults: async (inner, goalId, pendingFacts, paused, read, day) => {
          const flowSnap = await loadRecordFlowSnapshot(inner), captures = paused ? undefined : await capturedPaperPlanning(pendingFacts, read);
          const vocab = paused ? undefined : await nextVocabRehearsal(inner, host.read(inner, purpose), day);
          const graphSources = collectGraphConceptSources(flowSnap, goalId);
          let deckPractice;
          if (!paused) {
            let texts = '', stems = '';
            for (const fact of pendingFacts) {
              if (fact.type === materialType && (fact.purpose.includes('teaching') || fact.purpose.includes('all')) && texts.length < 2000) { try { texts += '\n' + textMaterial(fact.value).text.slice(0, 2000); } catch { /* 跳过无法解析的材料 */ } }
              if (fact.type === workbookPaperType && stems.length < 2000) {
                for (const q of (fact.value as { questions?: readonly { prompt?: unknown }[] }).questions ?? []) {
                  if (typeof q.prompt === 'string' && stems.length < 2000) stems += '\n' + q.prompt.slice(0, 400);
                }
              }
            }
            const concepts = graphSources.map(source => source.title).join('\n').slice(0, 2000);
            deckPractice = projectVocabDeckPractice({ words: await readVocabPracticeWords(inner, host.read(inner, storagePurpose), day), contextHits: [texts.slice(0, 2000), stems.slice(0, 2000), concepts], day });
          }
          return {
            graphSources, vocabRehearsal: deckPractice ?? (vocab && projectVocabRehearsal(vocab)),
            pendingCorrections: paused ? [] : [...projectPendingCorrectionCandidates(await collectPendingCorrectionSources(pendingFacts, await allAssessments(inner), host.read(inner, storagePurpose))), ...captures!.pending],
            freshSources: captures?.freshSources ?? [], visibleIntakePapers: paused ? new Set<string>() : await visibleIntakeRepractice(pendingFacts, read),
            singleConceptFaults: pendingByAttempt => collectSingleConceptFaultWitnesses(flowSnap, pendingByAttempt),
          };
        },
    })),
    open: (params: URLSearchParams) => params.get('kind') !== 'vocab'
      ? openOrganizerTargetHost(params, bus, { materialType, workbookPaperType, validate, makeError: requestError })
      : params.get('id') === 'session'
        ? { kind: 'vocab', id: 'session', rev: 1, href: '/memorize/session?plan=today&from=/today' }
        : host.snapshot(tx => rehearsal(tx, params.get('id'), Number(params.get('rev')), params), { lockLearner: true }),
    ...writes,
    submit: async (input: Record<string, unknown>, deletionWatermark?: string) => {
      if (input.kind !== 'vocab') return writes.submit(input, deletionWatermark);
      const { id, rev, timeZone } = input;
      if (typeof timeZone !== 'string' || typeof rev !== 'number') throw new RequestError(400, '回看请求无效。');
      return host.lockedTx(async tx => {
        const { cueId, cueRev, materialId, day, completed } = await rehearsal(tx, id, rev, new URLSearchParams({ timeZone }));
        if (day !== input.day) throw new RequestError(409, '日期已变化，请重新打开这条回看。');
        if (!completed) await host.boundHandler([await studioModule('learner')], hooks, tx)({ purpose, type: completeVocabRehearsal,
          id: commandId(stableId(completeVocabRehearsal, cueId, String(cueRev), day)), input: { cueId, cueRev, materialId, day }, ...(deletionWatermark === undefined ? {} : { deletionWatermark }) });
        return { completed: true };
      });
    },
    note: async (input: unknown) => {
      const requestId = endpointRequestId(input), command = validate(data => prepareOrganizerNote(data, factId(stableId('organizer-note', requestId))), input);
      return write(command.type, requestId, command.input);
    },
  };
}
