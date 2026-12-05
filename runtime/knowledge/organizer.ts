import { createLearnerContextAssembler } from './learner-context.ts';
import { openStrategicAlignment } from './strategic-alignment.ts';
import { recallStudyCandidates } from '../../executors/memory-engine/retrieve.ts';
import { createPythonDeriverHost, type PythonDeriverHost } from '../../executors/python-deriver/host.ts';
import { readFactCollection, readValueRevisions } from '../../kernel/src/commands/fact-collection.ts';
import { gatherSnapshot } from '../../kernel/src/derivations/gather.ts';
import {
  commandId, createBusScope, factId, isFactNotFound, isFactReadDenied, mapKernelError, readable, stableId,
  type CommandHooks, type Db, type FactSnapshot, type Json, type ReadTransaction, type Revision,
} from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { allAssessments } from '../../modules/activity/learning-attempt-read.ts';
import { readGoal, readTasks } from '../../modules/activity/learning-overview.ts';
import { materialType, storagePurpose, textMaterial } from '../../modules/activity/library-values.ts';
import { organizerNoteType, organizerNoteView, prepareOrganizerNote } from '../../modules/activity/organizer-values.ts';
import {
  capturedPaperPlanning, collectPendingCorrectionSources, factSubmittedAt, todayCompletion, todayPaper,
  todaySettings, visibleIntakeRepractice,
} from '../../modules/activity/today-values.ts';
import { studyRecordType, studyTurnType, submitOfflinePack } from '../../modules/activity/values.ts';
import { readFrozenWorkbookRecord } from '../../modules/activity/workbook-bank.ts';
import { workbookCorrectionType } from '../../modules/activity/workbook-correction.ts';
import { workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType, workbookRubricAssessmentType, WorkbookSourceMismatch } from '../../modules/activity/workbook-values.ts';
import { intakeDocument, intakeFactType } from '../../modules/capture/intake-values.ts';
import { captureSourceType, sourceEnvelope } from '../../modules/capture/source.ts';
import { retrievalContentOrder, retrieveStudioContext } from '../../modules/companion/studio-retrieval.ts';
import { readVocabPracticeWords, type MemorizeCognitionDerive } from '../../modules/learner/memorize-read.ts';
import { isCuriosityIsolated } from '../../modules/learner/curiosity-isolation.ts';
import type { CognitionOutput } from '../../modules/learner/retention.ts';
import { collectGraphConceptSources, collectSingleConceptFaultWitnesses } from '../../modules/learner/record-flow.ts';
import { completeVocabRehearsal, nextVocabRehearsal, vocabRehearsalForDay, vocabRehearsalRef } from '../../modules/learner/vocab-rehearsal.ts';
import { projectFaultMicrocardDrips, type FaultMicrocardDripProposal } from '../../modules/plan/asymmetric-recipe.ts';
import { applyCampaignPhaseGate } from '../../modules/plan/campaign-arc.ts';
import { projectPostExamAutopsy, type PostExamReturnReceipt, type PostExamAutopsyInput } from '../../modules/plan/campaign-and-micro.ts';
import saveRule from '../../modules/plan/commands/save-rule.ts';
import setGoalStatus from '../../modules/plan/commands/set-goal-status.ts';
import { conceptVisualEnhancementFor } from '../../modules/plan/concept-visual.ts';
import todayDeriver from '../../modules/plan/derivers/today.ts';
import { deriveExamTaper, stableExamAssetTopics } from '../../modules/plan/exam-taper.ts';
import type { GoalStatus } from '../../modules/plan/goal-values.ts';
import { openPack } from '../../modules/plan/offline-pack.ts';
import { buildCommuteAudioBriefing, buildPocketCheatSheetData, renderPocketCheatSheetHtml } from '../../modules/plan/offline-deliverables.ts';
import { mergePackCandidatesWithCompletion, parseOfflinePackSubmit, parseOrganizerOpenRev, parseOrganizerTaskInput } from '../../modules/plan/organizer-slice.ts';
import { createOrganizerTask, setOrganizerTaskDone } from '../../modules/plan/organizer-task-values.ts';
import { planRule, planRuleType, revokedDripIdsFromRules, TomorrowWarmupConflict, type PlanRule } from '../../modules/plan/rules.ts';
import { applyRoamMode, buildHomeworkTriage, isRoamModeActive, parseHomeworkTriageInput, parseStormDeclaration } from '../../modules/plan/school-copilot.ts';
import { applySchoolPulseRelief } from '../../modules/plan/school-pulse.ts';
import { extractTodaySignalsFromC5, filterCandidatesByC5Refusals, type TodayC5Signals } from '../../modules/plan/today-c5-signals.ts';
import { applyTriageToCandidates } from '../../modules/plan/triage-policy.ts';
import {
  applyMicroFilter, buildTodayContinuity, collectTrackCompletionFromFact, projectTodayCopilotExtras,
  projectTodayTrackAllocation, resolveTodayHostView, resolveTomorrowWarmupPreview, tomorrowWarmupDay, type TodayHostView,
} from '../../modules/plan/today-host-extras.ts';
import {
  projectFreshMaterialCandidates, projectGraphAndBankCandidates, projectPendingCorrectionCandidates,
  todayDuration, type PlanCandidate,
} from '../../modules/plan/today.ts';
import { countStabilizedMicrocardsByDrip, parseMicroDrillStudyRecord, type MicroDrillProgressRecord } from '../../modules/plan/views/micro-drill.ts';
import { projectVocabDeckPractice } from '../../modules/plan/vocab-deck-practice.ts';
import { projectVocabRehearsal } from '../../modules/plan/vocab-rehearsal.ts';
import { createStudioCommandHooks } from '../host-core/command-hooks.ts';
import { defaultStudioServices, type StudioCrossDomainServices } from '../host-core/context.ts';
import {
  clientRequest, endpointCommand, endpointRequestId, isRequestError, openStudioEndpointHost,
  RequestError, requestError,
} from '../host-core/endpoint-kit.ts';
import { parseRequest, purpose, studioLearner, studioModule } from '../host-core/identity.ts';
import { loadRecordFlowSnapshot } from '../host-core/record-flow.ts';

