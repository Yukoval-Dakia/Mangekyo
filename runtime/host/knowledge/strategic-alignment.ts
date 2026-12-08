import { randomUUID } from 'node:crypto';
import { readRecordedCommand } from '../../../kernel/src/commands/handle.ts';
import {
  commandId, isKernelErrorKind, listFactIds, listFactsStatus, readCurrentFactValues,
  type CommandReceipt, type Db, type Json, type LearnerId, type ReadTransaction,
} from '../../../kernel/src/host-api.ts';
import { workbookAttemptType, workbookPaperType } from '../../../modules/activity/views/workbook-values.ts';
import { captureSourceType } from '../../../modules/capture/source.ts';
import { intakeFactType } from '../../../modules/capture/views/intake-document.ts';
import { materialType } from '../../../modules/content/text-material.ts';
import { campaignArcType, normalizeCampaignArcPhase } from '../../../modules/plan/campaign-arc.ts';
import { subjectPostureType } from '../../../modules/plan/capacity-ledger.ts';
import { planRuleType } from '../../../modules/plan/rules.ts';
import type { RecentSchoolIngest } from '../../../modules/plan/school-pulse.ts';
import {
  ALIGNMENT_UNDO_WINDOW_MS, alignmentDecisionType, extractStrategicStateFromFacts, projectStrategicAlignment,
  StrategicInputError, type RawStrategicFactRow, type StrategicAlignmentAction, type StrategicAlignmentSnapshot,
} from '../../../modules/plan/strategic-alignment.ts';
import { getStrategicBlankScopeIds, triagePolicyType } from '../../../modules/plan/triage-policy.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { RoutePack } from '../core/context.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { stableId, studioHost, studioLearner, studioModule, ulidExact } from '../core/identity.ts';

const saveCommand = 'plan.saveStrategicAlignment';
const undoCommand = 'plan.undoStrategicAlignment';
const FACT_TYPES = [campaignArcType, triagePolicyType, subjectPostureType, alignmentDecisionType, planRuleType] as const;
const INGEST_TYPES = [captureSourceType, intakeFactType, materialType, workbookPaperType, workbookAttemptType] as const;

type StrategicWriteTarget = { readonly type: string; readonly id: string; readonly patch: Record<string, unknown> };
type CompanionUndoRef = { readonly id: string; readonly rev: number };

const asObj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const countOf = (v: unknown): number | undefined => (Array.isArray(v) && v.length > 0 ? v.length : undefined);

export function extractRecentSchoolIngests(rows: readonly RawStrategicFactRow[]): readonly RecentSchoolIngest[] {
  const intakeByMaterial = new Map<string, Record<string, unknown>>();
  const [materialIds, attemptedPaperIds, paperMaterialIds] = [new Set<string>(), new Set<string>(), new Set<string>()];
  for (const row of rows) {
    const d = asObj(row.data);
    if (row.type === intakeFactType && str(d.materialId)) intakeByMaterial.set(str(d.materialId), d);
    else if (row.type === materialType) materialIds.add(row.id);
    else if (row.type === workbookAttemptType) {
      if (str(d.paperId)) attemptedPaperIds.add(str(d.paperId));
      if (str(asObj(d.paper).materialId)) paperMaterialIds.add(str(asObj(d.paper).materialId));
    } else if (row.type === workbookPaperType && str(d.materialId)) paperMaterialIds.add(str(d.materialId));
  }
  const recent: RecentSchoolIngest[] = [];
  for (const row of rows) {
    const d = asObj(row.data);
    let [title, ingestedAt] = [str(d.title), str(d.ingestedAt) || str(d.createdAt)];
    let sourceKind: RecentSchoolIngest['sourceKind'];
    let itemCount: number | undefined;
    if (row.type === workbookAttemptType) {
      const paper = asObj(d.paper);
      title ||= str(paper.title);
      ingestedAt ||= str(d.submittedAt);
      itemCount = countOf(paper.questions) ?? countOf(d.feedback);
      sourceKind = 'paper';
    } else if (row.type === workbookPaperType) {
      if (attemptedPaperIds.has(row.id)) continue;
      ingestedAt ||= str(d.savedAt);
      itemCount = countOf(d.questions);
      sourceKind = 'paper';
    } else if (row.type === captureSourceType) {
      title ||= str(asObj(d.unit).title);
      ingestedAt ||= str(d.recordedAt) || str(d.occurredAt);
      sourceKind = d.kind === 'paper-return' ? 'paper' : 'handout';
    } else if (row.type === materialType) {
      if (paperMaterialIds.has(row.id)) continue;
      const intake = intakeByMaterial.get(row.id);
      title ||= str(intake?.title);
      ingestedAt ||= str(d.savedAt);
      itemCount = countOf(asObj(asObj(intake?.extraction).drafts).questions);
      sourceKind = 'notes';
    } else if (row.type === intakeFactType) {
      const matId = str(d.materialId);
      if (matId && (materialIds.has(matId) || paperMaterialIds.has(matId))) continue;
      const env = asObj(d.envelope);
      title ||= str(asObj(env.unit).title);
      ingestedAt ||= str(env.recordedAt) || str(env.occurredAt);
      itemCount = countOf(asObj(asObj(d.extraction).drafts).questions);
      sourceKind = 'notes';
    }
    const chapterId = str(d.chapterId) || str(d.topic) || title;
    if (!chapterId || !ingestedAt) continue;
    recent.push({
      id: row.id, chapterId, ingestedAt, chapterLabel: title || chapterId,
      ...(sourceKind ? { sourceKind } : {}), ...(itemCount !== undefined ? { itemCount } : {}),
    });
  }
  return recent;
}

