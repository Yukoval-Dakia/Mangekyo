import {
  readFactCollection, type ExternalSourceCheck, type FactId, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { collectGraphConceptSources } from '@mangekyo/module-learner/views/record-flow';
import {
  buildCommuteAudioBriefing, buildPocketCheatSheetData, parsePocketCardMarks, reconcilePocketCardMarks,
  renderPocketCheatSheetHtml,
} from '@mangekyo/module-plan/views/offline-deliverables';
import { checkPack } from '@mangekyo/module-plan/views/offline-pack';
import { projectOfflineExamTopics, projectOfflineTopics } from '@mangekyo/module-plan/views/organizer-slice';
import ruleFact from '@mangekyo/module-plan/facts/rule';
import { planRuleType, type PlanRule } from '@mangekyo/module-plan/views/rules';
import { extractTodaySignalsFromC5, type TodayC5Signals } from '@mangekyo/module-plan/views/today-c5-signals';
import { integer } from '@mangekyo/module-plan/views/validation';
import { todaySettings } from '../core/activity-requests.ts';
import { endpointRequestId, type openStudioEndpointHost, RequestError } from '../core/endpoint-kit.ts';
import { parseRequest } from '../core/identity.ts';
import { examDisciplines } from './exam-disciplines.ts';
import { personalTakeaways } from './personal-takeaways.ts';
import { planningFlow, assembleTodayC5, teachingConcept } from './organizer-planning.ts';

export const validate = <I, V>(parse: (input: I) => V, input: I): V => parseRequest(() => parse(input), '内容格式无效。');

export function parseOfflinePackSubmit(input: Record<string, unknown>) {
  if (input.actor !== undefined || input.consent !== 'teaching') throw new Error('请确认保存本次学习记录。');
  const idOfPack = typeof input.id === 'string' ? input.id : '';
  return checkPack(idOfPack, integer(input.rev, 1, 2147483647), integer(input.choice, 0, 2147483647));
}

export type OfflineSnapshot = {
  flow: Awaited<ReturnType<typeof planningFlow>>;
  candidateRules: PlanRule[];
  graphSources: ReturnType<typeof collectGraphConceptSources>;
  assembled: Awaited<ReturnType<typeof assembleTodayC5>>;
  signals: TodayC5Signals;
};

type GatherOfflinePlan = (
  tx: ReadTransaction, params: URLSearchParams, settings: ReturnType<typeof todaySettings>,
  check: ExternalSourceCheck, offline: OfflineSnapshot,
) => Promise<NonNullable<Parameters<typeof projectOfflineExamTopics>[3]> & { c5Signals: TodayC5Signals }>;

export function openOrganizerReview(
  host: ReturnType<typeof openStudioEndpointHost>, now: () => string,
  dailyMistakeCrystals: (
    tx: ReadTransaction, check: ExternalSourceCheck, signals: TodayC5Signals,
    flow: OfflineSnapshot['flow'], graph: OfflineSnapshot['graphSources'],
  ) => Promise<TodayC5Signals['mistakeCrystals']>,
  gatherToday: GatherOfflinePlan, saveNote: (input: unknown, wm?: string) => Promise<{ id: FactId; rev: Revision }>,
) {
  const calendar = (params: URLSearchParams) => validate(
    p => todaySettings(p, now()),
    params.get('mode') === 'roam' ? new URLSearchParams([...params].filter(([k]) => k !== 'mode').concat([['mode', 'any']])) : params,
  );

  const readPlanRules = async (tx: ReadTransaction) => {
    const all: PlanRule[] = [];
    const candidateRules: PlanRule[] = [];
    for await (const fact of readFactCollection(tx, host.read(tx, storagePurpose), [planRuleType])) {
      const rule = ruleFact.schema.parse(fact.value);
      all.push(rule);
      if (!isCuriosityIsolated(fact)) candidateRules.push(rule);
    }
    return { all, candidateRules };
  };

  const loadOfflineContext = (params: URLSearchParams) =>
    host.readGuarded(async (tx, check) => {
      const calendarSettings = calendar(params);
      const { dayOf, ...settings } = calendarSettings;
      const day = dayOf(settings.now);
      const [flow, { all, candidateRules }] = await Promise.all([planningFlow(tx), readPlanRules(tx)]);
      const { held, flowSnap } = flow;
      const assembled = await assembleTodayC5(tx, settings.now, settings.timeZone, flowSnap.suppressedConceptIds);
      const disciplines = examDisciplines(flowSnap);
      const graphSources = collectGraphConceptSources(flowSnap).filter(s => !held.has(s.id)).map(disciplines.concept);
      const rawSignals = extractTodaySignalsFromC5(assembled);
      const signals = { ...rawSignals, refusedTopics: disciplines.refused(rawSignals.refusedTopics) };
      const { weakTopics, exam } = projectOfflineTopics(
        day, all.map(disciplines.rule), graphSources.filter(s => teachingConcept(flowSnap, s.id)),
        signals.refusedTopics, flowSnap.suppressedConceptTitles,
      );
      // 只注入两份个人交付物，绝不回传到 C5 或 gatherToday。held 已含 suppressedConceptIds。
      const latest = await personalTakeaways(tx, new Set(graphSources.map(s => s.id)), held);
      const ownWordsByConcept = Object.fromEntries([...latest].map(([id, entry]) => [id, entry.text]));
      const offline = { day, ...settings, ...signals, weakTopics, ownWordsByConcept };
      if (!exam) {
        const mistakeCrystals = await dailyMistakeCrystals(tx, check, signals, flow, graphSources);
        return { ...offline, mistakeCrystals };
      }
      try {
        const gathered = await gatherToday(tx, params, calendarSettings, check, {
          flow, graphSources, assembled, signals, candidateRules: candidateRules.map(disciplines.rule),
        });
        return {
          ...offline, mistakeCrystals: gathered.c5Signals.mistakeCrystals,
          examTaperTopics: projectOfflineExamTopics(exam, graphSources, signals.refusedTopics, gathered),
        };
      } catch (error) {
        console.warn('离线复习主题无法筛选，采用考试范围。', error instanceof RequestError ? error.status : 'unavailable');
        return { ...offline, mistakeCrystals: [], examTaperTopics: projectOfflineExamTopics(exam, graphSources, signals.refusedTopics) };
      }
    });

  const deliverables = {
    pocketCheatsheet: async (params: URLSearchParams) => {
      const ctx = await loadOfflineContext(params);
      const data = buildPocketCheatSheetData({ ...ctx, weakConcepts: ctx.weakTopics, playbookTips: ctx.ruleDirectives });
      return params.get('format') === 'html' ? { html: renderPocketCheatSheetHtml(data), data } : { data };
    },
    reconcilePocketCheatsheet: async (input: Record<string, unknown>, wm?: string) => {
      const reqId = endpointRequestId(input);
      const res = reconcilePocketCardMarks(validate(parsePocketCardMarks, input.marks));
      const notesCreated = [];
      for (const [i, item] of res.flaggedFollowUps.entries()) {
        const suffix = (item.code || String(i)).replace(/[^A-Za-z0-9_-]/g, '');
        const saved = await saveNote(
          { requestId: `${reqId.slice(0, 72)}_flag_${suffix}`, title: item.noteTitle, markdown: item.noteMarkdown }, wm,
        );
        notesCreated.push({ ...saved, code: item.code, topic: item.topic, title: item.noteTitle });
      }
      const acknowledgment = res.ackMarkdown
        ? await saveNote(
            { requestId: `${reqId.slice(0, 88)}_ack`, title: `口袋卡已看完 · ${now().slice(0, 10)}`, markdown: res.ackMarkdown }, wm,
          )
        : undefined;
      return {
        stabilizedCount: res.stabilizedTopics.length, flaggedCount: res.flaggedFollowUps.length,
        notesCreated, ...(acknowledgment ? { acknowledgment } : {}), summary: res.summary,
      };
    },
    commuteAudio: async (params: URLSearchParams) => buildCommuteAudioBriefing(await loadOfflineContext(params)),
  };
  return { calendar, readPlanRules, deliverables };
}
