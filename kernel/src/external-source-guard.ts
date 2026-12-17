import type { DbTransaction, ReadTransaction } from './db/types.ts';
import type { LearnerId } from './declarations/ids.ts';
import { stableId } from './declarations/random.ts';
import type { FactSnapshot, JsonObject } from './declarations/types.ts';

export type RecipientId = string & { readonly __brand?: 'RecipientId' };
export const recipientId = (value: string): RecipientId => value as RecipientId;
export type ExternalSourceRecipient = ((fact: FactSnapshot) => boolean) & { recipientId?: RecipientId };
export type ExternalSourceAuthority = 'authorized' | 'withdrawn' | 'unconfirmed' | 'temporary-failure';
export type ExternalSourceVerifyOutcome = ExternalSourceAuthority | 'selection-withdrawn';
export type ExternalSourceCheck = ((fact: FactSnapshot) => Promise<void>) & {
  choose?: (proofs: readonly (readonly FactSnapshot[])[]) => Promise<number | undefined>;
};
export interface ExternalSourceBasis { readonly id: string; readonly rev: number; readonly epoch: string; readonly type: string }
export interface ExternalSourceResourceAuthority {
  readonly connectorId: string; readonly selectionId: string; readonly selectionEpoch: string;
  readonly resourceId: string; readonly watermark: string; readonly metadata?: JsonObject;
}
export type ExternalSourcePlannedResource = { readonly key: string; readonly witness: string; readonly selectionKey: string };
export interface ExternalSourceVerifyOptions {
  readonly purpose: string; readonly recipient: ExternalSourceRecipient | 'learner';
  readonly mode: 'following' | 'pinned'; readonly check?: ExternalSourceCheck; readonly remoteOnly?: boolean;
}
export interface ExternalSourceReadScope<View = ReadTransaction, Tx = DbTransaction> {
  read<T>(project: (tx: View, check: ExternalSourceCheck) => Promise<T>): Promise<T>;
  read<P, T>(project: (tx: View, check: ExternalSourceCheck) => Promise<P>, publish: (tx: Tx, check: ExternalSourceCheck) => Promise<T>): Promise<T>;
  check(tx: View): ExternalSourceCheck;
  prepareWrite?<P, T>(project: (tx: View, check: ExternalSourceCheck) => Promise<P>,
    publish: (tx: Tx, prepared: P) => Promise<T>): Promise<T>;
  publishAfterChecks<P, T>(project: (tx: Tx, check: ExternalSourceCheck, collect: boolean) => Promise<P>, publish: (tx: Tx, prepared: P) => Promise<T>): Promise<T>;
}
export interface ExternalSourceGuard {
  isExternalSource(fact: FactSnapshot): boolean;
  verifyFact(tx: ReadTransaction, fact: FactSnapshot, options: ExternalSourceVerifyOptions): Promise<FactSnapshot>;
  readScope(learner: LearnerId, options?: { readonly readOnly?: boolean; readonly signal?: AbortSignal }): ExternalSourceReadScope;
  sendBasis(tx: ReadTransaction, witnesses: Iterable<ExternalSourceBasis>, recipient: ExternalSourceRecipient, check?: ExternalSourceCheck, readPurpose?: string): Promise<ExternalSourceResourceAuthority[]>;
  confirmDispatch(resources: readonly ExternalSourceResourceAuthority[], learner?: LearnerId): Promise<void>;
  hasRemote(): boolean;
}

const unconfirmedKey = Symbol.for('@mangekyo/kernel.read-error.external-unconfirmed.v1');
const uncheckedKey = Symbol.for('@mangekyo/kernel.read-error.external-unchecked.v1');
const temporaryKey = Symbol.for('@mangekyo/kernel.read-error.external-temporary.v1');
const hasTag = (value: unknown, key: symbol) => value instanceof Error && Reflect.get(value, key) === true;

export class ExternalSourceUnconfirmedError extends Error {
  readonly [unconfirmedKey] = true;
  static override [Symbol.hasInstance](v: unknown): boolean { return super[Symbol.hasInstance](v) || (this === ExternalSourceUnconfirmedError && hasTag(v, unconfirmedKey)); }
  constructor(message = 'External source authority could not be confirmed') { super(message); this.name = 'ExternalSourceUnconfirmedError'; }
}
export class ExternalSourceTemporaryError extends ExternalSourceUnconfirmedError {
  readonly [temporaryKey] = true;
  static override [Symbol.hasInstance](v: unknown): boolean { return super[Symbol.hasInstance](v) || (this === ExternalSourceTemporaryError && hasTag(v, temporaryKey)); }
  constructor(message = 'External source is temporarily unavailable') { super(message); this.name = 'ExternalSourceTemporaryError'; }
}
export class ExternalSourceUncheckedError extends Error {
  readonly [uncheckedKey] = true;
  static override [Symbol.hasInstance](v: unknown): boolean { return super[Symbol.hasInstance](v) || (this === ExternalSourceUncheckedError && hasTag(v, uncheckedKey)); }
  constructor(message = 'External source authority has not been checked') { super(message); this.name = 'ExternalSourceUncheckedError'; }
}

