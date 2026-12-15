import {
  deletionWatermark, isRecord, listFactsStatus, stableId, readFactCollection, type ExternalSourceCheck,
  type DbTransaction, type FactId, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import {
  buildCommuteAudioBriefing, buildPocketCheatSheetData, parsePocketCardMarks, reconcilePocketCardMarks,
  renderPocketCheatSheetHtml,
} from '@mangekyo/module-plan/views/offline-deliverables';
import { checkPack } from '@mangekyo/module-plan/views/offline-pack';
import type { SteadyStateConcept } from '@mangekyo/module-plan/views/transfer-bridge';
import { projectOfflineTopics } from '@mangekyo/module-plan/views/organizer-slice';
import ruleFact from '@mangekyo/module-plan/facts/rule';
import { planRuleType, type PlanRule } from '@mangekyo/module-plan/views/rules';
import type { TodayC5Signals } from '@mangekyo/module-plan/views/today-c5-signals';
import { integer } from '@mangekyo/module-plan/views/validation';
import { todaySettings } from '../core/activity-requests.ts';
import { endpointRequestId, type openStudioEndpointHost, RequestError } from '../core/endpoint-kit.ts';
import { parseRequest } from '../core/identity.ts';
import { personalTakeaways } from './personal-takeaways.ts';
import { planningFlow, teachingConcept } from './organizer-planning.ts';

export const validate = <I, V>(parse: (input: I) => V, input: I): V => parseRequest(() => parse(input), '内容格式无效。');

export function parseOfflinePackSubmit(input: Record<string, unknown>) {
  if (input.actor !== undefined || input.consent !== 'teaching') throw new Error('请确认保存本次学习记录。');
  const idOfPack = typeof input.id === 'string' ? input.id : '';
  return checkPack(idOfPack, integer(input.rev, 1, 2147483647), integer(input.choice, 0, 2147483647));
}

export type OfflineSnapshot = {
  flow: Awaited<ReturnType<typeof planningFlow>>;
  candidateRules: PlanRule[];
  examRules: readonly { id: string; date: string }[];
};

type GatherOfflinePlan = (
  tx: ReadTransaction, params: URLSearchParams, settings: ReturnType<typeof todaySettings>,
  check: ExternalSourceCheck, offline: OfflineSnapshot,
) => Promise<{
  input: { examPocketTopics?: readonly string[] }; reviewConcepts: readonly SteadyStateConcept[] | undefined;
  c5Signals: TodayC5Signals; paused: boolean; reviewSourceIds: ReadonlySet<string>;
  assembled: { witnesses: readonly { id: string }[] };
}>;

export function openOrganizerReview(
  host: ReturnType<typeof openStudioEndpointHost>, now: () => string,
  gatherToday: GatherOfflinePlan, saveNote: (
    tx: DbTransaction, requestId: string, draft: { title: string; markdown: string }, wm: string,
  ) => Promise<{ id: FactId; rev: Revision }>,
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
      const [flow, { candidateRules, examRules }] = await Promise.all([planningFlow(tx), readPlanRules(tx)]);
      const empty = {
        day, ...settings, sourceIds: [], goalText: null, ruleDirectives: [], mistakeCrystals: [], reviewTopics: [], ownWordsByConcept: {},
      };
      let gathered;
      try {
        gathered = await gatherToday(tx, params, calendarSettings, check, { flow, candidateRules, examRules });
      } catch (error) {
        console.warn('离线复习依据不可用。', error instanceof RequestError ? error.status : 'unavailable');
        return empty;
      }
      if (gathered.paused || gathered.c5Signals.carePaused) return empty;
      const concepts = gathered.reviewConcepts ?? [];
      // 口诀只供本人查看，不进入计划输入、C5 或云端朗读。
      const allowed = new Set(concepts.map(c => c.conceptId));
      // 考试日没有第二折复习项，第一折已核实的错因仍可关联本人的口诀。
      for (const { conceptId } of gathered.c5Signals.mistakeCrystals) {
        if (conceptId && teachingConcept(flow.flowSnap, conceptId)) allowed.add(conceptId);
      }
      const latest = await personalTakeaways(tx, allowed, flow.held);
      const ownWordsByConcept = Object.fromEntries([...latest].map(([id, entry]) => [id, entry.text]));
      const pocketTopics = gathered.input.examPocketTopics ?? [];
      return {
        sourceIds: [
          ...gathered.assembled.witnesses.map(w => w.id), ...gathered.reviewSourceIds, ...allowed,
          ...[...latest.values()].flatMap(entry => [entry.anchor.id, entry.attemptId, entry.paperId]),
        ],
        day, ...settings, ...gathered.c5Signals, ownWordsByConcept, examTaperTopics: { pocketTopics },
        reviewTopics: projectOfflineTopics(concepts, gathered.c5Signals.refusedTopics, ownWordsByConcept, pocketTopics),
      };
    };

  const sourceAuthority = async (tx: ReadTransaction, context: Awaited<ReturnType<ReturnType<typeof offlineContext>>>) => {
    const sources = new Set<string>([
      ...context.sourceIds,
      ...context.mistakeCrystals.flatMap(c => c.conceptId ? [c.conceptId] : []),
    ]);
    const statuses = await listFactsStatus(tx, [...sources]);
    const epochs = new Map<string, string>(statuses.map(row => [row.id, row.accessEpoch]));
    return stableId('commute-sources', JSON.stringify([...sources].sort().map(id => [id, epochs.get(id)])));
  };

  // 以原播出时间还原跨日缓存，依据和授权始终取当前事务。
  const commute = async (tx: ReadTransaction, check: ExternalSourceCheck, params: URLSearchParams, at = now()) => {
    const context = await offlineContext(params, at)(tx, check);
    const audio = buildCommuteAudioBriefing(context);
    const watermark = await deletionWatermark(tx);
    // 期次由整期的选材决定。撤权再授权后，即使段落文字恢复，也不能接受旧缓存。
    const authority = await sourceAuthority(tx, context);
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

  const pocket = (params: URLSearchParams) => async (tx: ReadTransaction, check: ExternalSourceCheck) => {
    const ctx = await offlineContext(params)(tx, check);
    const sheet = buildPocketCheatSheetData({ ...ctx, playbookTips: ctx.ruleDirectives });
    const version = stableId('PK3', tx.learner, await deletionWatermark(tx), await sourceAuthority(tx, ctx), JSON.stringify(sheet));
    return { ...sheet, timeZone: ctx.timeZone, version };
  };

  const deliverables = {
    pocketCheatsheet: async (params: URLSearchParams) => {
      const data = await host.readGuarded(pocket(params));
      if (params.get('format') !== 'html') return { data };
      const { paperMarker } = await import('@mangekyo/executor-document-extraction/pdf-return-extractor-export');
      const markers = new Map(data.panels.flatMap(panel => panel.items.map(({ code }) =>
        [code, paperMarker(`PK3:${data.version}:${code}`)] as const)));
      return { html: renderPocketCheatSheetHtml(data, { version: data.version, markers }), data };
    },
    reconcilePocketCheatsheet: async (input: Record<string, unknown>, wm?: string) => {
      if (wm === undefined || wm !== input.deletionWatermark || typeof input.timeZone !== 'string')
        throw new RequestError(400, '请重新打开纸卡。');
      const reqId = endpointRequestId(input);
      const marks = validate(parsePocketCardMarks, input.marks);
      const read = pocket(new URLSearchParams({ timeZone: input.timeZone }));
      const verify = async (tx: ReadTransaction, check: ExternalSourceCheck) => {
        const sheet = await read(tx, check);
        const titles = new Map(sheet.panels.flatMap(panel => panel.items.map(row => [row.code, row.title] as const)));
        if (sheet.version !== input.version || sheet.generatedDate !== input.generatedDate ||
            new Set(marks.map(m => m.code)).size !== marks.length || marks.some(m => titles.get(m.code) !== m.topic))
          throw new RequestError(409, '纸卡内容或授权已变化，请重新核对。', 'pocket_sheet_stale');
        return sheet;
      };
      return host.offlineGuarded(
        () => reconcilePocketCardMarks(marks),
        async (tx, check) => { await verify(tx, check); },
        async (tx, check, res) => {
          const sheet = await verify(tx, check);
          const save = (suffix: string, title: string, markdown: string) =>
            saveNote(tx, stableId('pocket-note', reqId, suffix), {
              title, markdown: `${sheet.generatedDate} · 版次 ${sheet.version.slice(0, 10)}\n\n${markdown}`,
            }, wm);
          const notesCreated = [];
          for (const item of res.flaggedFollowUps) {
            const saved = await save(item.code, item.noteTitle, item.noteMarkdown);
            notesCreated.push({ ...saved, code: item.code, topic: item.topic, title: item.noteTitle });
          }
          const acknowledgment = res.ackMarkdown
            ? await save('ack', `口袋卡已看完 · ${sheet.generatedDate}`, res.ackMarkdown) : undefined;
          return {
            stabilizedCount: res.stabilizedTopics.length, flaggedCount: res.flaggedFollowUps.length,
            notesCreated, ...(acknowledgment ? { acknowledgment } : {}), summary: res.summary,
          };
        },
      )(input, wm);
    },
    commuteAudio: (params: URLSearchParams) => host.readGuarded((tx, check) => commute(tx, check, params)),
  };
  return { calendar, readPlanRules, deliverables, openBookmark };
}
