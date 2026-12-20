import {
  commandId, deletionWatermark, factId, isRecord, listFactsStatus, readFactCollection, readRecordedCommand,
  stableId, type DbTransaction, type ExternalSourceCheck, type FactId, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import {
  buildCommuteAudioBriefing, buildPocketCheatSheetData, parsePocketCardMarks, reconcilePocketCardMarks,
  renderPocketCheatSheetHtml, type PocketCardMark,
} from '@mangekyo/module-plan/views/offline-deliverables';
import { checkPack } from '@mangekyo/module-plan/views/offline-pack';
import type { SteadyStateConcept } from '@mangekyo/module-plan/views/transfer-bridge';
import { projectOfflineTopics } from '@mangekyo/module-plan/views/organizer-slice';
import ruleFact from '@mangekyo/module-plan/facts/rule';
import { planRuleType, type PlanRule } from '@mangekyo/module-plan/views/rules';
import type { TodayC5Signals } from '@mangekyo/module-plan/views/today-c5-signals';
import { integer, safeTimeZone } from '@mangekyo/module-plan/views/validation';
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

const defaultTimeZone = () => safeTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone, 'Asia/Shanghai');

function normalizeCalendarParams(params: URLSearchParams) {
  const next = new URLSearchParams(params);
  if (next.get('mode') === 'roam') next.set('mode', 'any');
  next.set('timeZone', safeTimeZone(next.get('timeZone') ?? undefined, defaultTimeZone()));
  return next;
}

const POCKET_SCAN_CODES = ['PK-01', 'PK-02', 'PK-03', 'PK-04', 'PK-05', 'PK-06', 'PK-07', 'PK-08', 'PK-09'] as const;

function canonicalizePocketMarks(marks: readonly PocketCardMark[]): PocketCardMark[] {
  return marks
    .map(item => ({ code: item.code.trim().toUpperCase(), topic: item.topic.trim(), mark: item.mark }))
    .sort((a, b) =>
      a.code < b.code ? -1 : a.code > b.code ? 1
        : a.topic < b.topic ? -1 : a.topic > b.topic ? 1
          : a.mark < b.mark ? -1 : a.mark > b.mark ? 1 : 0,
    );
}

