import { FactNotFoundError } from '../declarations/read-errors.ts';
import { isJson, slotTypePattern } from '../declarations/define.ts';
import { derivationId, type FactId, type LearnerId, type Revision, type Tick } from '../declarations/ids.ts';
import type {
  DerivationSnapshot,
  FactSnapshot,
  FactReadOptions,
  Json,
  JsonObject,
  Outcome,
  RangeSnapshot,
  ReadContext,
  SlotRef,
} from '../declarations/types.ts';
import type { ReadTransaction } from '../db/types.ts';
import { parseManifest } from '../derivations/manifest.ts';
import { manifestFactInputs, revalidateManifest } from '../derivations/revalidate.ts';
import type { ExternalSourceCheck, ExternalSourceGuard, ExternalSourceRecipient } from '../external-source-guard.ts';
import { canonicalJsonString } from './canonical.ts';
import { followingRevisionFloor } from './purpose-witness.ts';

const factIdPattern = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const tickPattern = /^(?:0|[1-9][0-9]*)$/;
const purposeAll = 'all';

export class InvalidReadRequestError extends Error {}
export { FactNotFoundError } from '../declarations/read-errors.ts';
export class UnsupportedReadError extends Error {}

export type FactReadDenial = 'purpose' | 'retracted' | 'recipient' | 'changed';
export type SlotReadFailure = 'not_found' | 'erased' | 'invalid' | 'denied' | 'learner_mismatch';
export type SlotReadMode = 'pinned' | 'following' | 'asof';

const deniedFact = Symbol.for('@mangekyo/kernel.read-error.fact-denied.v1');
export class FactReadDeniedError extends Error {
  readonly [deniedFact] = true;
  static override [Symbol.hasInstance](value: unknown): boolean {
    return super[Symbol.hasInstance](value) ||
      (this === FactReadDeniedError && value instanceof Error && Reflect.get(value, deniedFact) === true);
  }

  readonly reason: FactReadDenial;

  constructor(reason: FactReadDenial, message: string) {
    super(message);
    this.reason = reason;
  }
}

const slotReadErrorMarker = Symbol.for('@mangekyo/kernel.read-error.slot-read.v1');
export class SlotReadError extends Error {
  readonly [slotReadErrorMarker] = true;
  static override [Symbol.hasInstance](value: unknown): boolean {
    return super[Symbol.hasInstance](value) ||
      (this === SlotReadError && value instanceof Error && Reflect.get(value, slotReadErrorMarker) === true);
  }

  readonly reason: SlotReadFailure;

  constructor(reason: SlotReadFailure, message: string) {
    super(message);
    this.reason = reason;
  }
}

export type CommandReadWitness =
  | { readonly kind: 'fact'; readonly snapshot: FactSnapshot; readonly mode: FactReadOptions['mode'] }
  | { readonly kind: 'slot'; readonly snapshot: DerivationSnapshot; readonly mode: SlotReadMode }
  | {
    readonly kind: 'range';
    readonly slotType: string;
    readonly scope: JsonObject;
    readonly snapshot: RangeSnapshot;
  };

export interface CommandReadContextOptions {
  readonly onRead?: (witness: CommandReadWitness) => void;
}

type ParsedFactOptions =
  | { readonly mode: 'following'; readonly requirePurpose?: string }
  | { readonly mode: 'pinned'; readonly rev: number };
type FactRow = {
  readonly type: string; readonly current_rev: number; readonly access_epoch: string | bigint | number;
  readonly purpose: unknown; readonly retracted_rev: number | null; readonly rev: number | null;
  readonly data: unknown; readonly revision_purpose: unknown; readonly kind: string; readonly equivalent_rev: number;
};

