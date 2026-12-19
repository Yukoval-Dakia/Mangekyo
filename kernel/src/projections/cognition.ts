import { canonicalJsonString } from '../commands/canonical.ts';
import { listFactsStatus, readLearnerClock } from '../commands/fact-queries.ts';
import { queryOne, queryRows } from '../db/insert.ts';
import { lockLearner, readStillAuthorized } from '../db/learner.ts';
import { liveReadCheck, type DbTransaction, type ReadTransaction } from '../db/types.ts';
import { derivationId, type FactId, type LearnerId, type Tick } from '../declarations/ids.ts';
import { stableId } from '../declarations/random.ts';
import type { Json } from '../declarations/types.ts';
import { parseManifest } from '../derivations/manifest.ts';
import { storeSettledValue } from '../derivations/settled-value.ts';
import type { BusWitness } from '../pipeline-contracts.ts';
import { LifecycleError } from '../lifecycle.ts';
import { verifyManifestAuth } from './barrier.ts';
import {
  cognitionCheckpointSlot as slotType, publishConceptCheckpoints, readConceptCheckpoints,
} from './checkpoint.ts';

// The learner intercept couples even disconnected concepts. Never splice independently selected KC states.
const key = 'graph';
const algorithm = (method: string) => `graph-replay-v1/${method}`;
const identity = (method: string, manifest: unknown, value: unknown) =>
  derivationId(stableId(slotType, key, algorithm(method), canonicalJsonString(manifest), canonicalJsonString(value)));

type Candidate = {
  learner: LearnerId; watermark: Tick; method: string; state: string;
  refs: readonly BusWitness[]; graph: readonly { id: string; rev?: number }[];
  attempts?: readonly unknown[];
  assessments: readonly { slotType: string; slotKey: string; derivationId: string }[];
};

export async function publishCognitionCheckpoint(tx: DbTransaction, candidate: Candidate) {
  const { learner, watermark, method, state, graph, refs, attempts } = candidate;
  if (learner !== tx.learner || !refs.length || refs.some(ref => ref.learner !== learner)) return;
  await lockLearner(tx, learner);
  if (await readLearnerClock(tx) !== watermark) return;
  const nodes = await listFactsStatus(tx, graph.map(row => row.id));
  const revisions = Object.fromEntries(graph.map(ref => [ref.id, ref.rev]));
  if (nodes.length !== Object.keys(revisions).length) return;
  const inputs = refs.map(({ id, rev, mode, accessEpoch }) => ({
    kind: 'fact', id, rev: Number(rev), mode, accessEpoch,
  }));
  for (const node of nodes) {
    const expected = revisions[node.id];
    if (node.retractedRev !== null || (expected !== undefined && expected !== node.currentRev)) return;
    inputs.push({ kind: 'fact', id: node.id, rev: node.currentRev, mode: 'following', accessEpoch: node.accessEpoch });
  }
  const assessments = candidate.assessments.map(slot => ({ kind: 'slot', mode: 'following', ...slot }));
  const basis = parseManifest({
    version: 1, learner, purpose: 'storage', gatherTick: watermark, inputs: [...inputs, ...assessments],
  });
  const barrier = await verifyManifestAuth(tx, [{ manifest: basis }]);
  if (barrier.verdicts[0]?.kind !== 'valid' || barrier.verdicts[0].freshness !== 'current') return;
  const held = await queryOne(tx,
    `SELECT 1 FROM facts f JOIN fact_revs r
       ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     WHERE f.learner_id=$1 AND f.type='companion.memoryHold' AND f.retracted_rev IS NULL
       AND r.data->'held'='true'::jsonb LIMIT 1`, [learner]);
  if (held) return;
  const previous = await queryOne<{ id: string }>(tx,
    'SELECT current_id AS id FROM slot_state WHERE learner_id=$1 AND slot_type=$2 AND slot_key=$3',
    [learner, slotType, key]);
  const rows: Json = attempts ? JSON.parse(canonicalJsonString(attempts)) : null;
  const value = { kind: 'value', value: { state, auth: barrier.authChangedTick, attempts: rows } };
  await tx.withLearnerWrite(async tick => {
    const manifest = { ...basis, gatherTick: tick };
    const id = identity(method, manifest, value);
    await storeSettledValue(tx, tick, {
      kind: 'publish', previous: previous?.id ? derivationId(previous.id) : null, slotType, key, id,
      deriver: algorithm(method), scope: { partition: key }, value, manifest,
    }, { onSlotChanged: async () => {} });
    await publishConceptCheckpoints(tx, slotType, tick, [id], 'partition');
  });
}

// Only standalone, fully accounted workbook attempts may skip extraction. Corrections, appeals,
// changes to any older source or grading slots require the authoritative domain reader again.
async function appendedAttempts(tx: ReadTransaction, tick: Tick) {
  const changed = await queryRows<{ id: FactId; type: string; appended: boolean }>(tx,
    `SELECT id,type,current_rev=1 AND created_tick>$2 AND retracted_rev IS NULL AS appended
     FROM facts WHERE learner_id=$1 AND changed_tick>$2 ORDER BY created_tick DESC,id`, [tx.learner, tick]);
  if (changed.some(row => !row.appended || row.type === 'activity.workbookCorrection' ||
      row.type === 'learner.workbookAppealGrade')) return;
  const dynamic = await queryOne(tx,
    `SELECT 1 FROM slot_state WHERE learner_id=$1 AND changed_tick>$2
       AND slot_type IN ('activity.workbookFormalAssessment','activity.workbookRubricAssessment')
     UNION ALL SELECT 1 FROM facts WHERE learner_id=$1 AND type='activity.retentionPosttestSubmission'
       AND retracted_rev IS NULL LIMIT 1`, [tx.learner, tick]);
  if (dynamic) return;
  return changed.filter(row => row.type === 'activity.workbookAttempt').map(row => row.id);
}

export async function readCognitionCheckpoint(tx: ReadTransaction, method: string) {
  const [row] = await readConceptCheckpoints(tx, slotType, algorithm(method), [key], [], [], 'partition');
  if (!row || row.slotKey !== key || identity(method, row.manifest, row.value) !== row.id) return;
  const manifest = parseManifest(row.manifest);
  if (manifest.learner !== tx.learner || manifest.gatherTick !== row.gatherTick) return;
  type Stored = { value: { state: string; auth: Tick; attempts: Json[] | null } };
  const { state, auth, attempts } = (row.value as Stored).value;
  const barrier = await verifyManifestAuth(tx, [{ manifest }]);
  if (auth !== barrier.authChangedTick || barrier.verdicts[0]?.kind !== 'valid' ||
      barrier.verdicts[0].freshness !== 'current') return;
  const appended = attempts && await appendedAttempts(tx, row.gatherTick);
  const assertCurrent = async () => {
    const current = await (tx[liveReadCheck]?.(auth) ?? readStillAuthorized(tx, tx.learner, auth));
    if (!current) throw new LifecycleError(409, '认知依据已变更。', 'auth_barrier_stale');
  };
  await assertCurrent();
  return { state, assertCurrent, ...(attempts && appended && { prefix: { attempts, appended } }) };
}
