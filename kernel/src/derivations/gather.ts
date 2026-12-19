import { z } from 'zod';
import { canonicalJsonString } from '../commands/canonical.ts';
import { readLearnerRow } from '../commands/fact-queries.ts';
import {
  bindFactDraftState, bindFactGrantHistory, bindFactIndex, bindFactMemoryHolds, createCommandReadContext,
} from '../commands/reads.ts';
import { queryOne, queryRows } from '../db/insert.ts';
import type { Db, ReadTransaction } from '../db/types.ts';
import { derivationId, factId, learnerId, type FactId, type Revision, type Tick } from '../declarations/ids.ts';
import type { GatherContext, GatherInput, Json, JsonObject, Outcome, ReadContext, SlotRef, Waiting } from '../declarations/types.ts';
import { checkTargets } from '../work/wait.ts';
import { outcomeSchema, parseManifest, planSchema, type Manifest } from './manifest.ts';
import { revalidateManifest } from './revalidate.ts';

const slotRef = z.object({ learner: z.string().transform(learnerId), type: z.string().min(1), key: z.string() }).strict();
const factRef = z.object({
  learner: z.string().transform(learnerId), id: z.string().transform(factId),
  rev: z.number().int().positive().transform(v => v as Revision),
}).strict();
const waitingSchema = z.object({
  kind: z.literal('waiting'),
  targets: z.array(z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('slot'), ref: slotRef }).strict(),
    z.object({ kind: z.literal('fact'), ref: factRef }).strict(),
    z.object({ kind: z.literal('range'), slotType: z.string().min(1), scope: z.record(z.string(), z.json()) }).strict(),
  ])).min(1),
}).strict();

export type WaitWitness = Readonly<{ ref: SlotRef; changedTick: Tick }>;
export class MissingSlotInputs extends Error {
  constructor(readonly witnesses: readonly [WaitWitness, ...WaitWitness[]]) { super('Slot inputs are not available'); }
}
export type GatherSnapshot = Readonly<{ manifest: Manifest; plan: GatherInput<Json> | Waiting; waits: readonly WaitWitness[] }>;
type SlotRow = { current_id: string | null; changed_tick: string; last_error: unknown };