function requirePurpose(purpose: string): string {
  if (typeof purpose !== 'string' || purpose.length === 0) throw new InvalidReadRequestError('Read purpose must be a non-empty string');
  return purpose;
}
function requireFactId(id: FactId): FactId {
  if (typeof id !== 'string' || !factIdPattern.test(id)) throw new InvalidReadRequestError('Fact id must be a ULID');
  return id;
}
function requireRevision(rev: Revision): number {
  if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1) throw new InvalidReadRequestError('Fact revision must be a positive integer');
  return rev;
}
function parseFactOptions(options: FactReadOptions): ParsedFactOptions {
  if (options === null || typeof options !== 'object') throw new InvalidReadRequestError('Fact read options must be an object');
  if (options.mode === 'following') return { mode: 'following', ...(options.requirePurpose === undefined ? {} : { requirePurpose: options.requirePurpose }) };
  if (options.mode === 'pinned') return { mode: 'pinned', rev: requireRevision(options.rev) };
  throw new InvalidReadRequestError('Fact read mode must be pinned or following');
}
function toTick(value: string | bigint | number): Tick {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new Error('Stored access epoch is negative');
    return value.toString() as Tick;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('Stored access epoch is invalid');
    return String(value) as Tick;
  }
  if (typeof value === 'string' && tickPattern.test(value)) return value as Tick;
  throw new Error('Stored access epoch is invalid');
}
function toPurposeList(value: unknown, column: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && item.length > 0)) {
    throw new Error(`Stored ${column} is not a valid purpose list`);
  }
  return value as string[];
}
const purposeAllows = (purposes: readonly string[], purpose: string): boolean => purposes.includes(purposeAll) || purposes.includes(purpose);

const factColumns = `f.type, f.current_rev, f.access_epoch, f.purpose, f.retracted_rev,
  r.rev, r.kind, r.purpose AS revision_purpose, r.data`;
const factNotErased = `NOT EXISTS (
  SELECT 1 FROM tombstones WHERE learner_id=f.learner_id AND kind='fact' AND id=f.id
)`;

async function readFact(
  tx: ReadTransaction,
  purpose: string,
  id: FactId,
  options: FactReadOptions,
): Promise<FactSnapshot> {
  const factId = requireFactId(id);
  const parsed = parseFactOptions(options);

  const factResult = await tx.query<FactRow>(
    `SELECT ${factColumns},
            CASE WHEN $3::integer IS NULL THEN ${followingRevisionFloor('f', '$4::text')}
              ELSE f.current_rev END AS equivalent_rev
     FROM facts f LEFT JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev) =
       (f.learner_id,f.id,COALESCE($3::integer, f.current_rev))
     WHERE f.learner_id=$1 AND f.id=$2 AND ${factNotErased}`,
    [tx.learner, factId, parsed.mode === 'pinned' ? parsed.rev : null, purpose],
  );
  return projectFactRow(tx, purpose, factId, parsed, options, factResult.rows[0]);
}

function projectFactRow(tx: ReadTransaction, purpose: string, factId: FactId,
  parsed: ParsedFactOptions, options: FactReadOptions, fact: FactRow | undefined): FactSnapshot {
  if (fact === undefined) {
    throw new FactNotFoundError(`Fact ${factId} does not exist for this learner`);
  }
  if (fact.retracted_rev !== null) {
    throw new FactReadDeniedError('retracted', `Fact ${factId} is retracted`);
  }

  const targetRev = parsed.mode === 'following' ? fact.current_rev : parsed.rev;
  if (fact.rev === null) {
    if (parsed.mode === 'pinned') {
      throw new FactNotFoundError(`Fact ${factId} has no revision ${targetRev}`);
    }
    throw new Error(`Fact ${factId} current revision ${targetRev} is missing`);
  }
  if (fact.kind !== 'value') {
    throw new FactReadDeniedError(
      'retracted',
      `Fact ${factId} revision ${targetRev} is a retraction`,
    );
  }

  const currentPurpose = toPurposeList(fact.purpose, 'facts.purpose');
  const revisionPurpose = toPurposeList(fact.revision_purpose, 'fact_revs.purpose');
  const required = options.requirePurpose === undefined ? purpose : requirePurpose(options.requirePurpose);
  if (![purpose, required].every(use => purposeAllows(currentPurpose, use) && purposeAllows(revisionPurpose, use))) {
    throw new FactReadDeniedError(
      'purpose',
      `Fact ${factId} does not allow read purpose ${purpose}`,
    );
  }

  const data = fact.data;
  if (!isJson(data)) {
    throw new Error(`Fact ${factId} revision ${targetRev} data is not valid JSON`);
  }

  return {
    ref: { learner: tx.learner, id: factId, rev: fact.rev as Revision },
    type: fact.type,
    accessEpoch: toTick(fact.access_epoch),
    ...(parsed.mode === 'following' && fact.equivalent_rev < fact.rev
      ? {equivalentSince: {purpose, rev: fact.equivalent_rev as Revision}} : {}),
    value: data,
    purpose: revisionPurpose,
  };
}