export function openOrganizerReview(
  host: ReturnType<typeof openStudioEndpointHost>, now: () => string,
  gatherToday: GatherOfflinePlan, saveNote: (
    tx: DbTransaction, requestId: string, draft: { title: string; markdown: string }, wm: string,
  ) => Promise<{ id: FactId; rev: Revision }>,
) {
  const calendar = (params: URLSearchParams, at = now()) => validate(
    p => todaySettings(p, at),
    normalizeCalendarParams(params),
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
        reviewTopics: projectOfflineTopics(
          concepts, gathered.c5Signals.refusalScope ?? gathered.c5Signals.refusedTopics,
          ownWordsByConcept, pocketTopics,
        ),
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
      if (wm === undefined || wm !== input.deletionWatermark ||
          (input.timeZone !== undefined && typeof input.timeZone !== 'string'))
        throw new RequestError(400, '请重新打开纸卡。');
      const reqId = endpointRequestId(input);
      const marks = validate(parsePocketCardMarks, input.marks);
      const canonicalMarks = canonicalizePocketMarks(marks);
      const zone = safeTimeZone(typeof input.timeZone === 'string' ? input.timeZone : undefined, defaultTimeZone());
      const params = new URLSearchParams({ timeZone: zone });
      const res = reconcilePocketCardMarks(canonicalMarks);
      const pocketNoteKey = (suffix: string) => {
        const noteReqId = stableId('pocket-note', reqId, suffix);
        return {
          noteId: factId(stableId('organizer-note', noteReqId)),
          cmdKey: commandId(stableId('organizer-command', 'activity.organizerCreateNote', noteReqId)),
        };
      };
      const expectedReceipt = async (tx: DbTransaction) => {
        const date = typeof input.generatedDate === 'string' ? input.generatedDate : '';
        const ver = typeof input.version === 'string' ? input.version : '';
        const prefix = `${date} · 版次 ${ver.slice(0, 10)}\n\n`;
        const ops = new Map<string, {
          title: string; markdown: string; item?: (typeof res.flaggedFollowUps)[number];
        }>();
        for (const item of res.flaggedFollowUps) {
          ops.set(item.code, { title: item.noteTitle.trim(), markdown: prefix + item.noteMarkdown, item });
        }
        if (res.ackMarkdown) {
          ops.set('ack', { title: `口袋卡已看完 · ${date}`.trim(), markdown: prefix + res.ackMarkdown });
        }
        const scan = new Set<string>(['ack', ...POCKET_SCAN_CODES, ...ops.keys()]);
        const recorded = new Map<string, Awaited<ReturnType<typeof readRecordedCommand>>>();
        for (const suffix of scan) {
          const prior = await readRecordedCommand(tx, pocketNoteKey(suffix).cmdKey);
          if (prior) recorded.set(suffix, prior);
        }
        if (!recorded.size) return null;
        if (recorded.size !== ops.size) {
          throw new RequestError(409, '纸卡内容或授权已变化，请重新核对。', 'pocket_sheet_stale');
        }
        const notesCreated = [];
        let acknowledgment: { id: FactId; rev: Revision } | undefined;
        for (const [suffix, op] of ops) {
          const prior = recorded.get(suffix);
          const { noteId } = pocketNoteKey(suffix);
          const stored = isRecord(prior?.input) && isRecord(prior.input.input) ? prior.input.input : null;
          const wrote = isRecord(prior?.receipt) && Array.isArray(prior.receipt.wrote)
            ? prior.receipt.wrote[0] as { id?: unknown; rev?: unknown } | undefined : undefined;
          const live = prior?.state === 'done'
            ? await host.readOrNull(tx, storagePurpose, noteId, { mode: 'following' }) : undefined;
          if (!prior || prior.type !== 'activity.organizerCreateNote' || prior.state !== 'done' || !live ||
              !stored || stored.id !== noteId || stored.title !== op.title || stored.markdown !== op.markdown ||
              wrote?.id !== noteId || typeof wrote.rev !== 'number') {
            throw new RequestError(409, '纸卡内容或授权已变化，请重新核对。', 'pocket_sheet_stale');
          }
          const saved = { id: noteId, rev: wrote.rev as Revision };
          if (op.item) {
            notesCreated.push({ ...saved, code: op.item.code, topic: op.item.topic, title: op.item.noteTitle });
          } else {
            acknowledgment = saved;
          }
        }
        return {
          stabilizedCount: res.stabilizedTopics.length, flaggedCount: res.flaggedFollowUps.length,
          notesCreated, ...(acknowledgment ? { acknowledgment } : {}), summary: res.summary,
        };
      };
      return host.preparedWrite(wm, pocket(params), async (tx, sheet) => {
        if (new Set(canonicalMarks.map(m => m.code)).size !== canonicalMarks.length)
          throw new RequestError(409, '纸卡内容或授权已变化，请重新核对。', 'pocket_sheet_stale');
        const replayed = await expectedReceipt(tx);
        if (replayed) return replayed;
        const current = calendar(params);
        const titles = new Map(sheet.panels.flatMap(panel => panel.items.map(row => [row.code, row.title] as const)));
        if (current.dayOf(current.now) !== sheet.generatedDate || sheet.version !== input.version ||
            sheet.generatedDate !== input.generatedDate || canonicalMarks.some(m => titles.get(m.code) !== m.topic))
          throw new RequestError(409, '纸卡内容或授权已变化，请重新核对。', 'pocket_sheet_stale');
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
      });
    },
    commuteAudio: (params: URLSearchParams) => host.readGuarded((tx, check) => commute(tx, check, params)),
  };
  return { calendar, readPlanRules, deliverables, openBookmark };
}