async function slotIdOrWait(tx: ReadTransaction, ref: SlotRef, row: SlotRow | undefined): Promise<string | WaitWitness> {
  const changedTick = (row?.changed_tick ?? '0') as Tick;
  if (!row?.current_id ||
      (row.last_error !== null && (await checkTargets(tx, [{ slotType: ref.type, slotKey: ref.key, changedTick }])) !== 'ready')) {
    return { ref, changedTick };
  }
  return row.current_id;
}
export async function gatherSnapshot(
  db: Db, scope: Readonly<{ learner: Manifest['learner']; purpose: string }>,
  gather: (ctx: GatherContext) => GatherInput<Json> | Waiting | Promise<GatherInput<Json> | Waiting>,
): Promise<GatherSnapshot> {
  return db.snapshot({ learner: scope.learner }, async tx => {
    const clock = await readLearnerRow(tx);
    const manifest = parseManifest({ version: 1, learner: tx.learner, purpose: scope.purpose, gatherTick: clock?.clock, inputs: [] });
    const waits: WaitWitness[] = [], base = createCommandReadContext(tx, scope.purpose);
    let open = true, pending = 0;
    const track = async <T>(read: () => Promise<T>): Promise<T> => {
      if (!open) throw new Error('Gather context has closed');
      pending++;
      try {
        const result = await read();
        if (!open) throw new Error('Gather context has closed');
        return result;
      } finally { pending--; }
    };
    const recordSlot = async <Value>(ref: SlotRef) => {
      if (ref.learner !== tx.learner) throw new Error('Slot learner does not match snapshot');
      const state = await queryOne<SlotRow>(
        tx, 'SELECT current_id, changed_tick::text, last_error FROM slot_state WHERE learner_id=$1 AND slot_type=$2 AND slot_key=$3',
        [tx.learner, ref.type, ref.key],
      );
      const id = await slotIdOrWait(tx, ref, state);
      if (typeof id !== 'string') throw new MissingSlotInputs([id]);
      const verdict = await revalidateManifest(tx, parseManifest({
        ...manifest, inputs: [{ kind: 'slot', slotType: ref.type, slotKey: ref.key, derivationId: id, mode: 'following' }],
      }));
      if (verdict.kind === 'invalid') throw new Error(verdict.reason);
      const val = await queryOne<{ value: unknown }>(tx, 'SELECT value FROM derivations WHERE learner_id=$1 AND id=$2', [tx.learner, id]);
      return { id: derivationId(id), slot: ref, outcome: outcomeSchema.parse(val?.value) as Outcome<Value> };
    };
    const gatherRead: ReadContext = {
        fact: <Value = Json>(id: FactId, options: Parameters<ReadContext['fact']>[1]) => track(async () => {
          const snapshot = await base.fact<Value>(id, options);
          manifest.inputs.push({ kind: 'fact', id, rev: snapshot.ref.rev, accessEpoch: snapshot.accessEpoch, mode: options.mode });
          return snapshot;
        }),
        slot: <Value = Json>(ref: SlotRef, options: Parameters<ReadContext['slot']>[1]) => track(async () => {
          const snapshot = await recordSlot<Value>(ref);
          manifest.inputs.push({ kind: 'slot', slotType: ref.type, slotKey: ref.key, derivationId: snapshot.id, mode: options.mode });
          return snapshot;
        }),
        range: <Value = Json>(slotType: string, rangeScope: JsonObject) => track(async () => {
          const rows = await queryRows<SlotRow & { slot_key: string }>(tx, `SELECT slot_key, current_id, changed_tick::text, last_error
            FROM slot_state WHERE learner_id=$1 AND slot_type=$2 AND evidence_eligible AND scope_keys @> $3::jsonb ORDER BY slot_key`,
          [tx.learner, slotType, canonicalJsonString(rangeScope)]);
          const witnesses: WaitWitness[] = [];
          for (const row of rows) {
            const id = await slotIdOrWait(tx, { learner: tx.learner, type: slotType, key: row.slot_key }, row);
            if (typeof id !== 'string') witnesses.push(id);
          }
          if (witnesses[0]) throw new MissingSlotInputs([witnesses[0], ...witnesses.slice(1)]);
          const members = [];
          for (const row of rows) members.push(await recordSlot<Value>({ learner: tx.learner, type: slotType, key: row.slot_key }));
          manifest.inputs.push(parseManifest({
            ...manifest,
            inputs: [{
              kind: 'range', slotType, scope: rangeScope, watermark: manifest.gatherTick,
              members: members.map(m => ({ slotKey: m.slot.key, derivationId: m.id })),
            }],
          }).inputs[0]!);
          return { watermark: manifest.gatherTick, members };
        }),
    };
    const ctx: GatherContext = {
      learner: tx.learner, snapshotTick: manifest.gatherTick,
      read: bindFactIndex(
        bindFactDraftState(bindFactMemoryHolds(bindFactGrantHistory(gatherRead, tx), tx), tx, scope.purpose),
        tx, scope.purpose,
      ),
    };
    let plan: GatherInput<Json> | Waiting;
    try {
      const result = await gather(ctx);
      canonicalJsonString(result);
      if (result.kind === 'waiting') {
        const parsed = waitingSchema.parse(result);
        for (const target of parsed.targets) {
          if (target.kind !== 'range' && target.ref.learner !== tx.learner) throw new Error('Wait target learner does not match snapshot');
          if (target.kind === 'slot') {
            const observed = await queryOne<{ changed_tick: string }>(
              tx, 'SELECT changed_tick::text FROM slot_state WHERE learner_id=$1 AND slot_type=$2 AND slot_key=$3',
              [tx.learner, target.ref.type, target.ref.key],
            );
            waits.push({ ref: target.ref, changedTick: (observed?.changed_tick ?? '0') as Tick });
          }
        }
        plan = { kind: 'waiting', targets: [parsed.targets[0]!, ...parsed.targets.slice(1)] };
      } else plan = planSchema.parse(result);
    } catch (error) {
      if (!(error instanceof MissingSlotInputs)) throw error;
      waits.push(...error.witnesses);
      plan = {
        kind: 'waiting',
        targets: [{ kind: 'slot', ref: waits[0]!.ref }, ...waits.slice(1).map(w => ({ kind: 'slot' as const, ref: w.ref }))],
      };
    } finally { open = false; }
    if (pending) throw new Error('Gather returned with unfinished reads');
    return { manifest: parseManifest(manifest), plan, waits };
  });
}
