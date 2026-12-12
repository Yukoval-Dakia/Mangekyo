import { radarArguments } from '@mangekyo/teaching/workspace-tools';
import { canonicalJsonString, type ExternalSourceRecipient, type FactSnapshot, type ReadTransaction } from '@mangekyo/kernel';
import { readCurrentValueDerivations } from '@mangekyo/kernel/host-api';
import {
  createRetentionReader, type Access, type RadarSlot, type RetentionBasis, type RetentionValue, type SourceTrack,
} from '@mangekyo/module-activity/views/learner-radar-support';
import { isStandaloneWorkbookPaper, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { readLearningOverview } from '@mangekyo/module-activity/views/learning-overview';
import { isSourceFactId } from '@mangekyo/module-activity/views/source-values';
import { radarInventory, radarOverview } from '@mangekyo/module-activity/views/workspace';
import { checkStudioExternalFact } from '../core/external-source-host.ts';
import { purpose } from '../core/identity.ts';
import type { WorkspaceSourceRecipient } from './source-read.ts';
import { whenAvailable } from './research-settings.ts';
import { readRadarTodo } from './understanding-read.ts';
import { retentionHistoryValid } from './retention-history.ts';
import { workspaceQuery } from './workspace-read.ts';

export type { Access, RadarSlot, RetentionBasis };
export const {
  isRadarRetentionSlot, readRetentionBasis, readMissedPosttest, readRetentionRadar, readAuthorizedRetention, readForgettingRisks,
} = createRetentionReader(
  purpose, readCurrentValueDerivations<RetentionValue>, retentionHistoryValid,
  async (tx, facts, maySend) => (await whenAvailable(async () => {
    for (const fact of facts) await checkStudioExternalFact(tx, fact, purpose, maySend);
    return true;
  })) === true,
);

const unknown = { state: 'unknown' } as const;

export async function readLearnerRadar(
  tx: ReadTransaction, args: Record<string, unknown>, maySend: ExternalSourceRecipient,
  track: SourceTrack, trackRetention?: (basis: RetentionBasis) => void,
) {
  const query = radarArguments(args, isSourceFactId);
  if (!query) {
    return { view: { ok: false, code: 'invalid_args', message: 'horizon_hours 须为 1–168 的整数，scope 只接受 subject_id 或最多 8 个 kc_ids。' } };
  }
  const prerequisites = {
    tool: 'search_workspace', args: { hops: 2, direction: 'inbound', edgeKinds: ['prereq_of'] }, required: ['conceptId'],
  };
  if (query.scoped) {
    return {
      view: {
        retention: unknown, goal: unknown, tasks: unknown, inventory: unknown, in_flight_todos: unknown,
        prerequisites, unappliedFilters: ['scope'], reason: '当前保持结果、任务和库存没有可靠的学科或知识点归属。',
      },
    };
  }
  const retention = trackRetention
    ? await readRetentionRadar(tx, { callerPurpose: purpose, maySend }, {
        track: trackRetention, ...(query.horizon ? { horizon: query.horizon } : {}),
      })
    : unknown;
  const observed = new Map<string, FactSnapshot>();
  const overview = await readLearningOverview(tx, {
    callerPurpose: purpose, maySend: (_, fact) => maySend(fact), track: fact => observed.set(fact.ref.id, fact),
  });
  const projected = radarOverview(overview, 3);
  for (const id of projected.witnessIds) {
    const fact = observed.get(id);
    if (fact) track(fact, 'following');
  }
  const inventory = await workspaceQuery(tx, { kind: 'paper' }, {
    recipient: 'workspace', track,
    maySend: fact => fact.type === workbookPaperType && maySend(fact) && isStandaloneWorkbookPaper(fact.value),
  });
  const todo = await readRadarTodo(tx, maySend);
  if (todo) track(todo.fact, 'following');
  return {
    view: {
      retention, prerequisites, ...projected.view,
      inventory: radarInventory(inventory && 'results' in inventory ? inventory.results : []),
      in_flight_todos: todo?.view ?? unknown,
    },
    todoBasis: todo?.basis,
  };
}

export async function verifyRetentionBases(
  tx: ReadTransaction,
  bases: Iterable<RetentionBasis>,
  maySend: WorkspaceSourceRecipient,
): Promise<boolean> {
  for (const basis of bases) {
    const actual = await readRetentionBasis(tx, basis.slot, { callerPurpose: purpose, maySend });
    if (!actual || canonicalJsonString(actual) !== canonicalJsonString(basis)) return false;
  }
  return true;
}
