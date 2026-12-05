import type { Db, LearnerId, ReadTransaction } from '../../kernel/src/host-api.ts';
import { campaignArcType, normalizeCampaignArcPhase } from '../../modules/plan/campaign-arc.ts';
import { normalizeSubjectPosture, subjectPostureType } from '../../modules/plan/capacity-ledger.ts';
import { alignmentDecisionType, extractStrategicStateFromFacts, projectStrategicAlignment, type RawStrategicFactRow, type StrategicAlignmentSnapshot } from '../../modules/plan/strategic-alignment.ts';
import { getStrategicBlankScopeIds, normalizeTriageTier, triagePolicyType, upsertTriageEntry } from '../../modules/plan/triage-policy.ts';
import type { RoutePack } from '../host-core/context.ts';
import { RequestError } from '../host-core/endpoint-kit.ts';
import { stableId, studioLearner } from '../host-core/identity.ts';

type UndoRecord = { readonly type: string; readonly id: string; readonly previous: Record<string, unknown> | null; readonly expiresAt: number };

const FACT_TYPES = [campaignArcType, triagePolicyType, subjectPostureType, alignmentDecisionType, 'plan.rule'] as const;
const INGEST_TYPES = ['activity.material', 'activity.workbookPaper', 'capture.intake'] as const;

async function queryFacts(tx: ReadTransaction, types: readonly string[]): Promise<readonly RawStrategicFactRow[]> {
  const { rows } = await tx.query<RawStrategicFactRow>(
    `SELECT f.id, f.type, r.data FROM facts f
     JOIN fact_revs r ON (r.learner_id, r.fact_id, r.rev) = (f.learner_id, f.id, f.current_rev)
     WHERE f.learner_id = $1 AND f.retracted_rev IS NULL AND f.type = ANY($2::text[])
     ORDER BY r.tick DESC, f.id ASC`,
    [tx.learner, [...types]],
  );
  return rows;
}

async function upsertFact(db: Db, learner: LearnerId, type: string, id: string, data: Record<string, unknown>) {
  return db.tx({ learner }, (tx) =>
    tx.withLearnerWrite(async (tick) => {
      const { rows } = await tx.query<{ current_rev: number; data: Record<string, unknown> }>(
        `SELECT f.current_rev, r.data FROM facts f
         JOIN fact_revs r ON (r.learner_id, r.fact_id, r.rev) = (f.learner_id, f.id, f.current_rev)
         WHERE f.learner_id = $1 AND f.id = $2`,
        [learner, id],
      );
      const prev = rows[0];
      const nextRev = prev ? prev.current_rev + 1 : 1;
      const cmdId = stableId('strategic', type, id, String(tick));
      if (!prev) {
        await tx.query(
          `INSERT INTO facts (learner_id, id, type, current_rev, access_epoch, purpose, sticky, created_tick, changed_tick)
           VALUES ($1, $2, $3, 1, 0, ARRAY['storage','teaching'], false, $4, $4)`,
          [learner, id, type, tick],
        );
      } else {
        await tx.query(
          `UPDATE facts SET current_rev = $3, changed_tick = $4, retracted_rev = NULL WHERE learner_id = $1 AND id = $2`,
          [learner, id, nextRev, tick],
        );
      }
      await tx.query(
        `INSERT INTO fact_revs (learner_id, fact_id, rev, data, purpose, sticky, kind, author, command_id, tick)
         VALUES ($1, $2, $3, $4::jsonb, ARRAY['storage','teaching'], false, 'value', 'learner', $5, $6)`,
        [learner, id, nextRev, JSON.stringify(data), cmdId, tick],
      );
      return prev ? prev.data : null;
    }),
  );
}