type SlotDerivationRow = {
  readonly slot_key: string;
  readonly current_id: string | null;
  readonly last_id: string | null;
  readonly last_error: unknown;
  readonly derivation_id: string | null;
  readonly lifecycle: string | null;
  readonly is_shadow: boolean | null;
  readonly gather_tick: string | null;
  readonly effective_tick: string | null;
  readonly selection_ended_tick: string | null;
  readonly invalidated_tick: string | null;
  readonly value: unknown;
  readonly manifest: unknown;
  readonly key_erased: boolean;
  readonly last_erased: boolean;
};

function requireSlotType(slotType: string): string {
  if (typeof slotType !== 'string' || !slotTypePattern.test(slotType)) {
    throw new InvalidReadRequestError('Slot type is invalid');
  }
  return slotType;
}

function requireSlotRef(ref: SlotRef): SlotRef {
  if (ref === null || typeof ref !== 'object') {
    throw new InvalidReadRequestError('Slot reference must be an object');
  }
  if (typeof ref.learner !== 'string' || ref.learner.length === 0) {
    throw new InvalidReadRequestError('Slot learner must be a non-empty string');
  }
  requireSlotType(ref.type);
  if (typeof ref.key !== 'string') {
    throw new InvalidReadRequestError('Slot key must be a string');
  }
  return ref;
}

function requireSlotMode(options: { readonly mode: SlotReadMode }): SlotReadMode {
  if (options === null || typeof options !== 'object') {
    throw new InvalidReadRequestError('Slot read options must be an object');
  }
  if (options.mode === 'pinned' || options.mode === 'following' || options.mode === 'asof') {
    return options.mode;
  }
  throw new InvalidReadRequestError('Slot read mode must be pinned, following, or asof');
}

function encodeRangeScope(scope: JsonObject): string {
  if (scope === null || typeof scope !== 'object' || Array.isArray(scope)) {
    throw new InvalidReadRequestError('Range scope must be a JSON object');
  }
  try {
    return canonicalJsonString(scope);
  } catch (error) {
    throw new InvalidReadRequestError(
      error instanceof Error ? `Range scope must be canonical JSON: ${error.message}` : 'Range scope must be canonical JSON',
    );
  }
}

function terminalSlotDenial(lastError: unknown): 'denied' | 'unavailable' | undefined {
  if (lastError === null || typeof lastError !== 'object' || Array.isArray(lastError)) {
    return undefined;
  }
  const status = (lastError as Record<string, unknown>).status;
  return status === 'denied' || status === 'unavailable' ? status : undefined;
}

