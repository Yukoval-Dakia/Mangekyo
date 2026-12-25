import {
  commandId, deletionWatermark, factId, isRecord, listFactsStatus, listFactIds, readAvailable, readCommandsLog,
  readLearnerClock, snapshotFactReaders, stableId, type DbTransaction, type ExternalSourceCheck,
  type FactId, type FactSnapshot, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { deriveExamTaper } from '@mangekyo/module-plan/views/exam-taper';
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
import { loadFlowDirectorySnapshot } from '../core/record-flow.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { learnerMisconceptions } from './misconceptions.ts';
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
  needsCandidates: boolean;
  candidateRules: PlanRule[];
  examRules: readonly { id: string; date: string }[];
};

// 标题来自本人可读的概念，展示仍由教学用途和 C5 决定。暂缓传播、学科别名及上游拒绝需要完整关系。
export async function reviewTitleFlow(tx: ReadTransaction, held?: ReadonlySet<string>): ReturnType<typeof planningFlow> {
  const directHolds = held ?? await listMemoryHolds(tx);
  if (directHolds.size || (await listFactIds(tx, {
    types: ['content.asset', 'activity.workspaceEntry'], purpose: storagePurpose,
    jsonField: ['kind', 'discipline'], limit: 1,
  })).length) return planningFlow(tx, directHolds);
  const { snap: flowSnap } = await loadFlowDirectorySnapshot(tx, { directory: 'names', purpose: storagePurpose });
  return { directHolds, held: directHolds, flowSnap, causes: learnerMisconceptions(tx, directHolds) };
}

type GatherOfflinePlan = (
  tx: ReadTransaction, params: URLSearchParams, settings: ReturnType<typeof todaySettings>,
  check: ExternalSourceCheck, offline: OfflineSnapshot,
) => Promise<{
  input: { examPocketTopics?: readonly string[] }; reviewConcepts: readonly SteadyStateConcept[] | undefined;
  pocketConceptIds: readonly (string | null)[];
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
    const ids = await listFactIds(tx, { types: [planRuleType], purpose: storagePurpose, order: 'created_desc_id_desc' });
    const read = snapshotFactReaders(tx)(storagePurpose, () => true);
    await read.preloadFollowing(ids);
    for (const id of ids.reverse()) {
      const fact = await readAvailable(() => read.fact(id, { mode: 'following' }));
      if (!fact) continue;
      const rule = ruleFact.schema.parse(fact.value);
      all.push(rule);
      if (rule.kind === 'exam') examRules.push({ id: fact.ref.id, date: rule.date });
      if (!isCuriosityIsolated(fact)) candidateRules.push(rule);
    }
    return { all, candidateRules, examRules };
  };

  const offlineContext = (params: URLSearchParams, at = now(), reopeningBookmark = false) =>
    async (tx: ReadTransaction, check: ExternalSourceCheck) => {
      const calendarSettings = calendar(params, at);
      const { dayOf, ...settings } = calendarSettings;
      const day = dayOf(settings.now);
      const { candidateRules, examRules } = await readPlanRules(tx);
      const taper = deriveExamTaper(candidateRules, day);
      const needsCandidates = Boolean(taper && taper.stage !== 'exam_day');
      // 书签落笔须按原期次完整重开计划依据，仍只在写锁外准备。
      const flow = await (needsCandidates || reopeningBookmark ? planningFlow(tx) : reviewTitleFlow(tx));
      const empty = {
        day, ...settings, sourceIds: [], goalText: null, ruleDirectives: [], mistakeCrystals: [], reviewTopics: [], ownWordsByConcept: {},
      };
      let gathered;
      try {
        gathered = await gatherToday(tx, params, calendarSettings, check, { flow, candidateRules, examRules, needsCandidates });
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
        day, ...settings, ...gathered.c5Signals, ownWordsByConcept,
        examTaperTopics: { pocketTopics, pocketConceptIds: gathered.pocketConceptIds },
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
  const commute = async (tx: ReadTransaction, check: ExternalSourceCheck, params: URLSearchParams, replayAt?: string) => {
    const at = replayAt ?? now();
    const context = await offlineContext(params, at, replayAt !== undefined)(tx, check);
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
    const version = stableId(
      'PK3', tx.learner, ctx.timeZone, await deletionWatermark(tx), await sourceAuthority(tx, ctx), JSON.stringify(sheet),
    );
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
        const ids = [...scan].map(suffix => pocketNoteKey(suffix).cmdKey);
        const recorded = new Map((await readCommandsLog(tx, { ids })).map(row => [row.id, row]));
        if (!recorded.size) return null;
        if (recorded.size !== ops.size) {
          throw new RequestError(409, '纸卡内容或授权已变化，请重新核对。', 'pocket_sheet_stale');
        }
        const notesCreated = [];
        let acknowledgment: { id: FactId; rev: Revision } | undefined;
        for (const [suffix, op] of ops) {
          const { noteId, cmdKey } = pocketNoteKey(suffix);
          const prior = recorded.get(cmdKey);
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
      const stale = () => new RequestError(409, '纸卡内容或授权已变化，请重新核对。', 'pocket_sheet_stale');
      // 只保留本次命令的版本与标记归属证明，不缓存纸卡、计划或授权结论。
      // prepareWrite 在远端核验后再次进入准备阶段。相同学习者时钟下逐个重验原见证，
      // 内核还会在写锁下复验见证、删除水位与时钟。任何本地变化都需重新选卡。
      type Binding = { version: string; generatedDate: string; timeZone: string };
      let pending: {
        learner: string; clock: Tick; witnesses: Set<FactSnapshot>; binding: Binding | null;
      } | undefined;
      const prepare = async (tx: ReadTransaction, check: ExternalSourceCheck) => {
        const previous = pending;
        pending = undefined;
        const clock = await readLearnerClock(tx);
        if (previous && tx.learner === previous.learner && clock === previous.clock) {
          try {
            for (const fact of previous.witnesses) await check(fact);
          } catch {
            throw stale();
          }
          return previous.binding;
        }
        const witnesses = new Set<FactSnapshot>();
        const collect: ExternalSourceCheck = async fact => {
          await check(fact);
          witnesses.add(fact);
        };
        // 备选证明的选择会改变内容，不能用必选见证的复验代替。
        let alternatives = false;
        if (check.choose) collect.choose = proofs => {
          alternatives = true;
          return check.choose!(proofs);
        };
        const sheet = await pocket(params)(tx, collect);
        const titles = new Map(sheet.panels.flatMap(panel => panel.items.map(row => [row.code, row.title] as const)));
        const { version, generatedDate, timeZone } = sheet;
        const binding = canonicalMarks.every(m => titles.get(m.code) === m.topic) ? { version, generatedDate, timeZone } : null;
        if (!alternatives && witnesses.size) pending = { learner: tx.learner, clock, witnesses, binding };
        return binding;
      };
      return host.preparedWrite(wm, prepare, async (tx, sheet) => {
        if (new Set(canonicalMarks.map(m => m.code)).size !== canonicalMarks.length)
          throw new RequestError(409, '纸卡内容或授权已变化，请重新核对。', 'pocket_sheet_stale');
        const replayed = await expectedReceipt(tx);
        if (replayed) return replayed;
        const current = calendar(params);
        if (!sheet || current.timeZone !== sheet.timeZone || current.dayOf(current.now) !== sheet.generatedDate ||
            sheet.version !== input.version || sheet.generatedDate !== input.generatedDate) throw stale();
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
