import { setTimeout as delay } from 'node:timers/promises';
import { expect } from 'vitest';
import { readSlotStatus } from '../src/commands/fact-queries.ts';
import type { CommandHooks } from '../src/commands/contracts.ts';
import type { CandidateHooks } from '../src/derivations/candidate.ts';
import { createCommandHandler } from '../src/commands/handle.ts';
import { defineSlot } from '../src/declarations/define.ts';
import { commandId, factId, learnerId } from '../src/declarations/ids.ts';
import { deriveDeclarationSurface } from '../src/declarations/surface.ts';
import type { GatherContext, Json } from '../src/declarations/types.ts';
import { sealCandidate, submitCandidate } from '../src/derivations/candidate.ts';
import { gatherSnapshot } from '../src/derivations/gather.ts';
import { createPropagationHooks } from '../src/derivations/propagation.ts';
import { readEffectiveSlotVersion } from '../src/derivations/revalidate.ts';
import { newUlid } from '../src/work/identity.ts';
import { requestWork } from '../src/work/index.ts';
import { noteModule } from './commands/fixture.ts';
import { withLearnerDatabase } from './learner-database.ts';

const learner = learnerId('01KFS4AAA00000000000000000');
const purpose = 'teaching';
const input = (data: Json) => ({ kind: 'input' as const, data, effects: [] });
const policy = (type: string) => ({ deriver: type, purpose, slot: { type } });
type DomainModule = Parameters<typeof createCommandHandler>[1]['modules'][number];

export function withPrdKernel(run: (context: Awaited<ReturnType<typeof prdKernel>>) => Promise<void>,
  options: { postgres?: boolean; modules?: readonly DomainModule[] } = {}) {
  return withLearnerDatabase(learner, async database => {
    await run(await prdKernel(database, options.modules ?? []));
  }, { postgres: options.postgres ?? false });
}

async function prdKernel(database: Parameters<typeof createCommandHandler>[0], modules: readonly DomainModule[]) {
  const grade = defineSlot({ type: 'test.grade', key: () => 'one', policy: 'eager', triggers: [] });
  const mastery = defineSlot({ type: 'test.mastery', key: () => 'one', policy: 'eager',
    triggers: [{ kind: 'slot', slotType: grade.type }] });
  const hooks = createPropagationHooks([{
    slot: mastery, deriver: mastery.type, targets: (_tx, event) => event.kind === 'slot' && event.currentId
      ? [{ key: 'one', scopeKeys: {}, evidenceEligible: false }] : [],
  }]);
  const note = noteModule(['storage', purpose]);
  const checkpoints: { corrected?: CommandHooks['onFactsChanged']; accepted?: CandidateHooks['onSlotChanged'] } = {};
  const handle = createCommandHandler(database, { modules: [note, ...modules], hooks: {
    async onFactsChanged(tx, tick, changes) {
      await hooks.onFactsChanged(tx, tick, changes);
      await checkpoints.corrected?.(tx, tick, changes);
    },
  } });
  const send = (type: string, data: Json, id = commandId(newUlid()), actor: 'learner' | 'companion' = 'learner') =>
    handle({ learner, type, input: data, id, purpose: 'storage', actor });
  const record = async (text: string) => {
    const id = factId(newUlid());
    await send('note.record', { id, text });
    return id;
  };
  const correct = (id: string, text: string) => send('note.correct', { id, text, rev: 1 });
  const slot = (type: string) => ({ learner, type, key: 'one' });
  const scope = { learner };
  const snapshot = <T>(read: Parameters<typeof database.snapshot<T>>[1]) => database.snapshot(scope, read);
  const gather = (read: (ctx: GatherContext) => Json | Promise<Json>) =>
    gatherSnapshot(database, { learner, purpose }, async ctx => input(await read(ctx)));
  const request = (slotType: string) => database.tx(scope, tx => tx.withLearnerWrite(async tick => {
    await tx.insert('slot_state', { learner_id: learner, slot_type: slotType, slot_key: 'one', scope_keys: '{}', changed_tick: tick },
      { ignoreConflict: true });
    return requestWork(tx, tick, { slotType, slotKey: 'one', deriver: slotType });
  }));
  const prepare = async (type: string, read: Parameters<typeof gather>[0]) => {
    const work = await request(type);
    const sealed = await sealCandidate(database, work, policy(type), await gather(read));
    if (sealed.kind !== 'sealed') throw new Error(`Expected a sealed candidate: ${sealed.kind}`);
    const submit = (result: unknown = { kind: 'value', value: sealed.plan.data }) =>
      submitCandidate(database, work, policy(type), sealed.id, result, {
        async onSlotChanged(tx, tick, change) {
          await hooks.onSlotChanged(tx, tick, change);
          await checkpoints.accepted?.(tx, tick, change);
        },
      });
    return { sealed, submit };
  };
  const readCurrent = (type: string) => snapshot(tx => readEffectiveSlotVersion(tx, slot(type), type, purpose));
  return { database, learner, handle, send, record, correct, gather, slot, snapshot, prepare, readCurrent, grade, mastery, note, checkpoints };
}