export function openStrategicAlignment(db: Db, options: { readonly learner?: LearnerId; readonly now?: () => string } = {}) {
  const learner = options.learner ?? studioLearner;
  const nowFn = options.now ?? (() => new Date().toISOString());
  const undoStore = new Map<string, UndoRecord>();
  const singletonId = (type: string) => stableId('strategic-singleton', learner, type);

  const loadSnapshot = async (params?: URLSearchParams): Promise<StrategicAlignmentSnapshot> =>
    db.snapshot({ learner }, async (tx) => {
      const [rows, ingests] = await Promise.all([queryFacts(tx, FACT_TYPES), queryFacts(tx, INGEST_TYPES)]);
      const s = extractStrategicStateFromFacts(rows, ingests);
      const timeZone = params?.get('timeZone') ?? undefined;
      return projectStrategicAlignment({
        now: nowFn(),
        campaign: { ...(timeZone ? { timeZone } : {}), exams: s.exams, dormantScopes: s.dormantScopes, manualOverride: normalizeCampaignArcPhase(s.manualOverride) },
        triagePolicy: s.triagePolicy,
        capacity: { subjects: s.subjects, weeklyAvailableHours: s.weeklyAvailableHours, weeksRemaining: s.weeksRemaining },
        schoolPulse: { recentIngests10d: s.recentIngests10d },
        semesterSwitched: s.semesterSwitched,
        shownCountThisYear: s.shownCountThisYear,
        dismissedInflectionIds: s.dismissedInflectionIds,
      });
    });

  const commitWithUndo = async (type: string, id: string, data: Record<string, unknown>) => {
    const previous = await upsertFact(db, learner, type, id, data);
    const undoToken = stableId('undo', id, nowFn(), String(Date.now()));
    undoStore.set(undoToken, { type, id, previous, expiresAt: Date.now() + 10_000 });
    return { ...(await loadSnapshot()), undoToken };
  };

  const applyUndo = async (token: string) => {
    const rec = undoStore.get(token);
    if (!rec || Date.now() > rec.expiresAt) throw new RequestError(409, '撤销窗口已过期。');
    undoStore.delete(token);
    await upsertFact(db, learner, rec.type, rec.id, rec.previous ?? {});
    return loadSnapshot();
  };

  return {
    getAlignment: loadSnapshot,
    readStrategicBlankScopes: async (tx?: ReadTransaction): Promise<ReadonlySet<string>> => {
      const readBlank = async (readTx: ReadTransaction) =>
        getStrategicBlankScopeIds(extractStrategicStateFromFacts(await queryFacts(readTx, [triagePolicyType]), []).triagePolicy);
      return tx ? readBlank(tx) : db.snapshot({ learner }, readBlank);
    },
    saveTriage: async (input: Record<string, unknown>) => {
      if (typeof input.undoToken === 'string') return applyUndo(input.undoToken);
      const snap = await loadSnapshot();
      if (typeof input.subjectId === 'string' && input.posture !== undefined) {
        const posture = normalizeSubjectPosture(input.posture);
        if (!posture) throw new RequestError(400, '无效的学科姿态。');
        const current = snap.capacityLedger.subjectSummaries.map((s) => ({
          subjectId: s.subjectId, label: s.label, posture: s.subjectId === input.subjectId ? posture : s.posture, requiredHours: s.effectiveRequiredHours || 6,
        }));
        const next = current.some((s) => s.subjectId === input.subjectId)
          ? current
          : [...current, { subjectId: input.subjectId, label: String(input.label ?? input.subjectId), posture, requiredHours: Number(input.requiredHours) || 6 }];
        return commitWithUndo(subjectPostureType, singletonId(subjectPostureType), { subjects: next });
      }
      const tier = normalizeTriageTier(input.tier);
      if (!tier || typeof input.scopeId !== 'string' || !input.scopeId.trim()) throw new RequestError(400, '需要有效的板块与战略分层。');
      const { policy } = upsertTriageEntry(snap.triagePolicy, {
        scopeId: input.scopeId, tier, source: 'manual', updatedAt: nowFn(),
        ...(typeof input.label === 'string' ? { label: input.label } : {}),
        ...(typeof input.capBoundary === 'string' ? { capBoundary: input.capBoundary } : {}),
        ...(typeof input.revisitCondition === 'string' ? { revisitCondition: input.revisitCondition } : {}),
      });
      return commitWithUndo(triagePolicyType, singletonId(triagePolicyType), policy as unknown as Record<string, unknown>);
    },
    saveCampaign: async (input: Record<string, unknown>) => {
      if (input.action === 'undo' && typeof input.undoToken === 'string') return applyUndo(input.undoToken);
      if (input.action === 'decide' && typeof input.briefId === 'string') {
        return commitWithUndo(alignmentDecisionType, stableId('decision', learner, input.briefId), { briefId: input.briefId, decision: input.decision ?? 'approved', decidedAt: nowFn() });
      }
      const snap = await loadSnapshot();
      const existingRaw = await db.snapshot({ learner }, async (tx) => {
        const rows = await queryFacts(tx, [campaignArcType]);
        return rows[0]?.data && typeof rows[0].data === 'object' && !Array.isArray(rows[0].data)
          ? (rows[0].data as Record<string, unknown>)
          : {};
      });
      const phase = input.phase === null ? null : normalizeCampaignArcPhase(input.phase);
      const payload: Record<string, unknown> = {
        ...existingRaw,
        ...(input.phase !== undefined ? { manualOverride: phase } : {}),
        ...(Array.isArray(input.exams) ? { exams: input.exams } : {}),
        ...(Array.isArray(input.dormantScopes) ? { dormantScopes: input.dormantScopes } : {}),
        ...(typeof input.weeklyAvailableHours === 'number' ? { weeklyAvailableHours: input.weeklyAvailableHours } : {}),
        ...(typeof input.weeksRemaining === 'number' ? { weeksRemaining: input.weeksRemaining } : {}),
      };
      void snap;
      return commitWithUndo(campaignArcType, singletonId(campaignArcType), payload);
    },
  };
}

export type StrategicAlignmentService = ReturnType<typeof openStrategicAlignment>;

export function createStrategicAlignmentRoutePack(service: StrategicAlignmentService): RoutePack {
  return ({ get, put, post }) => {
    get('/api/strategic/alignment', (_p, url) => service.getAlignment(url.searchParams));
    put('/api/strategic/triage', (input) => service.saveTriage(input));
    post('/api/strategic/campaign', (input) => service.saveCampaign(input));
  };
}