const validate = <Input, Value>(parse: (input: Input) => Value, input: Input): Value =>
  parseRequest(() => parse(input), '内容格式无效。');

let sharedOrganizerPythonHost: PythonDeriverHost | undefined;
const deriveOrganizerCognition: MemorizeCognitionDerive = async slice => {
  const worker = (sharedOrganizerPythonHost ??= createPythonDeriverHost());
  const result = await worker.derive('learner/cognition@6.1', slice, { priorBundle: 'shipped' });
  return result.kind === 'ok' && result.outcome.kind === 'value' ? result.outcome.value as CognitionOutput : null;
};

export function translateOrganizerError(error: unknown): Error {
  if (isRequestError(error)) return error as Error;
  if (error instanceof TomorrowWarmupConflict) return requestError(409, error.message);
  if (isFactNotFound(error)) return requestError(400, '链接的材料或要恢复的版本不存在。');
  if (isFactReadDenied(error)) return requestError(403, '这份材料当前无法链接。');
  return mapKernelError<Error>(error, {
    duplicate_command: () => requestError(409, '同一个请求标识已经用于不同内容。'),
    revision_conflict: () => requestError(409, '这条记录已在别处更新。请刷新后再试。'),
    not_found: () => requestError(404, '这条记录不存在。'),
    retracted: () => requestError(409, '这条记录已经撤回。'),
    otherwise: () => (error instanceof Error ? error : new Error('安排保存失败。')),
  });
}

export function projectOrganizerCandidatesForDay<S>(
  papers: readonly FactSnapshot[],
  completed: ReadonlySet<string | null>,
  day: string,
  now: string,
  freshSources: readonly S[],
  pendingCorrections: ReturnType<typeof projectPendingCorrectionCandidates>,
  graphAndBank: ReturnType<typeof projectGraphAndBankCandidates>,
  todayPaperFn: (fact: FactSnapshot, completed: ReadonlySet<string | null>, day: string) => PlanCandidate | null | undefined,
  freshFn: (sources: readonly S[], now: string) => readonly PlanCandidate[] = projectFreshMaterialCandidates as unknown as (sources: readonly S[], now: string) => readonly PlanCandidate[],
): PlanCandidate[] {
  return [
    ...papers.flatMap(fact => {
      const item = todayPaperFn(fact, completed, day);
      return item ? [item] : [];
    }),
    ...pendingCorrections,
    ...freshFn(freshSources, now),
    ...graphAndBank,
  ];
}

const todayFactTypes = [
  planRuleType, materialType, intakeFactType, studyTurnType, workbookPaperType,
  workbookAttemptType, workbookRubricAssessmentType, workbookCorrectionType, studyRecordType,
  captureSourceType,
];