export const follow = { mode: 'following' } as const;
type Context = Awaited<ReturnType<typeof prdKernel>>;

export async function rejectedOldCandidate({ record, prepare, grade, correct, readCurrent }: Context, readSecond: boolean) {
  const first = await record('first material');
  const second = await record('second material');
  const candidate = await prepare(grade.type, async ({ read }) => {
    const main = await read.fact(first, follow);
    if (readSecond) await read.fact(second, follow);
    return main.value;
  });
  const changed = readSecond ? second : first;
  expect(candidate.sealed.manifest.inputs.map(item => item.kind === 'fact' && item.id))
    .toEqual(readSecond ? [first, second] : [first]);
  await correct(changed, 'corrected material');
  expect(await candidate.submit()).toMatchObject({ kind: 'retry' });
  expect(await readCurrent(grade.type)).toBeUndefined();
}

export async function gradeSurvivesFailure({ grade, mastery, prepare, readCurrent, snapshot, slot }: Context) {
  const scoring = await prepare(grade.type, () => ({ score: 1, total: 1 }));
  expect(await scoring.submit()).toMatchObject({ kind: 'effective' });
  expect(await snapshot(tx => readSlotStatus(tx, mastery.type, 'one'))).toMatchObject({ lastId: null, lastError: null });
  const update = await prepare(mastery.type, async ({ read }) => (await read.slot(slot(grade.type), follow)).outcome);
  expect(await update.submit({ kind: 'failed', reason: 'mastery calculation unavailable' })).toMatchObject({ kind: 'failed' });
  expect(await snapshot(tx => readSlotStatus(tx, mastery.type, 'one'))).toMatchObject({ lastId: null, lastError: { status: 'blocked', reason: 'mastery calculation unavailable' } });
  expect(await readCurrent(grade.type)).toMatchObject({ snapshot: { outcome: { kind: 'value', value: { score: 1, total: 1 } } } });
  expect(await readCurrent(mastery.type)).toBeUndefined();
}

export async function unavailableMethod({ note, grade, prepare, readCurrent }: Context) {
  const installed = deriveDeclarationSurface([{ ...note, slots: new Map([[grade.type, grade]]),
    derivers: new Map([[grade.type, { version: 1, slot: grade.type }]]) }]);
  const candidate = await prepare(grade.type, () => 'known result');
  expect(await candidate.submit()).toMatchObject({ kind: 'effective' });
  const disabled = deriveDeclarationSurface([{ ...note, slots: new Map([[grade.type, grade]]), derivers: new Map() }]);
  expect(installed.catalog().slots).toMatchObject([{ type: grade.type, methodAvailability: 'available' }]);
  expect(disabled.catalog().slots).toMatchObject([{ type: grade.type, methodAvailability: 'unavailable' }]);
  expect(await readCurrent(grade.type)).toMatchObject({ snapshot: { id: candidate.sealed.id, outcome: { kind: 'value', value: 'known result' } } });
}


export async function raceCorrectionAndAcceptance(
  { database, record, grade, prepare, correct, readCurrent, checkpoints }: Context,
  first: 'corrected' | 'accepted',
) {
  const id = await record('original');
  const read = async ({ read }: GatherContext) => (await read.fact(id, follow)).value;
  const candidate = await prepare(grade.type, read);
  const entered = Promise.withResolvers<number>();
  const release = Promise.withResolvers<void>();
  checkpoints[first] = async tx => {
    const { rows } = await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    entered.resolve(rows[0]!.pid);
    await release.promise;
  };
  const submit = () => candidate.submit();
  const edit = () => correct(id, 'corrected');
  const [start, contend] = first === 'accepted' ? [submit, edit] : [edit, submit];
  const held = start();
  const pid = await Promise.race([entered.promise, held.then(() => { throw new Error('First transaction did not take the lock'); })]);
  const waiting = contend();
  try {
    const check = () => database.query(
      'SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) LIMIT 1', [pid],
    );
    const deadline = Date.now() + 3000;
    while (!(await check()).rowCount) {
      if (Date.now() >= deadline) throw new Error('Contending transaction did not block on the learner lock');
      await delay(10);
    }
  } finally {
    release.resolve();
    await Promise.allSettled([held, waiting]);
  }
  const [lead, trail] = await Promise.all([held, waiting]);
  const result = 'kind' in lead ? lead : trail;
  expect(result).toMatchObject({ kind: first === 'accepted' ? 'effective' : 'retry' });
  expect(await readCurrent(grade.type)).toBeUndefined();
  delete checkpoints[first];
  const rerun = await prepare(grade.type, read);
  expect(await rerun.submit()).toMatchObject({ kind: 'effective' });
  expect(await readCurrent(grade.type)).toMatchObject({
    snapshot: { outcome: { kind: 'value', value: { text: 'corrected' } } },
  });
}