function parseOutcome<Value>(raw: unknown, id: string): Outcome<Value> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Derivation ${id} outcome is not a valid object`);
  }
  const keys = Object.keys(raw);
  const record = raw as Record<string, unknown>;
  if (record.kind === 'value' && keys.length === 2 && Object.hasOwn(record, 'value') && isJson(record.value)) {
    return { kind: 'value', value: record.value as Value };
  }
  if (record.kind === 'unknown' && keys.length === 2 && typeof record.reason === 'string') {
    return { kind: 'unknown', reason: record.reason };
  }
  throw new Error(`Derivation ${id} outcome does not match Outcome contract`);
}

async function hasTombstonedFacts(tx: ReadTransaction, ids: readonly string[]): Promise<boolean> {
  if (ids.length === 0) {
    return false;
  }
  const result = await tx.query<{ present: number }>(
    `SELECT 1 AS present FROM tombstones
     WHERE learner_id = $1 AND kind = 'fact' AND id = ANY($2::text[])
     LIMIT 1`,
    [tx.learner, ids],
  );
  return result.rows.length > 0;
}

async function readLearnerWatermark(tx: ReadTransaction): Promise<Tick> {
  const result = await tx.query<{ clock: string | bigint | number }>(
    'SELECT clock::text AS clock FROM learners WHERE id = $1',
    [tx.learner],
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error(`Learner ${tx.learner} does not exist`);
  }
  return toTick(row.clock);
}

async function validateSlotDerivation<Value>(
  tx: ReadTransaction,
  purpose: string,
  slotType: string,
  watermark: Tick,
  row: SlotDerivationRow,
): Promise<DerivationSnapshot<Value>> {
  if (row.key_erased) {
    throw new SlotReadError('erased', `Slot ${slotType}:${row.slot_key} has been erased`);
  }
  const denial = terminalSlotDenial(row.last_error);
  if (denial) {
    throw new SlotReadError('denied', `Slot ${slotType}:${row.slot_key} is ${denial}`);
  }
  if (row.current_id === null) {
    if (row.last_erased) {
      throw new SlotReadError('erased', `Slot ${slotType}:${row.slot_key} derivation has been erased`);
    }
    throw new SlotReadError('not_found', `Slot ${slotType}:${row.slot_key} has no current derivation`);
  }
  if (row.derivation_id === null) {
    throw new SlotReadError('not_found', `Slot ${slotType}:${row.slot_key} current derivation is missing`);
  }
  if (row.value === null) {
    throw new SlotReadError('erased', `Derivation ${row.derivation_id} payload has been erased`);
  }
  if (
    row.is_shadow === true
    || row.lifecycle !== 'effective'
    || row.selection_ended_tick !== null
    || row.invalidated_tick !== null
    || row.effective_tick === null
    || row.gather_tick === null
    || BigInt(row.effective_tick) < BigInt(row.gather_tick)
    || BigInt(row.effective_tick) > BigInt(watermark)
  ) {
    throw new SlotReadError('invalid', `Derivation ${row.derivation_id} is not an active effective derivation`);
  }

  let manifest: ReturnType<typeof parseManifest>;
  try {
    manifest = parseManifest(row.manifest);
  } catch (error) {
    throw new SlotReadError(
      'invalid',
      error instanceof Error ? `Derivation ${row.derivation_id} manifest is invalid: ${error.message}` : `Derivation ${row.derivation_id} manifest is invalid`,
    );
  }
  if (manifest.learner !== tx.learner) {
    throw new SlotReadError('learner_mismatch', `Derivation ${row.derivation_id} belongs to another learner`);
  }
  if (manifest.gatherTick !== row.gather_tick) {
    throw new SlotReadError('invalid', `Derivation ${row.derivation_id} gather tick does not match manifest`);
  }

  const factInputs = await manifestFactInputs(tx, manifest.inputs);
  if (factInputs.length > 0) {
    const factIds = [...new Set(factInputs.map((input) => input.id))];
    if (await hasTombstonedFacts(tx, factIds)) {
      throw new SlotReadError('erased', `Derivation ${row.derivation_id} depends on an erased fact`);
    }
  }

  const ownVerdict = await revalidateManifest(tx, manifest, manifest.purpose);
  if (ownVerdict.kind === 'invalid') {
    throw new SlotReadError('invalid', `Derivation ${row.derivation_id} inputs are no longer valid: ${ownVerdict.reason}`);
  }
  if (purpose !== manifest.purpose) {
    const callerVerdict = await revalidateManifest(tx, manifest, purpose);
    if (callerVerdict.kind === 'invalid') {
      throw new SlotReadError('denied', `Derivation ${row.derivation_id} does not allow read purpose ${purpose}`);
    }
  }

  return {
    id: derivationId(row.derivation_id),
    slot: { learner: tx.learner, type: slotType, key: row.slot_key },
    outcome: parseOutcome<Value>(row.value, row.derivation_id),
  };
}

async function readSlot<Value>(
  tx: ReadTransaction,
  purpose: string,
  ref: SlotRef,
): Promise<DerivationSnapshot<Value>> {
  const checkedRef = requireSlotRef(ref);
  if (checkedRef.learner !== tx.learner) {
    throw new SlotReadError('learner_mismatch', 'Slot learner does not match transaction');
  }
  const result = await tx.query<SlotDerivationRow>(
    `SELECT
       s.slot_key,
       s.current_id,
       s.last_id,
       s.last_error,
       d.id AS derivation_id,
       d.lifecycle,
       d.is_shadow,
       d.gather_tick::text,
       d.effective_tick::text,
       d.selection_ended_tick::text,
       d.invalidated_tick::text,
       d.value,
       d.manifest,
       EXISTS (
         SELECT 1 FROM tombstones t
         WHERE t.learner_id = s.learner_id AND t.kind = 'fact' AND t.id = s.slot_key
       ) AS key_erased,
       EXISTS (
         SELECT 1 FROM derivations ld
         WHERE ld.learner_id = s.learner_id AND ld.id = s.last_id
           AND ld.value IS NULL AND ld.lifecycle = 'stale'
       ) AS last_erased
     FROM slot_state s
     LEFT JOIN derivations d
       ON d.learner_id = s.learner_id
       AND d.slot_type = s.slot_type
       AND d.slot_key = s.slot_key
       AND d.id = s.current_id
     WHERE s.learner_id = $1 AND s.slot_type = $2 AND s.slot_key = $3`,
    [tx.learner, checkedRef.type, checkedRef.key],
  );
  const row = result.rows[0];
  if (!row) {
    if (await hasTombstonedFacts(tx, [checkedRef.key])) {
      throw new SlotReadError('erased', `Slot ${checkedRef.type}:${checkedRef.key} has been erased`);
    }
    throw new SlotReadError('not_found', `Slot ${checkedRef.type}:${checkedRef.key} does not exist for this learner`);
  }
  const watermark = await readLearnerWatermark(tx);
  return validateSlotDerivation<Value>(tx, purpose, checkedRef.type, watermark, row);
}

async function readRange<Value>(
  tx: ReadTransaction,
  purpose: string,
  slotType: string,
  scope: JsonObject,
): Promise<RangeSnapshot<Value>> {
  const checkedType = requireSlotType(slotType);
  const encodedScope = encodeRangeScope(scope);
  const watermark = await readLearnerWatermark(tx);
  const result = await tx.query<SlotDerivationRow>(
    `SELECT
       s.slot_key,
       s.current_id,
       s.last_id,
       s.last_error,
       d.id AS derivation_id,
       d.lifecycle,
       d.is_shadow,
       d.gather_tick::text,
       d.effective_tick::text,
       d.selection_ended_tick::text,
       d.invalidated_tick::text,
       d.value,
       d.manifest,
       false AS key_erased,
       false AS last_erased
     FROM slot_state s
     JOIN derivations d
       ON d.learner_id = s.learner_id
       AND d.slot_type = s.slot_type
       AND d.slot_key = s.slot_key
       AND d.id = s.current_id
     WHERE s.learner_id = $1
       AND s.slot_type = $2
       AND s.evidence_eligible
       AND s.scope_keys @> $3::jsonb
       AND d.value IS NOT NULL
       AND d.lifecycle = 'effective'
       AND d.selection_ended_tick IS NULL
       AND d.invalidated_tick IS NULL
       AND NOT d.is_shadow
       AND d.effective_tick IS NOT NULL
       AND d.effective_tick >= d.gather_tick
       AND NOT EXISTS (
         SELECT 1 FROM tombstones t
         WHERE t.learner_id = s.learner_id AND t.kind = 'fact' AND t.id = s.slot_key
       )
     ORDER BY s.slot_key`,
    [tx.learner, checkedType, encodedScope],
  );
  const members: DerivationSnapshot<Value>[] = [];
  for (const row of result.rows) {
    try {
      members.push(await validateSlotDerivation<Value>(tx, purpose, checkedType, watermark, row));
    } catch (error) {
      if (error instanceof SlotReadError) {
        continue;
      }
      throw error;
    }
  }
  return { watermark, members };
}

export function createCommandReadContext(
  tx: ReadTransaction,
  purpose: string,
  options?: CommandReadContextOptions,
): ReadContext {
  const checkedPurpose = requirePurpose(purpose);
  const actor = { purpose: checkedPurpose, maySend: () => true };
  const onRead = options?.onRead;
  const factReaderOptions = onRead
    ? { onRead: (snapshot: FactSnapshot, mode: FactReadOptions['mode']) => onRead({ kind: 'fact', snapshot, mode }) }
    : undefined;
  return {
    fact: <Value = Json>(id: FactId, readOptions: FactReadOptions) =>
      guardAccess(tx, { ...readOptions, id }, actor, factReaderOptions) as Promise<FactSnapshot<Value>>,
    slot: async <Value = Json>(
      ref: SlotRef,
      readOptions: { readonly mode: SlotReadMode },
    ): Promise<DerivationSnapshot<Value>> => {
      const mode = requireSlotMode(readOptions);
      const snapshot = await readSlot<Value>(tx, checkedPurpose, ref);
      onRead?.({ kind: 'slot', snapshot: snapshot as DerivationSnapshot, mode });
      return snapshot;
    },
    range: async <Value = Json>(
      slotType: string,
      scope: JsonObject,
    ): Promise<RangeSnapshot<Value>> => {
      const snapshot = await readRange<Value>(tx, checkedPurpose, slotType, scope);
      onRead?.({ kind: 'range', slotType, scope, snapshot: snapshot as RangeSnapshot });
      return snapshot;
    },
  };
}

type FactWitness = {
  readonly id: FactId;
  readonly rev: number;
  readonly mode: FactReadOptions['mode'];
  readonly accessEpoch: Tick;
  readonly type?: string;
};

export type FactAccessActor = {
  readonly purpose: string;
  readonly maySend: (fact: FactSnapshot) => boolean;
};

export type FactAccessRef = {
  readonly id: FactId;
  readonly learner?: LearnerId;
  readonly accessEpoch?: Tick;
  readonly type?: string;
} & (
  | {readonly mode: 'following'; readonly rev?: number; readonly requirePurpose?: string}
  | {readonly mode: 'pinned'; readonly rev: number; readonly requirePurpose?: string}
);

export interface AuthorizedFactReaderOptions {
  readonly guard?: ExternalSourceGuard; readonly check?: ExternalSourceCheck;
  readonly remoteOnly?: boolean; readonly recipientOverride?: 'learner';
  readonly onRead?: (fact: FactSnapshot, mode: 'following' | 'pinned') => void;
}
/** The host binds the learner transaction, purpose and recipient before accepting a reference. */
export function guardAccess(tx: ReadTransaction, ref: FactAccessRef, actor: FactAccessActor, options?: AuthorizedFactReaderOptions) {
  return guardFactAccess(tx,ref,actor,readFact,options);
}
async function guardFactAccess(tx: ReadTransaction, ref: FactAccessRef, actor: FactAccessActor, load: typeof readFact, readerOptions?: AuthorizedFactReaderOptions) {
  if (!ref || typeof ref !== 'object') throw new InvalidReadRequestError('Expected a fact reference');
  if (ref.learner !== undefined && ref.learner !== tx.learner) throw new FactReadDeniedError('recipient', 'Fact is unavailable to the recipient');
  const options = ref.mode === 'pinned' ? {...ref, rev: ref.rev as Revision} : {mode: ref.mode, ...(ref.requirePurpose === undefined ? {} : {requirePurpose: ref.requirePurpose})};
  const snapshot = await load(tx, requirePurpose(actor.purpose), ref.id, options);
  if (actor.maySend(snapshot) !== true) throw new FactReadDeniedError('recipient', 'Fact is unavailable to the recipient');
  if ((ref.accessEpoch !== undefined && snapshot.accessEpoch !== ref.accessEpoch) ||
      (ref.rev !== undefined && snapshot.ref.rev !== ref.rev) || (ref.type !== undefined && snapshot.type !== ref.type)) {
    throw new FactReadDeniedError('changed', 'Fact witness no longer matches');
  }
  const verified = readerOptions?.guard?.isExternalSource(snapshot)
    ? await readerOptions.guard.verifyFact(tx, snapshot, {
      purpose: actor.purpose, recipient: readerOptions.recipientOverride ?? (actor.maySend as ExternalSourceRecipient), mode: ref.mode,
      ...(readerOptions.check ? { check: readerOptions.check } : {}), ...(readerOptions.remoteOnly !== undefined ? { remoteOnly: readerOptions.remoteOnly } : {}),
    })
    : snapshot;
  readerOptions?.onRead?.(verified, ref.mode);
  return verified;
}
function authorizedFactReader(tx: ReadTransaction, purpose: string, maySend: ExternalSourceRecipient, load: typeof readFact, options?: AuthorizedFactReaderOptions) {
  const actor = {purpose: requirePurpose(purpose), maySend};
  return {
    fact: (id: FactId, readOptions: FactReadOptions) => guardFactAccess(tx,{...readOptions,id},actor,load,options),
    async reopen(witness: FactWitness) {
      if (witness.rev === undefined || witness.accessEpoch === undefined) throw new InvalidReadRequestError('Reopening a witness requires revision and access epoch');
      return guardFactAccess(tx,witness,actor,load,options);
    },
  };
}
/** Execution-layer reader for a single snapshot or locked transaction. */
export function createAuthorizedFactReader(tx: ReadTransaction, purpose: string, maySend: ExternalSourceRecipient, options?: AuthorizedFactReaderOptions) {
  return authorizedFactReader(tx,purpose,maySend,readFact,options);
}

/** Use only during one read-only snapshot or the read portion of a locked transaction. */
export function snapshotFactReaders(tx: ReadTransaction) {
  const reads = new Map<string,Promise<FactSnapshot>>();
  const rowsByPurpose = new Map<string, Map<FactId, FactRow | undefined>>();
  const load: typeof readFact = (_tx,purpose,id,options) => {
    const key = JSON.stringify([purpose, id, options.mode, options.mode === 'pinned' ? options.rev : null, options.requirePurpose ?? null]);
    const existing = reads.get(key);
    if (existing) return existing;
    const preloaded = options.mode === 'following' ? rowsByPurpose.get(purpose) : undefined;
    const result = preloaded?.has(id)
      ? Promise.resolve().then(() => projectFactRow(tx,purpose,id,{mode:'following'},options,preloaded.get(id)))
      : readFact(tx,purpose,id,options);
    reads.set(key,result);
    return result;
  };
  return (purpose: string, maySend: ExternalSourceRecipient, options?: AuthorizedFactReaderOptions) => ({
    ...authorizedFactReader(tx,purpose,maySend,load,options),
    /** Warms the following-row cache. Each subsequent read still checks purpose and recipient. */
    async preloadFollowing(ids: readonly FactId[]) {
      let cache = rowsByPurpose.get(purpose);
      if (!cache) rowsByPurpose.set(purpose, cache = new Map());
      const missing = [...new Set(ids.map(requireFactId))].filter(id => !cache.has(id));
      if (!missing.length) return;
      const result = await tx.query<FactRow & {id: FactId}>(`
        SELECT f.id, ${factColumns}, ${followingRevisionFloor('f', '$3::text')} AS equivalent_rev
        FROM facts f LEFT JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        WHERE f.learner_id=$1 AND f.id=ANY($2::text[]) AND ${factNotErased}`,
      [tx.learner,missing,purpose]);
      for (const id of missing) cache.set(id,undefined);
      for (const row of result.rows) cache.set(row.id,row);
    },
  });
}
