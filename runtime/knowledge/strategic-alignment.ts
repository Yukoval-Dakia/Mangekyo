import { randomUUID } from 'node:crypto';
import { commandId, isKernelErrorKind, type CommandReceipt, type Db, type Json, type LearnerId, type ReadTransaction } from '../../kernel/src/host-api.ts';
import { readRecordedCommand } from '../../kernel/src/commands/handle.ts';
import { campaignArcType, normalizeCampaignArcPhase } from '../../modules/plan/campaign-arc.ts';
import { subjectPostureType } from '../../modules/plan/capacity-ledger.ts';
import { ALIGNMENT_UNDO_WINDOW_MS, alignmentDecisionType, extractStrategicStateFromFacts, projectStrategicAlignment, StrategicInputError, type RawStrategicFactRow, type StrategicAlignmentSnapshot } from '../../modules/plan/strategic-alignment.ts';
import { getStrategicBlankScopeIds, triagePolicyType } from '../../modules/plan/triage-policy.ts';
import type { RoutePack } from '../host-core/context.ts';
import { RequestError } from '../host-core/endpoint-kit.ts';
import { createStudioCommandHooks } from '../host-core/command-hooks.ts';
import { stableId, studioHost, studioLearner, studioModule, ulidExact } from '../host-core/identity.ts';

const saveCommand = 'plan.saveStrategicAlignment';
const undoCommand = 'plan.undoStrategicAlignment';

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

export function openStrategicAlignment(db: Db, options: { readonly learner?: LearnerId; readonly now?: () => string } = {}) {
  const learner = options.learner ?? studioLearner;
  const nowFn = options.now ?? (() => new Date().toISOString());
  const host = studioHost(db, { learner });
  const hooks = createStudioCommandHooks();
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

  const commitWithUndo = async (type: string, id: string, input: Record<string, unknown>) => {
    const modules = [await studioModule('plan')];
    const { expectedRev, ...patch } = input;
    const undoToken = stableId(saveCommand, randomUUID());
    try {
      await host.lockedTx(tx => host.boundHandler(modules, hooks, tx)({
        id: commandId(undoToken), type: saveCommand, purpose: 'storage',
        input: { type, id, patch: patch as Json, now: nowFn(), issuedAt: Date.now(), ...(expectedRev === undefined ? {} : { expectedRev: expectedRev as Json }) },
      }));
    } catch (error) {
      if (error instanceof StrategicInputError) throw new RequestError(400, error.message);
      if (isKernelErrorKind(error, 'revision_conflict')) throw new RequestError(409, '战略安排已有更新，请重新读取。');
      throw error;
    }
    return { ...(await loadSnapshot()), undoToken };
  };

  const applyUndo = async (token: string) => {
    const expired = () => new RequestError(409, '撤销窗口已过期。');
    if (!ulidExact.test(token)) throw expired();
    const modules = [await studioModule('plan')];
    await host.lockedTx(async tx => {
      const original = await readRecordedCommand(tx, commandId(token));
      if (original?.type !== saveCommand || original.state !== 'done') throw expired();
      const envelope = original.input as { input?: { issuedAt?: number } };
      const issuedAt = envelope.input?.issuedAt;
      const write = (original.receipt as CommandReceipt).wrote[0];
      if (!write || typeof issuedAt !== 'number' || Date.now() > issuedAt + ALIGNMENT_UNDO_WINDOW_MS) throw expired();
      try {
        await host.boundHandler(modules, hooks, tx)({
          requestId: token, type: undoCommand, purpose: 'storage',
          input: { id: write.id, expectedRev: write.rev },
        });
      } catch (error) {
        if (isKernelErrorKind(error, 'revision_conflict')) throw new RequestError(409, '战略安排已有更新，无法撤销该版本。');
        throw error;
      }
    });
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
      const type = typeof input.subjectId === 'string' && input.posture !== undefined ? subjectPostureType : triagePolicyType;
      return commitWithUndo(type, singletonId(type), input);
    },
    saveCampaign: async (input: Record<string, unknown>) => {
      if (input.action === 'undo') {
        if (typeof input.undoToken !== 'string') throw new RequestError(400, '缺少撤销标识。');
        return applyUndo(input.undoToken);
      }
      if (input.action === 'decide') {
        if (typeof input.briefId !== 'string' || !input.briefId.trim()) throw new RequestError(400, '缺少战略简报标识。');
        return commitWithUndo(alignmentDecisionType, stableId('decision', learner, input.briefId), input);
      }
      return commitWithUndo(campaignArcType, singletonId(campaignArcType), input);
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