export function openOrganizer(
  db: Db,
  activity: LoadedModule,
  plan: LoadedModule,
  hooks: CommandHooks = createStudioCommandHooks(),
  carePause?: { paused: (tx: ReadTransaction, now?: number) => Promise<boolean> },
  noModel?: () => Promise<boolean>,
  now = () => new Date().toISOString(),
  services?: StudioCrossDomainServices,
) {
  const host = openStudioEndpointHost(db);
  const strategic = openStrategicAlignment(db, { now });
  const access = { callerPurpose: storagePurpose, maySend: () => true };
  const bus = createBusScope(
    { db, learner: studioLearner },
    { actor: 'learner', purpose: storagePurpose, maySend: access.maySend, defaultPreset: 'organizer', presets: new Map([['organizer', (fact: FactSnapshot) => fact]]) },
    host.commandHandler([activity, plan], hooks),
  );

  async function write(type: string, requestId: string, input: unknown, deletionWatermark?: string) {
    const command = endpointCommand(storagePurpose, type, stableId('organizer-command', type, requestId), input as Json, deletionWatermark);
    const { wrote: [ref] } = await bus.mutate(command).catch(error => { throw translateOrganizerError(error); });
    if (!ref) throw new RequestError(500, '这次写入没有返回记录。');
    return { id: ref.id, rev: ref.rev };
  }

  const calendar = (params: URLSearchParams) => {
    const norm = params.get('mode') === 'roam' ? new URLSearchParams([...params].filter(([k]) => k !== 'mode').concat([['mode', 'any']])) : params;
    return validate(p => todaySettings(p, now()), norm);
  };
  const assembleTodayC5 = (tx: ReadTransaction, at: string, timeZone: string) =>
    createLearnerContextAssembler(tx).assemble({ surface: 'today', privacyProfile: 'standard', purposeMask: ['teaching'], recipientCheck: async () => true, now: at, timeZone });
  const loadOfflineContext = (params: URLSearchParams) => host.snapshot(async tx => {
    const { dayOf, ...settings } = calendar(params);
    const signals = extractTodaySignalsFromC5(await assembleTodayC5(tx, settings.now, settings.timeZone));
    const weakTopics = collectGraphConceptSources(await loadRecordFlowSnapshot(tx))
      .filter(c => c.retrievability === null || c.retrievability < 0.7)
      .sort((a, b) => (a.retrievability ?? 0.5) - (b.retrievability ?? 0.5)).slice(0, 6).map(c => ({ id: c.id, title: c.title }));
    return { day: dayOf(settings.now), signals, weakTopics };
  });

  async function rehearsal(tx: ReadTransaction, id: unknown, rev: number, params: URLSearchParams) {
    const ref = validate(() => vocabRehearsalRef(id, rev), null);
    const settings = calendar(params);
    const source = await vocabRehearsalForDay(host.read(tx, purpose), ref, settings.dayOf(settings.now));
    if (!source) throw new RequestError(404, '这条原句当前无法回看。');
    return source;
  }

  const submitPack = async (input: Record<string, unknown>, deletionWatermark?: string) => {
    const { record, explanation, ...pack } = validate(parseOfflinePackSubmit, input);
    const requestId = clientRequest(input.requestId);
    const ref = await write(
      submitOfflinePack,
      requestId,
      { id: factId(stableId('offline-pack-submission', requestId)), data: { consent: input.consent, pack, record } },
      deletionWatermark,
    );
    return { ...ref, result: pack.result, explanation };
  };

  return {
    examTaper: (params: URLSearchParams) => host.snapshot(async tx => {
      const { now: at, dayOf } = calendar(params);
      const day = dayOf(at);
      const rules = [];
      for await (const fact of readFactCollection(tx, host.read(tx, storagePurpose), [planRuleType])) {
        rules.push(planRule(fact.value));
      }
      return {
        policy: deriveExamTaper(rules, day),
        anxious: rules.some(rule => rule.kind === 'session' && rule.condition === 'anxious' && rule.date === day && rule.expiresAt > at),
      };
    }),

    snapshot: (includeHistory = true, visualNoteId?: string | null) => host.snapshot(async tx => {
      const read = host.read(tx, storagePurpose);
      const taskOverview = await readTasks(tx, access, null);
      const tasks = 'items' in taskOverview ? taskOverview.items : [];
      const notes = [];
      for await (const current of readFactCollection(tx, read, [organizerNoteType], { newestFirst: true })) {
        const note = organizerNoteView(current, includeHistory ? await readValueRevisions(tx, read, current.ref.id) : []);
        const conceptVisual = note.id === visualNoteId && (!note.source || await read.fact(note.source.id, { mode: 'following' }).catch(() => undefined))
          ? conceptVisualEnhancementFor({ id: note.id, rev: note.rev, title: note.title, text: note.markdown })
          : undefined;
        notes.push(conceptVisual ? { ...note, conceptVisual } : note);
      }
      return { tasks, notes };
    }),

    today: async (params: URLSearchParams) => {
      const alignment = await strategic.getAlignment(params).catch(() => null);
      return host.snapshot(async tx => {
      const paused = (await carePause?.paused(tx)) === true;
      const durationParam = params.get('duration');
      const { dayOf, ...restSettings } = calendar(params);
      const debugOfflinePack = params.get('debugPack') === '1' || process.env.MANGEKYO_DEBUG_OFFLINE_PACK === '1';
      let goal: { id: string; rev: number; text: string | null; status: GoalStatus } | null = null;
      const rules: { id: string; rev: Revision; data: PlanRule }[] = [];
      const rawMode = params.get('mode');
      const reducedPressure = params.get('reducedPressure') === '1';
      const explicitProbeOptIn = params.get('probe') === '1' || params.get('explicitProbeOptIn') === '1';
      let hostView: TodayHostView | undefined;
      let c5Signals: TodayC5Signals | undefined;
      let todayContextMeta: { readonly digest: string; readonly omissions: readonly unknown[]; readonly activeRefusalCount: number; readonly activePreferenceCount: number; readonly totalEstimatedTokens: number } | undefined;
      let tomorrowCandidates: Parameters<typeof todayDeriver.derive>[0]['candidates'] = [];
      const returnReceipts: PostExamReturnReceipt[] = [];
      const examCorrections: NonNullable<PostExamAutopsyInput['corrections']>[number][] = [];
      let faultMicrocardDrips: readonly FaultMicrocardDripProposal[] = [];
      let stableExamTopics: readonly string[] = [];
      const previousCompletions: { submittedAt: string; title: string }[] = [];
      const tomorrowTarget = (() => {
        try { return tomorrowWarmupDay(restSettings.now, restSettings.timeZone); }
        catch { return null; }
      })();

      const gathered = await gatherSnapshot(
        { ...db, snapshot: (_, fn) => fn(tx) },
        { learner: studioLearner, purpose: storagePurpose },
        ctx => todayDeriver.gather(ctx, async ({ read, snapshotTick }) => {
          const current = await readGoal(tx, access, read);
          goal = current.state === 'set' && 'witness' in current
            ? { id: current.witness.id, rev: current.witness.rev, text: current.text, status: current.status }
            : null;
          const day = dayOf(restSettings.now);
          const papers: FactSnapshot[] = [];
          const completed = new Set<string | null>();
          const tomorrowCompleted = new Set<string | null>();
          const pendingFacts: FactSnapshot[] = [];
          const lastCompletedByTrack: Partial<Record<'memory' | 'fluency' | 'construction' | 'context_input', string>> = {};
          const microRecords: MicroDrillProgressRecord[] = [];
          let latestActivityAt: string | undefined;

          for await (const fact of readFactCollection(tx, read, todayFactTypes, { pinTypes: [workbookPaperType] })) {
            if (isCuriosityIsolated(fact)) continue;
            if (fact.type === planRuleType) {
              rules.push({ id: fact.ref.id, rev: fact.ref.rev, data: planRule(fact.value) });
            } else if (fact.type === workbookPaperType) {
              papers.push(fact);
            } else if (fact.type === workbookAttemptType || fact.type === studyRecordType) {
              completed.add(todayCompletion(fact, day, dayOf));
              const previousDay = new Date(Date.parse(day + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
              const submittedAt = factSubmittedAt(fact.value);
              if (submittedAt !== undefined && dayOf(submittedAt) === previousDay) {
                const title = fact.type === workbookAttemptType
                  ? (fact.value as { paper?: { title?: unknown } }).paper?.title
                  : (fact.value as { title?: unknown }).title;
                if (typeof title === 'string' && title.trim()) previousCompletions.push({ submittedAt, title: title.trim() });
              }
              if (tomorrowTarget) tomorrowCompleted.add(todayCompletion(fact, tomorrowTarget.day, dayOf));
              collectTrackCompletionFromFact(lastCompletedByTrack, fact.type, fact.value, dayOf);
              if (fact.type === studyRecordType && typeof (fact.value as { text?: unknown })?.text === 'string') {
                const parsed = parseMicroDrillStudyRecord((fact.value as { text: string }).text);
                if (parsed) microRecords.push(parsed);
              }
            }
            if (fact.type === workbookAttemptType || fact.type === studyRecordType) {
              const at = factSubmittedAt(fact.value);
              if (at !== undefined && at > (latestActivityAt ?? '')) latestActivityAt = at;
            }
            if (fact.type !== planRuleType && fact.type !== studyRecordType) pendingFacts.push(fact);
          }

          const materials = new Map(pendingFacts.filter(fact => fact.type === materialType).map(fact => [String(fact.ref.id), fact]));
          const teaching = (fact: FactSnapshot) => fact.purpose.includes('teaching') || fact.purpose.includes('all');
          for (const fact of pendingFacts) {
            if (fact.type === captureSourceType) {
              let source: ReturnType<typeof sourceEnvelope>;
              try { source = sourceEnvelope(fact.value); } catch { continue; }
              const returnedAt = source.recordedAt ?? source.occurredAt;
              if (source.kind === 'paper-return' && returnedAt && source.originals.length === 1 && source.originals[0]?.blobRef === fact.ref.id) {
                returnReceipts.push({ materialId: fact.ref.id, returnedAt, teachingAuthorized: teaching(fact),
                  originalHref: '/api/materials/' + encodeURIComponent(fact.ref.id) + '/original' });
              }
            } else if (fact.type === intakeFactType) {
              const document = intakeDocument(fact.value);
              const material = materials.get(document.materialId);
              const savedAt = material && textMaterial(material.value).savedAt;
              if (material && savedAt && document.title.startsWith('【考后封存】')) {
                returnReceipts.push({ materialId: document.materialId, returnedAt: savedAt,
                  teachingAuthorized: teaching(fact) && teaching(material),
                  originalHref: '/materials/saved/' + encodeURIComponent(document.materialId) });
              }
            }
          }

          const flowSnap = await loadRecordFlowSnapshot(tx);
          const captures = paused ? undefined : await capturedPaperPlanning(pendingFacts, read);
          const vocab = paused ? undefined : await nextVocabRehearsal(tx, host.read(tx, purpose), day);
          const graphSources = collectGraphConceptSources(flowSnap, goal?.id);
          let deckPractice;
          if (!paused) {
            let texts = '', stems = '';
            for (const fact of pendingFacts) {
              if (fact.type === materialType && (fact.purpose.includes('teaching') || fact.purpose.includes('all')) && texts.length < 2000) {
                try { texts += '\n' + textMaterial(fact.value).text.slice(0, 2000); } catch { /* 跳过无法解析的材料 */ }
              }
              if (fact.type === workbookPaperType && stems.length < 2000) {
                for (const q of (fact.value as { questions?: readonly { prompt?: unknown }[] }).questions ?? []) {
                  if (typeof q.prompt === 'string' && stems.length < 2000) stems += '\n' + q.prompt.slice(0, 400);
                }
              }
            }
            const concepts = graphSources.map(source => source.title).join('\n').slice(0, 2000);
            deckPractice = projectVocabDeckPractice({ words: await readVocabPracticeWords(tx, host.read(tx, storagePurpose), day, { derive: deriveOrganizerCognition, asOf: restSettings.now }), contextHits: [texts.slice(0, 2000), stems.slice(0, 2000), concepts], day });
          }
          const vocabRehearsal = deckPractice ?? (vocab && projectVocabRehearsal(vocab));
          const pendingCorrections = paused ? [] : [...projectPendingCorrectionCandidates(await collectPendingCorrectionSources(pendingFacts, await allAssessments(tx), host.read(tx, storagePurpose))), ...captures!.pending];
          const freshSources = captures?.freshSources ?? [];
          const visibleIntakePapers = paused ? new Set<string>() : await visibleIntakeRepractice(pendingFacts, read);
          const returnedMaterials = new Set(returnReceipts.filter(receipt => receipt.teachingAuthorized).map(receipt => receipt.materialId));
          const paperById = new Map(papers.map(fact => [String(fact.ref.id), fact]));
          const attemptsById = new Map(pendingFacts.filter(fact => fact.type === workbookAttemptType).map(fact => [String(fact.ref.id), fact]));
          for (const candidate of pendingCorrections) {
            const correction = 'pendingCorrection' in candidate ? candidate.pendingCorrection : undefined;
            const paper = candidate.open?.kind === 'activity' ? paperById.get(candidate.open.id) : undefined;
            const item = correction?.itemIds[0];
            if (!paper || !correction || !item || !teaching(paper)) continue;
            const materialId = workbookPaper(paper.value).materialId;
            const attempt = attemptsById.get(correction.attemptId);
            if (!materialId || !returnedMaterials.has(materialId) || !attempt ||
              workbookAttempt(attempt.value).paper.materialId !== materialId) continue;
            const available = await readable(async () => {
              await readFrozenWorkbookRecord(read, attempt);
              return true;
            }).catch(error => {
              if (error instanceof WorkbookSourceMismatch) return false;
              throw error;
            });
            if (!available) continue;
            const query = new URLSearchParams({ from: '/today', attempt: correction.attemptId, item });
            examCorrections.push({ materialId, title: candidate.title, href: '/papers/' + paper.ref.id + '?' + query });
          }
          const gatheredRules = rules.map(r => r.data);
          const taper = deriveExamTaper(gatheredRules, day);
          if (taper?.stage === 'quiet' && !paused) stableExamTopics = stableExamAssetTopics(taper, graphSources);
          hostView = resolveTodayHostView(
            {
              now: restSettings.now, timeZone: restSettings.timeZone, day, paused,
              ...(restSettings.mode !== undefined ? { mode: restSettings.mode } : {}),
              duration: durationParam,
              ...(restSettings.lastOpenedAt !== undefined ? { lastOpenedAt: restSettings.lastOpenedAt } : {}),
              ...(latestActivityAt !== undefined ? { latestActivityAt } : {}),
            },
            gatheredRules,
            goal ? [{ id: goal.id, text: goal.text, status: goal.status }] : [],
            graphSources,
          );

          if (!paused && pendingCorrections.length) {
            const pendingByAttempt = new Map<string, Set<string>>();
            for (const cand of pendingCorrections) {
              const pc = 'pendingCorrection' in cand ? cand.pendingCorrection : undefined;
              if (!pc) continue;
              const set = pendingByAttempt.get(pc.attemptId) ?? new Set<string>();
              for (const itemId of pc.itemIds) set.add(itemId);
              if (set.size) pendingByAttempt.set(pc.attemptId, set);
            }
            const stabilized = countStabilizedMicrocardsByDrip(microRecords);
            faultMicrocardDrips = projectFaultMicrocardDrips(
              collectSingleConceptFaultWitnesses(flowSnap, pendingByAttempt).map(w => ({
                ...w,
                stabilizedCardCount: stabilized.get(`drip:${w.attemptId}:${w.conceptId}`) ?? 0,
              })),
              { maxDrips: 4, revokedIds: revokedDripIdsFromRules(gatheredRules) },
            );
          }

          const graphAndBank = paused ? [] : projectGraphAndBankCandidates(graphSources, gatheredRules);
          const todayCandidates = paused
            ? []
            : projectOrganizerCandidatesForDay(
                papers, completed, day, restSettings.now, freshSources, pendingCorrections,
                vocabRehearsal ? [...graphAndBank, vocabRehearsal] : graphAndBank,
                (fact, done, date) => todayPaper(fact, done, date, visibleIntakePapers),
              );
          tomorrowCandidates = paused || !tomorrowTarget
            ? []
            : projectOrganizerCandidatesForDay(
                papers, tomorrowCompleted, tomorrowTarget.day, tomorrowTarget.startsAt, freshSources, pendingCorrections,
                graphAndBank,
                (fact, done, date) => todayPaper(fact, done, date, visibleIntakePapers),
              );
          const modelUnavailable = noModel ? await noModel().catch(() => false) : false;
          const includeBuiltinPacks = (debugOfflinePack || modelUnavailable) && todayCandidates.length === 0;
          const todayAssembled = await assembleTodayC5(tx, restSettings.now, restSettings.timeZone);
          c5Signals = extractTodaySignalsFromC5(todayAssembled);
          todayContextMeta = { digest: todayAssembled.digest, omissions: todayAssembled.omissions, activeRefusalCount: todayAssembled.blocks.find(b => b.id === 'B0')?.items.length ?? 0, activePreferenceCount: todayAssembled.blocks.find(b => b.id === 'B2')?.items.length ?? 0, totalEstimatedTokens: todayAssembled.totalEstimatedTokens };
          const builtinCandidates = includeBuiltinPacks ? mergePackCandidatesWithCompletion(completed, day) : [];
          const roamState = isRoamModeActive(gatheredRules, day, rawMode, c5Signals);
          let candidates = filterCandidatesByC5Refusals(applyMicroFilter([...todayCandidates, ...builtinCandidates], hostView, gatheredRules), c5Signals);
          if (roamState.active) candidates = applyRoamMode(candidates, true, new Set(hostView.lockedActivityIds)).candidates;
          if (alignment) {
            const mapped = candidates.map(c => ({
              candidate: c,
              id: c.id,
              scopeId: c.open?.id ?? c.topic,
              chapterId: c.topic,
              kind: c.kind,
              isNewBlindSpot: c.kind === 'probe' && c.uncertainty?.kind === 'unknown',
              ...(c.uncertainty?.kind === 'unknown' ? { masteryState: 'unknown' as const } : {}),
            }));
            const gated = applyCampaignPhaseGate(mapped, alignment.campaignArc);
            const triaged = applyTriageToCandidates(gated.admitted, alignment.triagePolicy);
            const relieved = applySchoolPulseRelief(triaged.admitted, alignment.schoolPulse);
            candidates = relieved.kept.map(item => item.candidate);
          }
          const getRetrieval = services?.studioRetrieval ?? defaultStudioServices().studioRetrieval;
          const contentOrder = !paused && getRetrieval
            ? retrievalContentOrder(candidates, await retrieveStudioContext(
                tx,
                { scene: 'today_plan', query: '', anchors: candidates.map(candidate => candidate.open?.id ?? candidate.id), maxHard: 0 },
                getRetrieval(tx, 'learner') as Parameters<typeof retrieveStudioContext>[2],
                recallStudyCandidates,
                undefined,
                new Date(restSettings.now),
              ))
            : undefined;
          return {
            ...restSettings,
            observedThrough: snapshotTick,
            ...validate(todayDuration, durationParam),
            ...(goal ? { goal } : {}),
            rules: gatheredRules,
            candidates,
            ...(contentOrder?.length ? { contentOrder } : {}),
            includeBuiltinPacks,
            lastCompletedByTrack,
            explicitProbeOptIn,
            reducedPressure,
            ...(c5Signals ? { c5Signals } : {}),
            roamMode: roamState.active,
            constraints: { budget_min: null, locks: [], deadlines: [] },
          };
        }),
      );

      if (gathered.plan.kind !== 'input') throw new Error('今天的输入未就绪。');
      const input = gathered.plan.data as Parameters<typeof todayDeriver.derive>[0];
      const outcome = await todayDeriver.derive(input);
      if (outcome.kind !== 'value') throw new Error(outcome.reason);
      if (!hostView) throw new Error('今天的活动视图未就绪。');
      const { campaignState, reentryPlan, asymmetricRecipe } = hostView;
      const examDates = rules.flatMap(({ id, data }) => data.kind === 'exam' ? [{ date: data.date, ref: id }] : []);
      const postExamAutopsy = paused ? null : projectPostExamAutopsy({
        now: restSettings.now, timeZone: restSettings.timeZone, examDates, receipts: returnReceipts, corrections: examCorrections,
      });
      const taper = outcome.value.examTaper;
      const asymmetricAllocation = projectTodayTrackAllocation(
        asymmetricRecipe,
        [...outcome.value.protectedItems, ...outcome.value.items.map(item => item.candidate)],
        outcome.value.budgetMinutes,
      );
      const tomorrowWarmup = resolveTomorrowWarmupPreview(restSettings.now, restSettings.timeZone, paused || Boolean(taper), { ...input, candidates: tomorrowCandidates });
      const continuity = buildTodayContinuity(hostView.inactiveDays, previousCompletions, outcome.value.items[0]?.candidate.title);
      const copilotExtras = c5Signals ? projectTodayCopilotExtras({ now: restSettings.now, timeZone: restSettings.timeZone, day: outcome.value.day, rules: rules.map(r => r.data), queryMode: rawMode, c5Signals, protectedItems: outcome.value.protectedItems, items: outcome.value.items, schoolPulse: alignment?.schoolPulse ?? null }) : undefined;
      return {
        ...outcome.value,
        ...(taper ? { examTaper: { ...taper, stableTopics: [...new Set([...stableExamTopics, ...taper.stableTopics])].slice(0, 3) } } : {}),
        alternatives: input.candidates.filter(c => outcome.value.shortlist.includes(c.id)),
        rules, goal, observedThrough: input.observedThrough, openedAt: restSettings.now,
        campaignState, reentryPlan: taper ? null : reentryPlan, asymmetricRecipe, asymmetricAllocation, tomorrowWarmup,
        faultMicrocardDrips: taper ? [] : faultMicrocardDrips, continuity, reentry: null, postExamAutopsy,
        ...(copilotExtras ?? {}),
        ...(alignment ? {
          campaignArc: alignment.campaignArc,
          schoolPulse: alignment.schoolPulse,
          stopLossOrder: alignment.capacityLedger.stopLossOrder,
          alignmentBrief: alignment.alignmentBrief,
        } : {}),
        ...(todayContextMeta ? { contextMeta: todayContextMeta } : {}),
        ...(paused || c5Signals?.carePaused ? { paused: true as const } : {}),
      };
    });
    },

    open: async (params: URLSearchParams) => {
      if (params.get('kind') === 'vocab') {
        if (params.get('id') === 'session') return { kind: 'vocab', id: 'session', rev: 1, href: '/memorize/session?plan=today&from=/today' };
        return host.snapshot(tx => rehearsal(tx, params.get('id'), Number(params.get('rev')), params), { lockLearner: true });
      }
      const kind = params.get('kind');
      const id = params.get('id') ?? '';
      const rev = validate(parseOrganizerOpenRev, params.get('rev'));
      if (kind === 'pack') return { kind, ...validate(() => openPack(id, rev), null) };
      const resolve = (type?: string) =>
        readable(() => bus.resolve([{ id: validate(factId, id), mode: 'following', rev, ...(type ? { type } : {}) }], 'organizer'));
      if (kind === 'material') {
        if ((await resolve(materialType))?.items[0]?.ref.rev === rev) {
          return { kind, id, rev, href: '/materials/saved/' + encodeURIComponent(id) };
        }
        throw requestError(404, '这份材料的冻结版本当前不可打开。');
      }
      if (kind !== 'activity') throw requestError(400, '活动类型无效。');
      if ((await resolve(workbookPaperType))?.items[0]) return { kind, id, rev, href: '/papers/' + id };
      if ((await resolve())?.items[0]) return { kind, id, rev, href: '/materials/records/' + encodeURIComponent(id) };
      throw requestError(404, '这份活动的冻结版本当前不可打开。');
    },

    rule: async (input: Record<string, unknown>, deletionWatermark?: string) => {
      const requestId = clientRequest(input.requestId);
      return write(
        saveRule.type,
        requestId,
        validate(saveRule.schema.parse, { ...input, id: input.id ?? stableId('plan-rule', requestId) }),
        deletionWatermark,
      );
    },

    goal: async (input: Record<string, unknown>, deletionWatermark?: string) =>
      write(setGoalStatus.type, clientRequest(input.requestId), validate(setGoalStatus.schema.parse, input), deletionWatermark),

    task: async (input: unknown) => {
      const requestId = clientRequest(input && typeof input === 'object' ? (input as Record<string, unknown>).requestId : undefined);
      const parsed = validate(parseOrganizerTaskInput, input);
      return parsed.kind === 'done'
        ? write(setOrganizerTaskDone, requestId, parsed.commandInput)
        : write(createOrganizerTask, requestId, { id: factId(stableId('organizer-task', requestId)), data: parsed.data });
    },

    submit: async (input: Record<string, unknown>, deletionWatermark?: string) => {
      if (input.kind !== 'vocab') return submitPack(input, deletionWatermark);
      const { id, rev, timeZone } = input;
      if (typeof timeZone !== 'string' || typeof rev !== 'number') throw new RequestError(400, '回看请求无效。');
      return host.lockedTx(async tx => {
        const { cueId, cueRev, materialId, day, completed } = await rehearsal(tx, id, rev, new URLSearchParams({ timeZone }));
        if (day !== input.day) throw new RequestError(409, '日期已变化，请重新打开这条回看。');
        if (!completed) {
          await host.boundHandler([await studioModule('learner')], hooks, tx)({
            purpose, type: completeVocabRehearsal,
            id: commandId(stableId(completeVocabRehearsal, cueId, String(cueRev), day)),
            input: { cueId, cueRev, materialId, day },
            ...(deletionWatermark === undefined ? {} : { deletionWatermark }),
          });
        }
        return { completed: true };
      });
    },

    note: async (input: unknown) => {
      const requestId = endpointRequestId(input);
      const command = validate(data => prepareOrganizerNote(data, factId(stableId('organizer-note', requestId))), input);
      return write(command.type, requestId, command.input);
    },

    pocketCheatsheet: async (params: URLSearchParams) => {
      const { day, signals, weakTopics } = await loadOfflineContext(params);
      const data = buildPocketCheatSheetData({ day, goalText: signals.goalText, mistakeCrystals: signals.mistakeCrystals, weakConcepts: weakTopics, playbookTips: signals.ruleDirectives });
      return params.get('format') === 'html' ? { html: renderPocketCheatSheetHtml(data), data } : { data };
    },
    commuteAudio: async (params: URLSearchParams) => {
      const { day, signals, weakTopics } = await loadOfflineContext(params);
      return buildCommuteAudioBriefing({ day, goalText: signals.goalText, mistakeCrystals: signals.mistakeCrystals, weakTopics });
    },
    homeworkTriage: async (input: Record<string, unknown>, deletionWatermark?: string) => {
      const requestId = clientRequest(input.requestId ?? stableId('hw-triage', now()));
      const timeZone = typeof input.timeZone === 'string' ? input.timeZone : 'Asia/Tokyo';
      const parsed = validate(() => parseHomeworkTriageInput(input, calendar(new URLSearchParams({ timeZone })).dayOf(now())), null);
      const signals = await host.snapshot(async tx => extractTodaySignalsFromC5(await assembleTodayC5(tx, now(), timeZone)));
      const triage = buildHomeworkTriage({ ...parsed, mistakeCrystals: signals.mistakeCrystals });
      const ref = await write(saveRule.type, requestId, validate(saveRule.schema.parse, { id: stableId('plan-rule', requestId), expectedRev: null, data: triage.writeOffRule }), deletionWatermark);
      return { ...triage, ruleId: ref.id, rev: ref.rev };
    },
    storm: async (input: Record<string, unknown>, deletionWatermark?: string) => {
      const requestId = clientRequest(input.requestId ?? stableId('storm', now()));
      const timeZone = typeof input.timeZone === 'string' ? input.timeZone : 'Asia/Tokyo';
      const day = typeof input.date === 'string' ? input.date : calendar(new URLSearchParams({ timeZone })).dayOf(now());
      const parsed = validate(() => parseStormDeclaration(String(input.sentence ?? input.note ?? ''), day), null);
      const ref = await write(saveRule.type, requestId, validate(saveRule.schema.parse, { id: stableId('plan-rule', requestId), expectedRev: null, data: parsed.rule }), deletionWatermark);
      return { ...parsed, ruleId: ref.id, rev: ref.rev };
    },
  };
}