export const isExternalSourceUnconfirmed = (error: unknown): boolean => error instanceof ExternalSourceUnconfirmedError;
export const isExternalSourceTransientError = (error: unknown): boolean => error instanceof ExternalSourceUnconfirmedError || error instanceof ExternalSourceUncheckedError;
export const EXTERNAL_SOURCE_DENIAL_LABEL = 'external-source-denial';
export const externalSourceDenialOwner = (selectionId: string, selectionEpoch: string): string => stableId(EXTERNAL_SOURCE_DENIAL_LABEL, selectionId, selectionEpoch);
export const externalSourceResourceKey = (a: ExternalSourceResourceAuthority): string => JSON.stringify([a.connectorId, a.selectionId, a.selectionEpoch, a.resourceId, a.watermark]);

export async function listExternalSourceDenials(tx: ReadTransaction, ownerIds: readonly string[]): Promise<ReadonlySet<string>> {
  if (!ownerIds.length) return new Set();
  const { rows } = await tx.query<{ step_key: string }>(
    `SELECT step_key FROM effects WHERE learner_id=$1 AND owner_kind='session' AND owner_id=ANY($2::text[]) AND (label=$3 OR label LIKE '%-access-denial')`,
    [tx.learner, ownerIds, EXTERNAL_SOURCE_DENIAL_LABEL],
  );
  return new Set(rows.map(r => r.step_key));
}

type Describe<P> = (fact: FactSnapshot) => Promise<P | undefined>;
type Run<Tx> = <T>(project: (tx: Tx) => Promise<T>) => Promise<T>;

export function createExternalSourceReadPlan<P extends ExternalSourcePlannedResource>(
  verify: (resource: P, signal: AbortSignal) => Promise<ExternalSourceVerifyOutcome>,
  rejected: (status?: ExternalSourceAuthority) => Error,
  signal?: AbortSignal,
) {
  const checked = new Map<string, ExternalSourceAuthority>(), resources = new Map<string, ExternalSourceAuthority>(), withdrawn = new Set<string>();
  const authorityFor = (res: P) => withdrawn.has(res.selectionKey) ? 'withdrawn' : checked.get(res.witness);

  const reader = (describe: Describe<P>): ExternalSourceCheck => Object.assign(
    async (fact: FactSnapshot) => { const res = await describe(fact); if (res && authorityFor(res) !== 'authorized') throw rejected(authorityFor(res)); },
    { async choose(proofs: readonly (readonly FactSnapshot[])[]) {
      let unchecked = false;
      for (const [index, proof] of proofs.entries()) {
        const states = (await Promise.all(proof.map(describe))).map(res => res ? authorityFor(res) : 'authorized');
        if (states.every(s => s === 'authorized')) return index;
        if (states.every(s => s === 'authorized' || s === undefined)) unchecked = true;
      }
      if (unchecked) throw rejected();
      return undefined;
    } },
  );
  function prepare(describe: Describe<P>) {
    const required = new Map<string, P>(), groups: P[][][] = [];
    const active = new Map<string, { users: number; controller: AbortController; task: Promise<ExternalSourceAuthority> }>();
    const collect: ExternalSourceCheck = Object.assign(
      async (fact: FactSnapshot) => { const res = await describe(fact); if (res) required.set(res.witness, res); },
      { async choose(proofs: readonly (readonly FactSnapshot[])[]) {
        const group = await Promise.all(proofs.map(async proof => (await Promise.all(proof.map(describe))).filter(r => r !== undefined)));
        const local = group.findIndex(proof => proof.length === 0);
        if (local >= 0) return local;
        if (group.length) groups.push(group);
        return undefined;
      } },
    );
    function acquire(res: P) {
      const done = withdrawn.has(res.selectionKey) ? 'withdrawn' : resources.get(res.key);
      if (done) return { task: Promise.resolve(done), release() {} };
      let entry = active.get(res.key);
      if (!entry) {
        const controller = new AbortController(), abort = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
        const task = verify(res, abort).then(authority => {
          abort.throwIfAborted();
          if (authority === 'selection-withdrawn') {
            withdrawn.add(res.selectionKey);
            return 'withdrawn' as const;
          }
          resources.set(res.key, authority);
          return authority;
        }).finally(() => { if (active.get(res.key)?.controller === controller) active.delete(res.key); });
        active.set(res.key, entry = { users: 0, controller, task });
      }
      const leased = entry;
      leased.users++;
      let released = false;
      return {
        task: leased.task,
        release() {
          if (released) return;
          released = true;
          if (--leased.users === 0 && active.get(res.key) === leased) {
            active.delete(res.key);
            leased.controller.abort();
          }
        },
      };
    }
    async function resolve() {
      const unavailable = Symbol('unavailable');
      async function runGroup(proofs: P[][]) {
        const leases = proofs.map(proof => proof.map(res => ({ res, ...acquire(res) })));
        try {
          await Promise.any(leases.map(async proof => {
            try {
              await Promise.all(proof.map(async ({ res, task }) => {
                const authority = await task;
                checked.set(res.witness, authority);
                if (authority !== 'authorized') throw unavailable;
              }));
            } finally {
              for (const item of proof) item.release();
            }
          }));
        } catch (error) {
          if (!(error instanceof AggregateError) || error.errors.some(c => c !== unavailable)) throw error;
        } finally {
          for (const proof of leases) for (const item of proof) item.release();
        }
      }
      if (groups.length) await Promise.all([...required.values()].map(res => runGroup([[res]])).concat(groups.map(runGroup)));
      else for (const res of required.values()) await runGroup([[res]]);
      signal?.throwIfAborted();
    }
    return { collect, resolve, empty: () => required.size === 0 && groups.length === 0 };
  }
  return { reader, prepare };
}

