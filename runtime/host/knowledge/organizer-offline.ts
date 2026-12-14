import {
  deletionWatermark, isRecord, listFactsStatus, stableId, readFactCollection, type ExternalSourceCheck,
  type FactId, type ReadTransaction, type Revision,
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
) => Promise<NonNullable<Parameters<typeof projectOfflineExamTopics>[3]> & { c5Signals: TodayC5Signals; examSourceIds: readonly string[] }>;

export function openOrganizerReview(
  host: ReturnType<typeof openStudioEndpointHost>, now: () => string,
  dailyMistakeCrystals: (
    tx: ReadTransaction, check: ExternalSourceCheck, signals: TodayC5Signals,
    flow: OfflineSnapshot['flow'], graph: OfflineSnapshot['graphSources'],
  ) => Promise<TodayC5Signals['mistakeCrystals']>,
  gatherToday: GatherOfflinePlan, saveNote: (input: unknown, wm?: string) => Promise<{ id: FactId; rev: Revision }>,
) {
  const calendar = (params: URLSearchParams, at = now()) => validate(
    p => todaySettings(p, at),
    params.get('mode') === 'roam' ? new URLSearchParams([...params].filter(([k]) => k !== 'mode').concat([['mode', 'any']])) : params,
  );

  const readPlanRules = async (tx: ReadTransaction) => {
    const all: PlanRule[] = [];
    const candidateRules: PlanRule[] = [];
    const examRules: { id: string; date: string }[] = [];
    for await (const fact of readFactCollection(tx, host.read(tx, storagePurpose), [planRuleType])) {
      const rule = ruleFact.schema.parse(fact.value);
      all.push(rule);
      if (rule.kind === 'exam') examRules.push({ id: fact.ref.id, date: rule.date });
      if (!isCuriosityIsolated(fact)) candidateRules.push(rule);
    }
    return { all, candidateRules, examRules };
  };

  const offlineContext = (params: URLSearchParams, at = now()) =>
    async (tx: ReadTransaction, check: ExternalSourceCheck) => {
      const calendarSettings = calendar(params, at);
      const { dayOf, ...settings } = calendarSettings;
      const day = dayOf(settings.now);
      const [flow, { all, candidateRules, examRules }] = await Promise.all([planningFlow(tx), readPlanRules(tx)]);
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
      const sourceIds = assembled.witnesses.map(w => w.id);
      if (exam) for (const rule of examRules) if (rule.date === exam.policy.date) sourceIds.push(rule.id);
      const offline = { day, ...settings, ...signals, weakTopics, ownWordsByConcept, sourceIds };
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
          sourceIds: [...sourceIds, ...gathered.examSourceIds, ...(gathered.reviewConcepts ?? []).map(c => c.conceptId)],
          examTaperTopics: projectOfflineExamTopics(exam, graphSources, signals.refusedTopics, gathered),
        };
      } catch (error) {
        console.warn('离线复习主题无法筛选，采用考试范围。', error instanceof RequestError ? error.status : 'unavailable');
        return { ...offline, mistakeCrystals: [], examTaperTopics: projectOfflineExamTopics(exam, graphSources, signals.refusedTopics) };
      }
    };

  // 以原播出时间还原跨日缓存，依据和授权始终取当前事务。
  const commute = async (tx: ReadTransaction, check: ExternalSourceCheck, params: URLSearchParams, at = now()) => {
    const context = await offlineContext(params, at)(tx, check);
    const audio = buildCommuteAudioBriefing(context);
    const watermark = await deletionWatermark(tx);
    // 期次由整期的选材决定。撤权再授权后，即使段落文字恢复，也不能接受旧缓存。
    const sources = new Set<string>([
      ...context.sourceIds,
      ...context.weakTopics.map(t => t.id),
      ...context.mistakeCrystals.flatMap(c => c.conceptId ? [c.conceptId] : []),
    ]);
    const statuses = await listFactsStatus(tx, [...sources]);
    const epochs = new Map<string, string>(statuses.map(row => [row.id, row.accessEpoch]));
    const authority = stableId('commute-sources', JSON.stringify([...sources].sort().map(id => [id, epochs.get(id)])));
    const bookmarks = Object.fromEntries(audio.segments.map(segment => {
      const { segmentId, title, spokenText } = segment;
      const requestId = 'commute_' + stableId('bookmark', tx.learner, watermark, audio.version, segmentId);
      // 正文和授权只用于复核缓存，不改变同段笔记的身份。开场的时段问候可以变化。
      const basis = stableId('commute-basis', requestId, authority, title,
        segment.kind === 'intro' ? context.goalText ?? '' : spokenText);
      const commute = { segmentId, timeZone: context.timeZone, at, basis };
      return [segmentId, { requestId, deletionWatermark: watermark, commute }];
    }));
    return { ...audio, bookmarks };
  };

  const openBookmark = (raw: unknown, requestId: string) => {
    if (!isRecord(raw) || typeof raw.timeZone !== 'string' || typeof raw.segmentId !== 'string' ||
        typeof raw.at !== 'string' || !Number.isFinite(Date.parse(raw.at)) || typeof raw.basis !== 'string')
      throw new RequestError(400, '请重新打开这期串讲。');
    const { timeZone, segmentId, at, basis } = raw;
    return async (tx: ReadTransaction, check: ExternalSourceCheck) => {
      const audio = await commute(tx, check, new URLSearchParams({ timeZone }), at);
      const segment = audio.segments.find(s => s.segmentId === segmentId);
      const bookmark = audio.bookmarks[segmentId];
      if (!segment || bookmark?.requestId !== requestId || bookmark.commute.basis !== basis)
        throw new RequestError(410, '这段串讲已失效，请重新打开。');
      return { title: ('通勤书签 · ' + segment.title).slice(0, 200), markdown: segment.spokenText.trim() || segment.title };
    };
  };

  const deliverables = {
    pocketCheatsheet: async (params: URLSearchParams) => {
      const ctx = await host.readGuarded(offlineContext(params));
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
    commuteAudio: (params: URLSearchParams) => host.readGuarded((tx, check) => commute(tx, check, params)),
  };
  return { calendar, readPlanRules, deliverables, openBookmark };
}
