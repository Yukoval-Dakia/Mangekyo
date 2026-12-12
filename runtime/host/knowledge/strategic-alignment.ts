import { randomUUID } from 'node:crypto';
import { readRecordedCommand } from '@mangekyo/kernel/host-api';
import { readCurrentValueDerivations } from '@mangekyo/kernel/host-api';
import {
  commandId, isKernelErrorKind, listFactIds, listFactsStatus, listLiveFactRows, readCurrentFactValues,
  type CommandReceipt, type Db, type Json, type LearnerId, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { workbookAttemptType, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import { intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import {
  inferSchoolPulseMetadataFromText, normalizeSchoolPulseMeta, type PaperPageRouteEntry, type SchoolChapterEntry,
} from '@mangekyo/module-capture/views/vision-paper-ocr';
import { runPacketTriage, type PacketKcMastery, type PacketQuestionItem } from '@mangekyo/module-content/views/packet-triage';
import { materialType } from '@mangekyo/module-content/views/text-material';
import { assetType, textbookPageType } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { campaignArcType, normalizeCampaignArcPhase } from '@mangekyo/module-plan/views/campaign-arc';
import { subjectPostureType } from '@mangekyo/module-plan/views/capacity-ledger';
import { planRuleType } from '@mangekyo/module-plan/views/rules';
import type { ChapterSequenceUnit, KnownPrereqMastery, RecentSchoolIngest, SchoolPulseResult } from '@mangekyo/module-plan/views/school-pulse';
import {
  ALIGNMENT_UNDO_WINDOW_MS, alignmentDecisionType, extractStrategicStateFromFacts, projectStrategicAlignment,
  StrategicInputError, type RawStrategicFactRow, type StrategicAlignmentAction, type StrategicAlignmentSnapshot,
} from '@mangekyo/module-plan/views/strategic-alignment';
import { getStrategicBlankScopeIds, triagePolicyType } from '@mangekyo/module-plan/views/triage-policy';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { RoutePack } from '../core/context.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { stableId, studioHost, studioLearner, studioModule, ulidExact } from '../core/identity.ts';
import { buildPaperPageRouteSummary, type PaperPageRouteSummaryItem } from './packet-triage.ts';

const [saveCommand, undoCommand, DAY_MS] = ['plan.saveStrategicAlignment', 'plan.undoStrategicAlignment', 86_400_000] as const;
const FACT_TYPES = [campaignArcType, triagePolicyType, subjectPostureType, alignmentDecisionType, planRuleType] as const;
const INGEST_TYPES = [captureSourceType, intakeFactType, materialType, workbookPaperType, workbookAttemptType] as const;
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
const asObj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const countOf = (v: unknown): number | undefined => (Array.isArray(v) && v.length > 0 ? v.length : undefined);
const arr = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);
const SCENE_SOURCE_KIND = { homework_sheet: 'homework', blackboard: 'notes', exam_paper: 'paper' } as const;
function analyzeSchoolIngests(rows: readonly RawStrategicFactRow[]) {
  const intakeByMat = new Map<string, Record<string, unknown>>();
  const [matIds, attemptedPaperIds, paperMatIds] = [new Set<string>(), new Set<string>(), new Set<string>()];
  for (const row of rows) {
    const d = asObj(row.data);
    if (row.type === intakeFactType && str(d.materialId)) intakeByMat.set(str(d.materialId), d);
    else if (row.type === materialType) matIds.add(row.id);
    else if (row.type === workbookAttemptType) {
      if (str(d.paperId)) attemptedPaperIds.add(str(d.paperId));
      if (str(asObj(d.paper).materialId)) paperMatIds.add(str(asObj(d.paper).materialId));
    } else if (row.type === workbookPaperType && str(d.materialId)) paperMatIds.add(str(d.materialId));
  }
  const [recent, routeSources, seenRouteMat] = [[] as RecentSchoolIngest[], [] as RouteSource[], new Set<string>()];
  const attemptStats = new Map<string, { ok: number; total: number }>();
  let chapterSequence: readonly SchoolChapterEntry[] = [];
  for (const row of rows) {
    const d = asObj(row.data);
    let [title, ingestedAt] = [str(d.title), str(d.ingestedAt) || str(d.createdAt) || str(d.savedAt)];
    let sourceKind: RecentSchoolIngest['sourceKind'];
    let [itemCount, intake]: [number | undefined, Record<string, unknown> | undefined] = [undefined, undefined];
    if (row.type === workbookAttemptType) {
      const paper = asObj(d.paper);
      title ||= str(paper.title);
      ingestedAt ||= str(d.submittedAt);
      itemCount = countOf(paper.questions) ?? countOf(d.feedback);
      sourceKind = 'paper';
      const topic = str(paper.chapterId) || str(paper.topic) || title;
      const fb = arr(d.feedback).map(f => str(asObj(f).result)).filter(r => r === 'correct' || r === 'incorrect' || r === 'partial');
      if (topic && fb.length) {
        const prev = attemptStats.get(topic) ?? { ok: 0, total: 0 };
        attemptStats.set(topic, { ok: prev.ok + fb.filter(r => r === 'correct').length, total: prev.total + fb.length });
      }
    } else if (row.type === workbookPaperType) {
      if (attemptedPaperIds.has(row.id)) continue;
      itemCount = countOf(d.questions);
      sourceKind = 'paper';
    } else if (row.type === captureSourceType) {
      title ||= str(asObj(d.unit).title);
      ingestedAt ||= str(d.recordedAt) || str(d.occurredAt);
      sourceKind = d.kind === 'paper-return' ? 'paper' : 'handout';
    } else if (row.type === materialType) {
      if (paperMatIds.has(row.id)) continue;
      intake = intakeByMat.get(row.id);
      title ||= str(intake?.title);
      sourceKind = 'notes';
    } else if (row.type === intakeFactType) {
      const matId = str(d.materialId);
      if (matId && (matIds.has(matId) || paperMatIds.has(matId))) continue;
      const env = asObj(d.envelope);
      title ||= str(asObj(env.unit).title);
      ingestedAt ||= str(env.recordedAt) || str(env.occurredAt);
      sourceKind = 'notes';
    }
    const ext = asObj(intake?.extraction ?? d.extraction);
    const drafts = asObj(ext.drafts);
    const questions = arr(drafts.questions).map(asObj);
    const blocks = arr(asObj(d.unit).blocks).map(b => str(asObj(asObj(b).body).text)).filter(Boolean).join('\n');
    const body = str(ext.text) || str(d.text) || blocks;
    const meta = normalizeSchoolPulseMeta({ ...drafts, ...ext }, inferSchoolPulseMetadataFromText(title, body));
    if (!chapterSequence.length && meta.chapterSequence?.length) chapterSequence = meta.chapterSequence;
    const firstTag = [...arr(ext.conceptTags).map(str), ...questions.flatMap(q => arr(q.conceptTags).map(str))].find(Boolean) ?? '';
    const chapterId = str(d.chapterId) || meta.chapterId || str(d.topic) || firstTag || title;
    const matId = row.type === intakeFactType ? str(d.materialId) || row.id : row.id;
    if (meta.paperPageRoute?.length && !seenRouteMat.has(matId)) {
      seenRouteMat.add(matId);
      const routeTitle = title || chapterId || '拍照作业';
      routeSources.push({ materialId: matId, title: routeTitle, chapterId, ingestedAt, routes: meta.paperPageRoute, questions });
    }
    if (meta.schoolScene === 'syllabus_toc' || !chapterId || !ingestedAt) continue;
    if (meta.schoolScene && meta.schoolScene in SCENE_SOURCE_KIND) sourceKind = SCENE_SOURCE_KIND[meta.schoolScene];
    const routeCount = meta.paperPageRoute?.reduce((n, r) => n + r.items.length, 0) ?? 0;
    itemCount ??= countOf(questions) ?? (routeCount > 0 ? routeCount : undefined);
    recent.push({
      id: row.id, chapterId, ingestedAt, chapterLabel: meta.chapterTitle || title || chapterId,
      ...(sourceKind ? { sourceKind } : {}), ...(itemCount !== undefined ? { itemCount } : {}),
    });
  }
  return { recentIngests10d: recent, chapterSequence, routeSources, attemptStats };
}

export const extractRecentSchoolIngests = (rows: readonly RawStrategicFactRow[]): readonly RecentSchoolIngest[] =>
  analyzeSchoolIngests(rows).recentIngests10d;

function buildPulseAdditions(
  analyzed: ReturnType<typeof analyzeSchoolIngests>, graphRows: readonly RawStrategicFactRow[],
  cognitionRows: readonly unknown[], forecastRows: readonly unknown[], nowIso: string,
) {
  const [titles, idsByTitle, prereqs] = [new Map<string, string>(), new Map<string, string>(), new Map<string, Set<string>>()];
  const tbSeq: SchoolChapterEntry[] = [];
  for (const r of graphRows) {
    const d = asObj(r.data);
    if (r.type === assetType && str(d.title)) {
      titles.set(r.id, str(d.title));
      idsByTitle.set(str(d.title), r.id);
    } else if (r.type === textbookPageType && str(d.title)) tbSeq.push({ id: str(d.title), title: str(d.title) });
    else if (r.type === knowledgeEdgeType && (d.kind === 'prereq_of' || d.kind === 'prerequisite')) {
      const [fromId, toId] = [str(asObj(d.from).id) || str(d.fromId), str(asObj(d.to).id) || str(d.toId)];
      for (const t of fromId && toId ? [toId, titles.get(toId) ?? ''].filter(Boolean) : []) {
        const s = prereqs.get(t) ?? new Set<string>();
        s.add(fromId);
        if (titles.get(fromId)) s.add(titles.get(fromId)!);
        prereqs.set(t, s);
      }
    }
  }
  const seq = analyzed.chapterSequence.length ? analyzed.chapterSequence : tbSeq.reverse();
  const chapterSequence: ChapterSequenceUnit[] = seq.map((u, idx) => ({
    chapterId: u.id, label: u.title,
    prerequisiteIds: [...new Set([
      ...seq.slice(0, idx).flatMap(p => [p.id, ...(idsByTitle.has(p.id) ? [idsByTitle.get(p.id)!] : [])]),
      ...(prereqs.get(u.id) ?? []), ...(prereqs.get(u.title) ?? []),
    ])],
  }));
  const [weakById, kcMastery] = [new Map<string, KnownPrereqMastery>(), {} as Record<string, PacketKcMastery>];
  const record = (id: string, r: number, n = 2) => {
    const label = titles.get(id) ?? id;
    const obs: PacketKcMastery = { kcId: id, state: 'observed', r_now: r, n_indep: Math.max(2, n) };
    kcMastery[id] = obs;
    if (label !== id) kcMastery[label] = { ...obs, kcId: label };
    if (r < 0.75 && !weakById.has(id)) {
      weakById.set(id, { conceptId: id, label, state: 'observed', status: r < 0.5 ? 'weak' : 'fragile', retention: r });
    }
  };
  for (const row of cognitionRows) {
    for (const raw of arr(asObj(asObj(asObj(row).value).value).beliefs_v2)) {
      const b = asObj(raw);
      const r = typeof b.r_now === 'number' ? b.r_now : typeof b.probability === 'number' ? b.probability : null;
      if (str(b.kc_id) && b.state === 'observed' && r !== null) record(str(b.kc_id), r, Number(asObj(b.control_state).n_indep) || 2);
    }
  }
  for (const row of forecastRows) {
    const val = asObj(asObj(asObj(row).value).value);
    const est = asObj(val.estimate);
    const id = str(asObj(asObj(asObj(val.input).target).dimensions).kcId) || str(asObj(est.bucket).kcId);
    const p = typeof est.masteryProb === 'number' ? est.masteryProb : typeof est.probability === 'number' ? est.probability : null;
    if (id && est.kind === 'probabilistic' && p !== null) record(id, p, Number(asObj(est.controlState).n_indep) || 2);
  }
  for (const [topic, s] of analyzed.attemptStats) record(topic, s.ok / s.total, s.total);
  const nowMs = Date.parse(nowIso);
  const paperPageRoutes: SchoolPaperPageRoute[] = analyzed.routeSources.flatMap(src => {
    const ts = Date.parse(src.ingestedAt);
    if (Number.isFinite(nowMs) && Number.isFinite(ts) && (ts < nowMs - 10 * DAY_MS || ts > nowMs + DAY_MS)) return [];
    const qByNum = new Map(src.questions.map(q => [str(q.questionNumber) || str(q.number), q]));
    const items: PacketQuestionItem[] = src.routes.flatMap(entry => entry.items.map(num => {
      const q = qByNum.get(num);
      const tags = q ? arr(q.conceptTags).map(str).filter(Boolean) : [];
      const kcIds = tags.length ? tags : src.chapterId ? [src.chapterId] : [];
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
  const ids = await listFactIds(tx, { types, order: 'changed_desc' });
  if (!ids.length) return [];
  const [statuses, values] = await Promise.all([listFactsStatus(tx, ids), readCurrentFactValues(tx, ids)]);
  const typeById = new Map(statuses.map(r => [r.id, r.type]));
  const valueById = new Map(values.map(r => [r.id, r.value as Record<string, unknown>]));
  return ids.flatMap(id => (typeById.has(id) && valueById.has(id) ? [{ id, type: typeById.get(id)!, data: valueById.get(id)! }] : []));
}
export function openStrategicAlignment(db: Db, options: { readonly learner?: LearnerId; readonly now?: () => string } = {}) {
  const [learner, nowFn] = [options.learner ?? studioLearner, options.now ?? (() => new Date().toISOString())];
  const [host, hooks] = [studioHost(db, { learner }), createStudioCommandHooks()];
  const singletonId = (type: string) => stableId('strategic-singleton', learner, type);
  const loadSnapshotInTx = async (
    tx: ReadTransaction, params?: URLSearchParams, at?: string,
  ): Promise<StrategicAlignmentHostSnapshot> => {
    const [rows, school, cognitionRows, forecastRows] = await Promise.all([
      queryFacts(tx, FACT_TYPES),
      listLiveFactRows(tx, { types: [...INGEST_TYPES, ...GRAPH_TYPES], purpose: 'storage', order: 'changed_desc' }),
      readCurrentValueDerivations<unknown>(tx, 'learner.cognition', 8).catch(() => []),
      readCurrentValueDerivations<unknown>(tx, 'predict.forecast', 24).catch(() => []),
    ]);
    const [s, now, timeZone] = [extractStrategicStateFromFacts(rows, []), at ?? nowFn(), params?.get('timeZone') ?? undefined];
    const { ingests = [], graphRows = [] } = Object.groupBy(
      school.map(({ id, type, data }) => ({ id, type, data: asObj(data) })),
      row => GRAPH_TYPES.has(row.type) ? 'graphRows' : 'ingests',
    );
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
    return { ...base, schoolPulse: { ...base.schoolPulse, paperPageRoutes }, paperPageRoutes };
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
    put('/api/strategic/triage', input => service.saveTriage(input));
    post('/api/strategic/campaign', input => service.saveCampaign(input));
  };
}
