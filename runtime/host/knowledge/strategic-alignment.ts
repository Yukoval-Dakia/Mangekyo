import { randomUUID } from 'node:crypto';
import {
  commandId, isKernelErrorKind, readCurrentValueDerivations, readEffectReceipt, readObjectCatalog, readRecordedCommand,
  recordCompletedEffect,
  type CommandReceipt, type Db, type Json, type LearnerId, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import { intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import {
  inferSchoolPulseMetadataFromText, normalizeSchoolPulseMeta, type PaperPageRouteEntry, type SchoolChapterEntry,
} from '@mangekyo/module-capture/views/vision-paper-ocr';
import { runPacketTriage, type PacketKcMastery, type PacketQuestionItem } from '@mangekyo/module-content/views/packet-triage';
import { materialType } from '@mangekyo/module-content/views/text-material';
import { assetType, textbookPageType } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { parseProbInterval, wideMasteryInterval } from '@mangekyo/module-learner/views/mastery';
import { campaignArcType, normalizeCampaignArcPhase } from '@mangekyo/module-plan/views/campaign-arc';
import { subjectPostureType } from '@mangekyo/module-plan/views/capacity-ledger';
import { planRuleType } from '@mangekyo/module-plan/views/rules';
import type {
  ChapterSequenceUnit, KnownPrereqMastery, RecentSchoolIngest, SchoolPulseResult,
} from '@mangekyo/module-plan/views/school-pulse';
import {
  ALIGNMENT_UNDO_WINDOW_MS, alignmentDecisionType, extractStrategicStateFromFacts, projectStrategicAlignment,
  StrategicInputError, type RawStrategicFactRow, type StrategicAlignmentAction, type StrategicAlignmentSnapshot,
} from '@mangekyo/module-plan/views/strategic-alignment';
import { asRecord as asObj, DAY_MS, trimmedStr as str } from '@mangekyo/module-plan/views/validation';
import { getStrategicBlankScopeIds, triagePolicyType } from '@mangekyo/module-plan/views/triage-policy';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { RoutePack } from '../core/context.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { stableId, studioHost, studioLearner, studioModule, ulidExact } from '../core/identity.ts';
import { buildPaperPageRouteSummary, type PaperPageRouteSummaryItem } from './packet-triage.ts';

const [saveCommand, undoCommand] = ['plan.saveStrategicAlignment', 'plan.undoStrategicAlignment'] as const;
const FACT_TYPES = new Set<string>([campaignArcType, triagePolicyType, subjectPostureType, alignmentDecisionType, planRuleType]);
const INGEST_TYPES = [captureSourceType, intakeFactType, materialType, workbookAttemptType];
const jumpUndo = (token: string) => ({
  ownerKind: 'session' as const, ownerId: 'school-pulse', label: 'restore-extra-drill', stepKey: token,
});
const GRAPH_TYPES = new Set<string>([knowledgeEdgeType, textbookPageType, assetType]);
export type SchoolPaperPageRoute = PaperPageRouteSummaryItem & {
  readonly materialId: string; readonly triageId: string; readonly title: string;
};
export type StrategicAlignmentHostSnapshot = Omit<StrategicAlignmentSnapshot, 'schoolPulse'> & {
  readonly schoolPulse: SchoolPulseResult & { readonly paperPageRoutes: readonly SchoolPaperPageRoute[] };
  readonly paperPageRoutes: readonly SchoolPaperPageRoute[];
};
type StrategicWriteTarget = { readonly type: string; readonly id: string; readonly patch: Record<string, unknown> };
type CompanionUndoRef = { readonly id: string; readonly rev: number };
type RouteSource = {
  readonly materialId: string; readonly title: string; readonly chapterId: string; readonly ingestedAt: string;
  readonly routes: readonly PaperPageRouteEntry[]; readonly questions: readonly Record<string, unknown>[];
};
const arr = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);
const SCENE_SOURCE_KIND = { homework_sheet: 'homework', blackboard: 'notes', exam_paper: 'paper' } as const;
function* schoolSources(rows: readonly RawStrategicFactRow[]) {
  const intakeByMat = new Map<string, Record<string, unknown>>();
  const materialIds = new Set<string>();
  for (const { id, type, data } of rows) {
    if (type === intakeFactType && str(data.materialId)) intakeByMat.set(str(data.materialId), data);
    if (type === materialType) materialIds.add(id);
  }
  for (const { id, type, data } of rows) {
    if (type === captureSourceType) {
      if (data.workbookAttachment || !arr(data.originals).length) continue;
      if (data.kind !== 'photo' && data.kind !== 'pdf' && data.kind !== 'paper-return') continue;
      yield { id, matId: id, d: data, envelope: data, intake: undefined };
      continue;
    }
    // 交入记录保存原件和识别结果，配对的材料卡保存交入时间。转成练习卷后仍只算这份原件。
    const intake = type === materialType ? intakeByMat.get(id) : type === intakeFactType ? data : undefined;
    if (!intake || (type === intakeFactType && materialIds.has(str(intake.materialId)))) continue;
    const media = str(asObj(intake.original).mediaType);
    if (!media.startsWith('image/') && media !== 'application/pdf') continue;
    yield { id, matId: str(intake.materialId) || id, d: data, envelope: asObj(intake.envelope), intake };
  }
}

function schoolIngest(d: Record<string, unknown>, envelope: Record<string, unknown>, intake?: Record<string, unknown>) {
  const title = str(d.title) || str(intake?.title) || str(asObj(envelope.unit).title);
  const ingestedAt = str(d.ingestedAt) || str(d.createdAt) || str(d.savedAt) || str(envelope.recordedAt) || str(envelope.occurredAt);
  const ext = asObj(intake?.extraction ?? d.extraction);
  const drafts = asObj(ext.drafts);
  const questions = arr(drafts.questions).map(asObj);
  const body = str(ext.text) || str(d.text) ||
    arr(asObj(d.unit).blocks).map(b => str(asObj(asObj(b).body).text)).filter(Boolean).join('\n');
  const meta = normalizeSchoolPulseMeta({ ...drafts, ...ext }, inferSchoolPulseMetadataFromText(title, body));
  const chapterId = str(d.chapterId) || meta.chapterId || str(d.topic) || arr(ext.conceptTags).map(str).find(Boolean) ||
    questions.flatMap(q => arr(q.conceptTags).map(str)).find(Boolean) || title;
  return { title, ingestedAt, questions, meta, chapterId };
}

function analyzeSchoolIngests(rows: readonly RawStrategicFactRow[]) {
  const recent: RecentSchoolIngest[] = [];
  const routes = new Map<string, RouteSource>();
  const attemptStats = new Map<string, { ok: number; total: number }>();
  function recordAttempt(topic: string, feedback: readonly unknown[]) {
    if (!topic) return;
    const stats = attemptStats.get(topic) ?? { ok: 0, total: 0 };
    for (const item of feedback) {
      const result = str(asObj(item).result);
      if (result === 'correct') stats.ok++;
      if (result === 'correct' || result === 'incorrect' || result === 'partial') stats.total++;
    }
    if (stats.total) attemptStats.set(topic, stats);
  }
  let chapterSequence: readonly SchoolChapterEntry[] = [];
  // 站内答卷只提供掌握度反馈，不能证明校内练习或增加交入次数。
  for (const { type, data } of rows) {
    if (type !== workbookAttemptType) continue;
    const paper = asObj(data.paper);
    recordAttempt(str(paper.chapterId) || str(paper.topic) || str(paper.title), arr(data.feedback));
  }
  for (const { id, d, matId, envelope, intake } of schoolSources(rows)) {
    const { title, ingestedAt, questions, meta, chapterId } = schoolIngest(d, envelope, intake);
    if (!chapterSequence.length && meta.chapterSequence?.length) chapterSequence = meta.chapterSequence;
    if (meta.paperPageRoute?.length && !routes.has(matId)) {
      routes.set(matId, {
        materialId: matId, title: title || chapterId || '拍照作业', chapterId, ingestedAt, routes: meta.paperPageRoute, questions,
      });
    }
    if (meta.schoolScene === 'syllabus_toc' || !chapterId || !ingestedAt) continue;
    if (!meta.schoolScene && envelope.kind !== 'paper-return' && !questions.length && !meta.paperPageRoute?.length) continue;
    const sourceKind = meta.schoolScene ? SCENE_SOURCE_KIND[meta.schoolScene] : 'paper';
    const itemCount = questions.length ||
      meta.paperPageRoute?.reduce((n, r) => n + r.items.length, 0);
    recent.push({
      id, chapterId, ingestedAt, chapterLabel: meta.chapterTitle || title || chapterId,
      sourceKind, explicitChapter: Boolean(str(d.chapterId) || meta.chapterId), ...(itemCount ? { itemCount } : {}),
    });
  }
  return { recentIngests10d: recent, chapterSequence, routeSources: [...routes.values()], attemptStats };
}

export const extractRecentSchoolIngests = (rows: readonly RawStrategicFactRow[]): readonly RecentSchoolIngest[] =>
  analyzeSchoolIngests(rows).recentIngests10d;

function schoolChapters(graphRows: readonly RawStrategicFactRow[], syllabus: readonly SchoolChapterEntry[]) {
  const [titles, idsByTitle, prereqs] = [new Map<string, string>(), new Map<string, string>(), new Map<string, Set<string>>()];
  const tbSeq: SchoolChapterEntry[] = [];
  for (const { id, type, data } of graphRows) {
    const d = asObj(data);
    const title = str(d.title);
    if (type === assetType && title) {
      titles.set(id, title);
      idsByTitle.set(title, id);
    } else if (type === textbookPageType && title) tbSeq.push({ id: title, title });
    if (type !== knowledgeEdgeType || (d.kind !== 'prereq_of' && d.kind !== 'prerequisite')) continue;
    const from = str(asObj(d.from).id) || str(d.fromId);
    const to = str(asObj(d.to).id) || str(d.toId);
    if (!from || !to) continue;
    for (const target of [to, titles.get(to)]) {
      if (!target) continue;
      const deps = prereqs.get(target) ?? new Set<string>();
      deps.add(from);
      deps.add(titles.get(from) ?? from);
      prereqs.set(target, deps);
    }
  }
  const seq = syllabus.length ? syllabus : tbSeq.reverse();
  const prior = new Set<string>();
  const chapterSequence: ChapterSequenceUnit[] = seq.map(({ id, title }) => {
    const deps = new Set([...prior, ...(prereqs.get(id) ?? []), ...(prereqs.get(title) ?? [])]);
    prior.add(id);
    prior.add(idsByTitle.get(id) ?? id);
    return { chapterId: id, label: title, prerequisiteIds: [...deps] };
  });
  return { titles, chapterSequence };
}
function buildPulseAdditions(
  analyzed: ReturnType<typeof analyzeSchoolIngests>, graphRows: readonly RawStrategicFactRow[],
  cognitionRows: readonly unknown[], forecastRows: readonly unknown[], nowIso: string,
) {
  const { titles, chapterSequence } = schoolChapters(graphRows, analyzed.chapterSequence);
  const [weakById, kcMastery] = [new Map<string, KnownPrereqMastery>(), {} as Record<string, PacketKcMastery>];
  const probability = (primary: unknown, fallback: unknown) =>
    typeof primary === 'number' ? primary : typeof fallback === 'number' ? fallback : null;
  const record = (id: string, r: number, n: number, interval?: unknown) => {
    const label = titles.get(id) ?? id;
    const wideInterval = wideMasteryInterval(parseProbInterval(interval));
    const obs: PacketKcMastery = { kcId: id, state: 'observed', r_now: r, n_indep: Math.max(2, n || 2), wideInterval };
    kcMastery[id] = obs;
    if (label !== id) kcMastery[label] = { ...obs, kcId: label };
    if ((r < 0.75 || wideInterval) && !weakById.has(id)) {
      weakById.set(id, { conceptId: id, label, state: 'observed', status: r < 0.5 ? 'weak' : 'fragile', retention: r });
    }
  };
  for (const row of cognitionRows) {
    for (const raw of arr(asObj(asObj(asObj(row).value).value).beliefs_v2)) {
      const b = asObj(raw);
      const id = str(b.kc_id);
      const r = probability(b.r_now, b.probability);
      if (id && b.state === 'observed' && r !== null) record(id, r, Number(asObj(b.control_state).n_indep), b.interval);
    }
  }
  for (const row of forecastRows) {
    const val = asObj(asObj(asObj(row).value).value);
    const est = asObj(val.estimate);
    const id = str(asObj(asObj(asObj(val.input).target).dimensions).kcId) || str(asObj(est.bucket).kcId);
    const p = probability(est.probability, est.masteryProb);
    if (id && !Object.hasOwn(kcMastery, id) && est.kind === 'probabilistic' && p !== null) {
      record(id, p, Number(asObj(est.controlState).n_indep), est.interval);
    }
  }
  // Unscoped topic accuracy cannot replace a concept's measured retention and uncertainty.
  for (const [topic, s] of analyzed.attemptStats) {
    if (!Object.hasOwn(kcMastery, topic)) record(topic, s.ok / s.total, s.total);
  }
  const nowMs = Date.parse(nowIso);
  const paperPageRoutes: SchoolPaperPageRoute[] = analyzed.routeSources.flatMap(src => {
    const ts = Date.parse(src.ingestedAt);
    if (Number.isFinite(nowMs) && Number.isFinite(ts) && (ts < nowMs - 10 * DAY_MS || ts > nowMs + DAY_MS)) return [];
    const qByNum = new Map(src.questions.map(q => [str(q.questionNumber) || str(q.number), q]));
    const items: PacketQuestionItem[] = src.routes.flatMap(entry => entry.items.map(num => {
      const q = qByNum.get(num);
      const kcIds = arr(q?.conceptTags).map(str).filter(Boolean);
      if (!kcIds.length && src.chapterId) kcIds.push(src.chapterId);
      const v = str(asObj(q?.redInk).verdict);
      const fault = v === 'wrong' || v === 'partial' || kcIds.some(k => weakById.has(k));
      return {
        id: `${src.materialId}:p${entry.pageNumber}:q${num}`, pageNumber: entry.pageNumber, numberLabel: `第${num}题`,
        stem: str(q?.stem) || `${src.title} P${entry.pageNumber} 第${num}题`,
        ...(kcIds.length ? { kcIds } : {}), ...(fault ? { faultPatternMatched: true } : {}),
      };
    }));
    const triageId = stableId('packet-triage', src.materialId);
    const triaged = runPacketTriage({ packetId: src.materialId, title: src.title, items, kcMastery, nowIso });
    return buildPaperPageRouteSummary(triaged).map(item => ({ ...item, materialId: src.materialId, triageId, title: src.title }));
  });
  return { chapterSequence, knownWeakPrereqs: [...weakById.values()], paperPageRoutes };
}
function resolveActionWrite(
  action: StrategicAlignmentAction, snapshot: StrategicAlignmentSnapshot, singletonId: (type: string) => string,
): StrategicWriteTarget | null {
  const payload: Record<string, unknown> = { ...action.payload };
  if (action.kind === 'apply_stop_loss') return { type: subjectPostureType, id: singletonId(subjectPostureType), patch: payload };
  if (action.kind === 'approve_phase' || action.kind === 'switch_semester')
    return { type: campaignArcType, id: singletonId(campaignArcType), patch: payload };
  if (action.kind !== 'adopt_triage') return null;
  const p = snapshot.triageProposal;
  const extra = p && p.scopeId === payload.scopeId
    ? {
        label: p.label, ...(p.capBoundary && { capBoundary: p.capBoundary }),
        ...(p.revisitCondition && { revisitCondition: p.revisitCondition }),
      }
    : {};
  return { type: triagePolicyType, id: singletonId(triagePolicyType), patch: { ...extra, ...payload } };
}
function resolveExplicitDecisionWrite(input: Record<string, unknown>, singletonId: (type: string) => string): StrategicWriteTarget | null {
  const m = { ...input, ...asObj(input.payload) };
  if (typeof m.subjectId === 'string' && m.posture !== undefined) {
    const patch = {
      subjectId: m.subjectId, posture: m.posture, ...(typeof m.label === 'string' && { label: m.label }),
      ...(typeof m.requiredHours === 'number' && { requiredHours: m.requiredHours }),
    };
    return { type: subjectPostureType, id: singletonId(subjectPostureType), patch };
  }
  if (typeof m.scopeId === 'string' && m.tier !== undefined) {
    const patch = {
      scopeId: m.scopeId, tier: m.tier, ...(typeof m.label === 'string' && { label: m.label }),
      ...(typeof m.capBoundary === 'string' && { capBoundary: m.capBoundary }),
      ...(typeof m.revisitCondition === 'string' && { revisitCondition: m.revisitCondition }),
    };
    return { type: triagePolicyType, id: singletonId(triagePolicyType), patch };
  }
  return m.phase !== undefined ? { type: campaignArcType, id: singletonId(campaignArcType), patch: { phase: m.phase } } : null;
}
async function queryFacts(tx: ReadTransaction, types: readonly string[]): Promise<readonly RawStrategicFactRow[]> {
  const rows = await readObjectCatalog(tx, { types, purpose: 'storage', order: 'changed_desc' });
  return rows.map(({ id, type, data }) => ({ id, type, data: asObj(data) }));
}
export function openStrategicAlignment(db: Db, options: { readonly learner?: LearnerId; readonly now?: () => string } = {}) {
  const [learner, nowFn] = [options.learner ?? studioLearner, options.now ?? (() => new Date().toISOString())];
  const [host, hooks] = [studioHost(db, { learner }), createStudioCommandHooks()];
  const singletonId = (type: string) => stableId('strategic-singleton', learner, type);
  const loadSnapshotInTx = async (
    tx: ReadTransaction, params?: URLSearchParams, at?: string,
  ): Promise<StrategicAlignmentHostSnapshot> => {
    const [facts, cognitionRows, forecastRows] = await Promise.all([
      queryFacts(tx, [...FACT_TYPES, ...INGEST_TYPES, ...GRAPH_TYPES]),
      readCurrentValueDerivations<unknown>(tx, 'learner.cognition', 8).catch(() => []),
      readCurrentValueDerivations<unknown>(tx, 'predict.forecast', 24).catch(() => []),
    ]);
    const { rows = [], ingests = [], graphRows = [] } = Object.groupBy(facts, ({ type }) =>
      FACT_TYPES.has(type) ? 'rows' : GRAPH_TYPES.has(type) ? 'graphRows' : 'ingests');
    const [s, now, timeZone] = [extractStrategicStateFromFacts(rows, []), at ?? nowFn(), params?.get('timeZone') ?? undefined];
    const analyzed = analyzeSchoolIngests(ingests);
    const pulse = buildPulseAdditions(analyzed, graphRows, cognitionRows, forecastRows, now);
    const campaign = {
      ...(timeZone && { timeZone }), exams: s.exams, dormantScopes: s.dormantScopes,
      manualOverride: normalizeCampaignArcPhase(s.manualOverride),
    };
    const base = projectStrategicAlignment({
      now, campaign, triagePolicy: s.triagePolicy,
      capacity: { subjects: s.subjects, weeklyAvailableHours: s.weeklyAvailableHours, weeksRemaining: s.weeksRemaining },
      schoolPulse: {
        recentIngests10d: analyzed.recentIngests10d,
        ...(pulse.chapterSequence.length && { chapterSequence: pulse.chapterSequence }),
        ...(pulse.knownWeakPrereqs.length && { knownWeakPrereqs: pulse.knownWeakPrereqs }),
      },
      semesterSwitched: s.semesterSwitched, shownCountThisYear: s.shownCountThisYear, dismissedInflectionIds: s.dismissedInflectionIds,
    });
    const paperPageRoutes = pulse.paperPageRoutes;
    const { jump, ...pulseView } = base.schoolPulse;
    const restored = jump && (await readEffectReceipt(tx, jumpUndo(jump.undo_token)))?.state === 'done';
    const schoolPulse = restored && jump ? {
      ...pulseView, paperPageRoutes,
      autoRelievedChapterIds: pulseView.autoRelievedChapterIds.filter(id => id !== jump.from),
      relievedChapters: pulseView.relievedChapters.filter(entry => entry.chapterId !== jump.from),
    } : { ...base.schoolPulse, paperPageRoutes };
    return { ...base, schoolPulse, paperPageRoutes };
  };
  const loadSnapshot = (params?: URLSearchParams) => db.snapshot({ learner }, tx => loadSnapshotInTx(tx, params));
  const translateWriteError = (error: unknown): never => {
    if (error instanceof StrategicInputError) throw new RequestError(400, error.message);
    if (isKernelErrorKind(error, 'revision_conflict')) throw new RequestError(409, '战略安排已有更新，请重新读取。');
    throw error;
  };
  type WriteFn = (
    tx: Parameters<Parameters<typeof host.lockedTx>[0]>[0], handle: ReturnType<typeof host.boundHandler>, undoToken: string,
  ) => Promise<void>;
  const runPlanWrite = async (fn: WriteFn) => {
    const [modules, undoToken] = [[await studioModule('plan')], stableId(saveCommand, randomUUID())];
    try { await host.lockedTx(tx => fn(tx, host.boundHandler(modules, hooks, tx), undoToken)); } catch (e) { translateWriteError(e); }
    return { ...(await loadSnapshot()), undoToken };
  };
  const commitWithUndo = (type: string, id: string, { expectedRev, ...patch }: Record<string, unknown>) =>
    runPlanWrite(async (_tx, handle, undoToken) => {
      const extra = expectedRev === undefined ? {} : { expectedRev: expectedRev as Json };
      await handle({
        id: commandId(undoToken), type: saveCommand, purpose: 'storage',
        input: { type, id, patch: patch as Json, now: nowFn(), issuedAt: Date.now(), ...extra },
      });
    });
  const commitDecision = async (input: Record<string, unknown>) => {
    const briefId = str(input.briefId);
    if (!briefId) throw new RequestError(400, '缺少战略简报标识。');
    const [decision, decisionFactId, now, issuedAt] = [str(input.decision), stableId('decision', learner, briefId), nowFn(), Date.now()];
    return runPlanWrite(async (tx, handle, undoToken) => {
      const snapshot = await loadSnapshotInTx(tx);
      const activeBrief = snapshot.alignmentBrief?.id === briefId ? snapshot.alignmentBrief : null;
      const matched = activeBrief?.actions.find(a => a.id === decision);
      let effect: StrategicWriteTarget | null = null;
      if (decision !== 'dismiss') {
        effect = matched ? resolveActionWrite(matched, snapshot, singletonId) : resolveExplicitDecisionWrite(input, singletonId);
        if (!effect && !matched) {
          throw new RequestError(activeBrief ? 400 : 409, activeBrief ? '无法识别该战略决策选项。' : '该战略简报已过期或已完成，请刷新后查看。');
        }
      }
      const decisionPatch = { briefId, decision: decision || 'approved' } as Json;
      const save = (cmdKey: string, type: string, id: string, patch: Json, extra?: Record<string, Json>) =>
        handle({ id: commandId(cmdKey), type: saveCommand, purpose: 'storage', input: { type, id, patch, now, issuedAt, ...extra } });
      if (!effect) { await save(undoToken, alignmentDecisionType, decisionFactId, decisionPatch); return; }
      const dw = (await save(stableId(saveCommand, 'decision', undoToken), alignmentDecisionType, decisionFactId, decisionPatch)).wrote[0];
      await save(undoToken, effect.type, effect.id, effect.patch as Json, dw ? { companionUndo: { id: dw.id, rev: dw.rev } } : undefined);
    });
  };
  const applyUndo = async (token: string) => {
    const expired = () => new RequestError(409, '撤销窗口已过期。');
    if (!ulidExact.test(token)) throw expired();
    const modules = [await studioModule('plan')];
    await host.lockedTx(async tx => {
      const original = await readRecordedCommand(tx, commandId(token));
      if (original?.type !== saveCommand || original.state !== 'done') throw expired();
      const recInput = (original.input as { input?: { issuedAt?: number; companionUndo?: CompanionUndoRef } }).input;
      const write = (original.receipt as CommandReceipt).wrote[0];
      if (!write || typeof recInput?.issuedAt !== 'number' || Date.now() > recInput.issuedAt + ALIGNMENT_UNDO_WINDOW_MS) throw expired();
      const handle = host.boundHandler(modules, hooks, tx);
      try {
        await handle({ requestId: token, type: undoCommand, purpose: 'storage', input: { id: write.id, expectedRev: write.rev } });
        const comp = recInput?.companionUndo;
        if (comp && typeof comp.id === 'string' && typeof comp.rev === 'number') {
          const id = commandId(stableId(undoCommand, 'decision', token));
          await handle({ id, type: undoCommand, purpose: 'storage', input: { id: comp.id, expectedRev: comp.rev } });
        }
      } catch (error) {
        if (isKernelErrorKind(error, 'revision_conflict')) throw new RequestError(409, '战略安排已有更新，无法撤销该版本。');
        throw error;
      }
    });
    return loadSnapshot();
  };
  return {
    getAlignment: loadSnapshot,
    restoreJump: (input: Record<string, unknown>) => host.lockedTx(async tx => {
      const token = str(input.undo_token);
      if (!ulidExact.test(token)) throw new RequestError(400, '缺少跳章回执。');
      const undo = jumpUndo(token);
      if ((await readEffectReceipt(tx, undo))?.state !== 'done') {
        const params = new URLSearchParams({ timeZone: str(input.timeZone) });
        const { schoolPulse } = await loadSnapshotInTx(tx, params);
        if (schoolPulse.jump?.undo_token !== token) throw new RequestError(409, '章节进度已经变化。');
        await tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
          ...undo, input: { token }, result: { restored: true },
        }));
      }
      return { restored: true };
    }),
    getAlignmentInTx: loadSnapshotInTx,
    readStrategicBlankScopes: (tx?: ReadTransaction): Promise<ReadonlySet<string>> => {
      const readBlank = async (readTx: ReadTransaction) =>
        getStrategicBlankScopeIds(extractStrategicStateFromFacts(await queryFacts(readTx, [triagePolicyType]), []).triagePolicy);
      return tx ? readBlank(tx) : db.snapshot({ learner }, readBlank);
    },
    saveTriage: (input: Record<string, unknown>) => {
      if (typeof input.undoToken === 'string') return applyUndo(input.undoToken);
      const type = typeof input.subjectId === 'string' && input.posture !== undefined ? subjectPostureType : triagePolicyType;
      return commitWithUndo(type, singletonId(type), input);
    },
    saveCampaign: (input: Record<string, unknown>) => {
      if (input.action === 'undo') {
        if (typeof input.undoToken !== 'string') throw new RequestError(400, '缺少撤销标识。');
        return applyUndo(input.undoToken);
      }
      return input.action === 'decide' ? commitDecision(input) : commitWithUndo(campaignArcType, singletonId(campaignArcType), input);
    },
  };
}
export type StrategicAlignmentService = ReturnType<typeof openStrategicAlignment>;
export function createStrategicAlignmentRoutePack(service: StrategicAlignmentService): RoutePack {
  return ({ get, put, post }) => {
    get('/api/strategic/alignment', (_p, url) => service.getAlignment(url.searchParams));
    post('/api/strategic/school-pulse/undo', input => service.restoreJump(input));
    put('/api/strategic/triage', input => service.saveTriage(input));
    post('/api/strategic/campaign', input => service.saveCampaign(input));
  };
}