function resolveActionWrite(
  action: StrategicAlignmentAction, snapshot: StrategicAlignmentSnapshot, singletonId: (type: string) => string,
): StrategicWriteTarget | null {
  const payload: Record<string, unknown> = { ...action.payload };
  if (action.kind === 'apply_stop_loss') return { type: subjectPostureType, id: singletonId(subjectPostureType), patch: payload };
  if (action.kind === 'approve_phase' || action.kind === 'switch_semester')
    return { type: campaignArcType, id: singletonId(campaignArcType), patch: payload };
  if (action.kind !== 'adopt_triage') return null;
  const prop = snapshot.triageProposal;
  const extra = prop && prop.scopeId === payload.scopeId
    ? {
        label: prop.label, ...(prop.capBoundary ? { capBoundary: prop.capBoundary } : {}),
        ...(prop.revisitCondition ? { revisitCondition: prop.revisitCondition } : {}),
      }
    : {};
  return { type: triagePolicyType, id: singletonId(triagePolicyType), patch: { ...extra, ...payload } };
}

function resolveExplicitDecisionWrite(input: Record<string, unknown>, singletonId: (type: string) => string): StrategicWriteTarget | null {
  const m = { ...input, ...asObj(input.payload) };
  if (typeof m.subjectId === 'string' && m.posture !== undefined) {
    return {
      type: subjectPostureType, id: singletonId(subjectPostureType),
      patch: {
        subjectId: m.subjectId, posture: m.posture,
        ...(typeof m.label === 'string' ? { label: m.label } : {}),
        ...(typeof m.requiredHours === 'number' ? { requiredHours: m.requiredHours } : {}),
      },
    };
  }
  if (typeof m.scopeId === 'string' && m.tier !== undefined) {
    return {
      type: triagePolicyType, id: singletonId(triagePolicyType),
      patch: {
        scopeId: m.scopeId, tier: m.tier, ...(typeof m.label === 'string' ? { label: m.label } : {}),
        ...(typeof m.capBoundary === 'string' ? { capBoundary: m.capBoundary } : {}),
        ...(typeof m.revisitCondition === 'string' ? { revisitCondition: m.revisitCondition } : {}),
      },
    };
  }
  return m.phase !== undefined ? { type: campaignArcType, id: singletonId(campaignArcType), patch: { phase: m.phase } } : null;
}

async function queryFacts(tx: ReadTransaction, types: readonly string[], purpose?: 'storage'): Promise<readonly RawStrategicFactRow[]> {
  const ids = await listFactIds(tx, { types, order: 'changed_desc', ...(purpose ? { purpose } : {}) });
  if (!ids.length) return [];
  const [statuses, values] = await Promise.all([listFactsStatus(tx, ids), readCurrentFactValues(tx, ids)]);
  const typeById = new Map(statuses.map(r => [r.id, r.type]));
  const valueById = new Map(values.map(r => [r.id, r.value as Record<string, unknown>]));
  return ids.flatMap(id => (typeById.has(id) && valueById.has(id) ? [{ id, type: typeById.get(id)!, data: valueById.get(id)! }] : []));
}