export function createExternalSourceReadFence<View, Tx extends View, P extends ExternalSourcePlannedResource>(
  planner: ReturnType<typeof createExternalSourceReadPlan<P>>,
  describe: (tx: View, fact: FactSnapshot) => Promise<P | undefined>,
  { snapshot, locked, lockedReadOnly, signal }: { snapshot: Run<View>; locked: Run<Tx>; lockedReadOnly?: Run<View>; signal?: AbortSignal },
): ExternalSourceReadScope<View, Tx> {
  const check = (tx: View) => planner.reader(fact => describe(tx, fact));
  const prepare = (tx: View) => planner.prepare(fact => describe(tx, fact));
  async function read<T>(project: (tx: View, c: ExternalSourceCheck) => Promise<T>): Promise<T>;
  async function read<P2, T>(project: (tx: View, c: ExternalSourceCheck) => Promise<P2>, publish: (tx: Tx, c: ExternalSourceCheck) => Promise<T>): Promise<T>;
  async function read<P2, T>(project: (tx: View, c: ExternalSourceCheck) => Promise<P2>, publish?: (tx: Tx, c: ExternalSourceCheck) => Promise<T>): Promise<P2 | T> {
    if (lockedReadOnly && publish) throw new Error('A read-only external source scope cannot publish');
    signal?.throwIfAborted();
    const { initial, plan } = await snapshot(async tx => {
      const p = prepare(tx);
      return { initial: await project(tx, p.collect), plan: p };
    });
    signal?.throwIfAborted();
    if (plan.empty() && !publish) return initial;
    await plan.resolve();
    if (lockedReadOnly) return lockedReadOnly(tx => project(tx, check(tx)));
    return locked<P2 | T>(tx => {
      signal?.throwIfAborted();
      return publish ? publish(tx, check(tx)) : project(tx, check(tx));
    });
  }
  async function publishAfterChecks<P2, T>(project: (tx: Tx, c: ExternalSourceCheck, collect: boolean) => Promise<P2>, publish: (tx: Tx, prepared: P2) => Promise<T>): Promise<T> {
    if (lockedReadOnly) throw new Error('A read-only external source scope cannot publish');
    const first = await locked(async tx => {
      signal?.throwIfAborted();
      const plan = prepare(tx);
      const prepared = await project(tx, plan.collect, true);
      return plan.empty() ? { response: await publish(tx, prepared) } : { plan };
    });
    if (!first.plan) return first.response;
    signal?.throwIfAborted();
    await first.plan.resolve();
    return locked(async tx => {
      signal?.throwIfAborted();
      return publish(tx, await project(tx, check(tx), false));
    });
  }
  // The caller must fence its local snapshot (including absence) in publish.
  // Replay authority checks under lock, never the projection or remote I/O.
  async function prepareWrite<P2, T>(project: (tx: View, check: ExternalSourceCheck) => Promise<P2>,
    publish: (tx: Tx, prepared: P2) => Promise<T>) {
    if (lockedReadOnly) throw new Error('A read-only external source scope cannot publish');
    const { initial, plan } = await snapshot(async tx => {
      const plan = prepare(tx);
      return { initial: await project(tx, plan.collect), plan };
    });
    const recheck: ((verify: ExternalSourceCheck) => Promise<void>)[] = [];
    let prepared = initial;
    if (!plan.empty()) {
      await plan.resolve();
      prepared = await snapshot(async tx => {
        const verify = check(tx);
        const track: ExternalSourceCheck = async fact => {
          await verify(fact);
          recheck.push(current => current(fact));
        };
        track.choose = async proofs => {
          const index = await verify.choose!(proofs);
          recheck.push(async current => {
            if (await current.choose!(proofs) !== index) throw new ExternalSourceUnconfirmedError();
          });
          return index;
        };
        return project(tx, track);
      });
    }
    return locked(async tx => {
      signal?.throwIfAborted();
      const verify = check(tx);
      for (const confirm of recheck) await confirm(verify);
      return publish(tx, prepared);
    });
  }
  return { read, check, publishAfterChecks, prepareWrite };
}