export function openStrategicAlignment(db: Db, options: { readonly learner?: LearnerId; readonly now?: () => string } = {}) {
  const learner = options.learner ?? studioLearner;
  const nowFn = options.now ?? (() => new Date().toISOString());
  const host = studioHost(db, { learner });
  const hooks = createStudioCommandHooks();
  const singletonId = (type: string) => stableId('strategic-singleton', learner, type);

  const loadSnapshotInTx = async (tx: ReadTransaction, params?: URLSearchParams): Promise<StrategicAlignmentSnapshot> => {
    const [rows, ingests] = await Promise.all([queryFacts(tx, FACT_TYPES), queryFacts(tx, INGEST_TYPES, 'storage')]);
    const s = extractStrategicStateFromFacts(rows, []);
    const timeZone = params?.get('timeZone') ?? undefined;
    return projectStrategicAlignment({
      now: nowFn(),
      campaign: {
        ...(timeZone ? { timeZone } : {}), exams: s.exams, dormantScopes: s.dormantScopes,
        manualOverride: normalizeCampaignArcPhase(s.manualOverride),
      },
      triagePolicy: s.triagePolicy,
      capacity: { subjects: s.subjects, weeklyAvailableHours: s.weeklyAvailableHours, weeksRemaining: s.weeksRemaining },
      schoolPulse: { recentIngests10d: extractRecentSchoolIngests(ingests) },
      semesterSwitched: s.semesterSwitched, shownCountThisYear: s.shownCountThisYear, dismissedInflectionIds: s.dismissedInflectionIds,
    });
  };

  const loadSnapshot = (params?: URLSearchParams) => db.snapshot({ learner }, tx => loadSnapshotInTx(tx, params));
  const translateWriteError = (error: unknown): never => {
    if (error instanceof StrategicInputError) throw new RequestError(400, error.message);
    if (isKernelErrorKind(error, 'revision_conflict')) throw new RequestError(409, '战略安排已有更新，请重新读取。');
    throw error;
  };
  const runPlanWrite = async (
    fn: (
      tx: Parameters<Parameters<typeof host.lockedTx>[0]>[0],
      handle: ReturnType<typeof host.boundHandler>,
      undoToken: string,
    ) => Promise<void>,
  ) => {
    const modules = [await studioModule('plan')];
    const undoToken = stableId(saveCommand, randomUUID());
    try {
      await host.lockedTx(tx => fn(tx, host.boundHandler(modules, hooks, tx), undoToken));
    } catch (error) {
      translateWriteError(error);
    }
    return { ...(await loadSnapshot()), undoToken };
  };

  const commitWithUndo = (type: string, id: string, input: Record<string, unknown>) => {
    const { expectedRev, ...patch } = input;
    return runPlanWrite(async (_tx, handle, undoToken) => {
      await handle({
        id: commandId(undoToken), type: saveCommand, purpose: 'storage',
        input: {
          type, id, patch: patch as Json, now: nowFn(), issuedAt: Date.now(),
          ...(expectedRev === undefined ? {} : { expectedRev: expectedRev as Json }),
        },
      });
    });
  };

  const commitDecision = async (input: Record<string, unknown>) => {
    const briefId = str(input.briefId);
    if (!briefId) throw new RequestError(400, '缺少战略简报标识。');
    const decision = str(input.decision);
    const [decisionFactId, now, issuedAt] = [stableId('decision', learner, briefId), nowFn(), Date.now()];
    return runPlanWrite(async (tx, handle, undoToken) => {
      const snapshot = await loadSnapshotInTx(tx);
      const activeBrief = snapshot.alignmentBrief?.id === briefId ? snapshot.alignmentBrief : null;
      const matched = activeBrief?.actions.find(a => a.id === decision);
      let effect: StrategicWriteTarget | null = null;
      if (decision !== 'dismiss') {
        effect = matched ? resolveActionWrite(matched, snapshot, singletonId) : resolveExplicitDecisionWrite(input, singletonId);
        if (!effect && !matched) {
          throw activeBrief
            ? new RequestError(400, '无法识别该战略决策选项。')
            : new RequestError(409, '该战略简报已过期或已完成，请刷新后查看。');
        }
      }
      const decisionPatch = { briefId, decision: decision || 'approved' } as Json;
      const save = (cmdKey: string, type: string, id: string, patch: Json, extra?: Record<string, Json>) =>
        handle({ id: commandId(cmdKey), type: saveCommand, purpose: 'storage', input: { type, id, patch, now, issuedAt, ...extra } });
      if (!effect) {
        await save(undoToken, alignmentDecisionType, decisionFactId, decisionPatch);
        return;
      }
      const decisionWrite = (
        await save(stableId(saveCommand, 'decision', undoToken), alignmentDecisionType, decisionFactId, decisionPatch)
      ).wrote[0];
      await save(
        undoToken, effect.type, effect.id, effect.patch as Json,
        decisionWrite ? { companionUndo: { id: decisionWrite.id, rev: decisionWrite.rev } } : undefined,
      );
    });
  };

  const applyUndo = async (token: string) => {
    const expired = () => new RequestError(409, '撤销窗口已过期。');
    if (!ulidExact.test(token)) throw expired();
    const modules = [await studioModule('plan')];
    await host.lockedTx(async tx => {
      const original = await readRecordedCommand(tx, commandId(token));
      if (original?.type !== saveCommand || original.state !== 'done') throw expired();
      const recordedInput = (original.input as { input?: { issuedAt?: number; companionUndo?: CompanionUndoRef } }).input;
      const issuedAt = recordedInput?.issuedAt;
      const write = (original.receipt as CommandReceipt).wrote[0];
      if (!write || typeof issuedAt !== 'number' || Date.now() > issuedAt + ALIGNMENT_UNDO_WINDOW_MS) throw expired();
      const handle = host.boundHandler(modules, hooks, tx);
      try {
        await handle({ requestId: token, type: undoCommand, purpose: 'storage', input: { id: write.id, expectedRev: write.rev } });
        const companion = recordedInput?.companionUndo;
        if (companion && typeof companion.id === 'string' && typeof companion.rev === 'number') {
          await handle({
            id: commandId(stableId(undoCommand, 'decision', token)), type: undoCommand, purpose: 'storage',
            input: { id: companion.id, expectedRev: companion.rev },
          });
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
      if (input.action === 'decide') return commitDecision(input);
      return commitWithUndo(campaignArcType, singletonId(campaignArcType), input);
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
