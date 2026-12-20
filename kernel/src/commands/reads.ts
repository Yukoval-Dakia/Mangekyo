import { queryOne, queryRows } from '../db/insert.ts';
import { liveReadCheck, type ReadHead, type ReadTransaction } from '../db/types.ts';
import { isJson, slotTypePattern } from '../declarations/define.ts';
import { derivationId, factId, type FactId, type LearnerId, type Revision, type Tick } from '../declarations/ids.ts';
import { stableId } from '../declarations/random.ts';
import { FactNotFoundError, matchesMarkedError } from '../declarations/read-errors.ts';
import { authorizedReadBrand, type AuthorizedFactOptions, type AuthorizedReadContext } from '../declarations/types.ts';
import type {
  DerivationSnapshot, FactReadOptions, FactSnapshot, Json, JsonObject, Outcome, RangeSnapshot, ReadContext,
  ReadPurpose, SlotRef,
} from '../declarations/types.ts';
import { parseManifest } from '../derivations/manifest.ts';
import { collectManifestWitnesses, revalidateManifest } from '../derivations/revalidate.ts';
import type { ExternalSourceCheck, ExternalSourceGuard, ExternalSourceRecipient } from '../external-source-guard.ts';
import { canonicalJsonString } from './canonical.ts';
import { listLiveFactRows, listTombstonedIds, readLearnerRow, type JsonFilterClause } from './fact-queries.ts';
import { isUneditedCompanionDraft } from './draft-state.ts';
import { revisionsOnlyChangeGrants } from './fact-collection.ts';
import { markLearnerLocked, readStillAuthorized } from '../db/learner.ts';
import { cognitionCheckpointSlot } from '../projections/checkpoint.ts';
import { readAuthChangedTick } from '../projections/barrier.ts';
import { followingRevisionFloor, grantChainSql } from './purpose-witness.ts';

const factIdPattern = /^[0-9A-HJKMNP-TV-Z]{26}$/;

const grantHistorySymbol = Symbol.for('@mangekyo/kernel.fact-grant-history.v1');
type GrantHistoryReader = { readonly [grantHistorySymbol]?: (id: FactId, before: Revision, after: Revision) => Promise<boolean> };
export async function verifyGrantOnlyRevisions(read: unknown, id: FactId, before: Revision, after: Revision): Promise<boolean> {
  if (before === after) return true;
  if (before > after) return false;
  const check = typeof read === 'object' && read !== null ? (read as GrantHistoryReader)[grantHistorySymbol] : undefined;
  return typeof check === 'function' ? check(id, before, after) : false;
}
export function bindFactGrantHistory<T extends object>(read: T, tx: ReadTransaction): T {
  return Object.assign(read, {
    [grantHistorySymbol]: (id: FactId, before: Revision, after: Revision) =>
      revisionsOnlyChangeGrants(tx, id, before, after),
  });
}
const memoryHoldSymbol = Symbol.for('@mangekyo/kernel.fact-memory-hold.v1');
type MemoryHoldReader = { readonly [memoryHoldSymbol]?: (target: FactId) => Promise<boolean> };
/** Hold markers are control facts; they suppress reads regardless of the reader's purpose. */
export async function isFactMemoryHeld(read: unknown, target: FactId): Promise<boolean> {
  if (typeof read === 'object' && read !== null) {
    const check = (read as MemoryHoldReader)[memoryHoldSymbol];
    if (typeof check === 'function') return check(target);
    const fact = (read as Partial<ReadContext>).fact;
    if (typeof fact === 'function') {
      try {
        const snapshot = await fact.call(read, factId(stableId('memory-hold', target)), { mode: 'following' });
        const value = snapshot.value;
        return typeof value === 'object' && value !== null &&
          (value as Record<string, unknown>).held === true;
      } catch (error) {
        return !(error instanceof FactNotFoundError);
      }
    }
  }
  return false;
}
export function bindFactMemoryHolds<T extends object>(read: T, tx: ReadTransaction): T {
  return Object.assign(read, {
    [memoryHoldSymbol]: async (target: FactId) => {
      const row = await queryOne<{ hit: number }>(
        tx,
        `SELECT 1 AS hit FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
         WHERE f.learner_id=$1 AND f.type='companion.memoryHold' AND f.retracted_rev IS NULL
           AND r.kind='value' AND r.data->>'target'=$2 AND r.data->'held'='true'::jsonb
           AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)
         LIMIT 1`,
        [tx.learner, target],
      );
      return row !== undefined;
    },
  });
}
const draftSymbol = Symbol.for('@mangekyo/kernel.fact-draft-state.v1');
type DraftReader = { readonly [draftSymbol]?: (id: FactId) => Promise<boolean> };
export async function isFactUneditedCompanionDraft(read: unknown, id: FactId): Promise<boolean> {
  const check = typeof read === 'object' && read !== null ? (read as DraftReader)[draftSymbol] : undefined;
  return typeof check === 'function' ? check(id) : false;
}
export function bindFactDraftState<T extends object>(
  read: T, tx: ReadTransaction, purpose: string, maySend?: (fact: FactSnapshot) => boolean,
): T {
  const checkedPurpose = requirePurpose(purpose);
  return Object.assign(read, {
    [draftSymbol]: (id: FactId) => isUneditedCompanionDraft(tx, id, {
      purpose: checkedPurpose, ...(maySend ? { maySend } : {}),
    }),
  });
}
export type ReadableFactRef = {
  readonly id: FactId; readonly rev: Revision; readonly type: string;
  readonly accessEpoch: Tick; readonly purpose: readonly string[];
};
export type ReadableFactFilter = {
  readonly conceptId?: FactId;
  readonly patternIds?: readonly FactId[];
  readonly includeMissingPatternId?: boolean;
  readonly kinds?: readonly string[];
};
const MAX_FACT_INDEX_LIMIT = 1024;
function requireFactIndexLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_FACT_INDEX_LIMIT) {
    throw new InvalidReadRequestError(`Fact index limit must be an integer from 1 to ${MAX_FACT_INDEX_LIMIT}`);
  }
  return limit;
}
const factIndexSymbol = Symbol.for('@mangekyo/kernel.fact-index.v1');
type FactIndexReader = {
  readonly [factIndexSymbol]?: (
    types: readonly string[], limit: number, filter?: ReadableFactFilter,
  ) => Promise<readonly ReadableFactRef[]>;
};
export async function listReadableFactRefs(
  read: unknown, types: readonly string[], limit = 512, filter?: ReadableFactFilter,
): Promise<readonly ReadableFactRef[]> {
  const checkedLimit = requireFactIndexLimit(limit);
  const check = typeof read === 'object' && read !== null ? (read as FactIndexReader)[factIndexSymbol] : undefined;
  return typeof check === 'function' ? check(types, checkedLimit, filter) : [];
}
export function bindFactIndex<T extends object>(
  read: T, tx: ReadTransaction, purpose: string, maySend?: (fact: FactSnapshot) => boolean,
): T {
  return Object.assign(read, {
    [factIndexSymbol]: async (types: readonly string[], limit = 512, filter?: ReadableFactFilter) => {
      const checkedLimit = requireFactIndexLimit(limit);
      const clauses: JsonFilterClause[] = [];
      if (filter?.conceptId !== undefined) {
        clauses.push({ field: 'conceptId', op: 'eq', value: filter.conceptId });
      }
      if (filter?.patternIds !== undefined) {
        clauses.push({
          field: 'patternId',
          op: filter.includeMissingPatternId ? 'inOrMissing' : 'in',
          values: filter.patternIds,
        });
      }
      if (filter?.kinds !== undefined) {
        clauses.push({ field: 'kind', op: 'in', values: filter.kinds });
      }
      const rows = await listLiveFactRows(tx, {
        types, purpose, order: 'changed_desc', limit: checkedLimit,
        ...(clauses.length ? { jsonClauses: clauses } : {}),
      });
      const visible = maySend ? rows.filter(row => {
        const snapshot: FactSnapshot = {
          ref: { learner: tx.learner, id: row.id, rev: row.currentRev as Revision },
          type: row.type, accessEpoch: row.accessEpoch, value: row.data as Json, purpose: row.purpose,
        };
        try { return maySend(snapshot) === true; } catch { return false; }
      }) : rows;
      return visible.map(row => ({
        id: row.id, rev: row.currentRev as Revision, type: row.type,
        accessEpoch: row.accessEpoch, purpose: row.purpose,
      }));
    },
  });
}
const tickPattern = /^(?:0|[1-9][0-9]*)$/;
const deniedFact = Symbol.for('@mangekyo/kernel.read-error.fact-denied.v1');
const slotReadErrorMarker = Symbol.for('@mangekyo/kernel.read-error.slot-read.v1');

export class InvalidReadRequestError extends Error {}
export { FactNotFoundError } from '../declarations/read-errors.ts';
export type FactReadDenial = 'purpose' | 'retracted' | 'recipient' | 'changed';
export type SlotReadFailure = 'not_found' | 'erased' | 'invalid' | 'denied' | 'learner_mismatch';
export type SlotReadMode = 'pinned' | 'following' | 'asof';
export class FactReadDeniedError extends Error {
  readonly [deniedFact] = true;
  static override [Symbol.hasInstance](value: unknown): boolean {
    return super[Symbol.hasInstance](value) || matchesMarkedError(this, FactReadDeniedError, deniedFact, value);
  }
  // Only a caller-supplied witness can be stale independently of the live read authority.
  constructor(readonly reason: FactReadDenial, message: string, readonly detail?: 'witness_mismatch') {
    super(message);
  }
}
export class SlotReadError extends Error {
  readonly [slotReadErrorMarker] = true;
  static override [Symbol.hasInstance](value: unknown): boolean {
    return super[Symbol.hasInstance](value) || matchesMarkedError(this, SlotReadError, slotReadErrorMarker, value);
  }
  constructor(readonly reason: SlotReadFailure, message: string) { super(message); }
}
export type CommandReadWitness =
  | { readonly kind: 'fact'; readonly snapshot: FactSnapshot; readonly mode: FactReadOptions['mode'] }
  | { readonly kind: 'slot'; readonly snapshot: DerivationSnapshot; readonly mode: SlotReadMode }
  | { readonly kind: 'range'; readonly slotType: string; readonly scope: JsonObject; readonly snapshot: RangeSnapshot };
export interface CommandReadContextOptions { readonly onRead?: (witness: CommandReadWitness) => void }
type ParsedFactOptions = { readonly mode: 'following' } | { readonly mode: 'pinned'; readonly rev: number };
type FactRow = {
  readonly type: string; readonly current_rev: number; readonly access_epoch: string | bigint | number;
  readonly purpose: unknown; readonly retracted_rev: number | null; readonly rev: number | null;
  readonly data: unknown; readonly revision_purpose: unknown; readonly kind: string; readonly equivalent_rev: number;
};
type SlotDerivationRow = {
  readonly slot_key: string; readonly current_id: string | null; readonly last_id: string | null;
  readonly last_error: unknown; readonly derivation_id: string | null; readonly lifecycle: string | null;
  readonly is_shadow: boolean | null; readonly gather_tick: string | null; readonly effective_tick: string | null;
  readonly selection_ended_tick: string | null; readonly invalidated_tick: string | null; readonly value: unknown;
  readonly manifest: unknown; readonly key_erased: boolean; readonly last_erased: boolean;
};

const failReq = (message: string): never => { throw new InvalidReadRequestError(message); };
const failRead = (reason: FactReadDenial, message: string): never => { throw new FactReadDeniedError(reason, message); };
const requirePurpose = (purpose: string): string =>
  typeof purpose === 'string' && purpose.length ? purpose : failReq('Read purpose must be a non-empty string');
const requireFactId = (id: FactId): FactId =>
  typeof id === 'string' && factIdPattern.test(id) ? id : failReq('Fact id must be a ULID');
const requireRevision = (rev: Revision): number =>
  typeof rev === 'number' && Number.isSafeInteger(rev) && rev >= 1 ? rev : failReq('Fact revision must be a positive integer');
const requireSlotType = (slotType: string): string =>
  typeof slotType === 'string' && slotType !== cognitionCheckpointSlot && slotTypePattern.test(slotType)
    ? slotType : failReq('Slot type is invalid');
const isPlainObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const purposeAllows = (purposes: readonly string[], purpose: string) => purposes.includes('all') || purposes.includes(purpose);

function parseFactOptions(options: FactReadOptions): ParsedFactOptions {
  if (options === null || typeof options !== 'object') failReq('Fact read options must be an object');
  if (options.mode === 'following') return { mode: 'following' };
  if (options.mode === 'pinned') return { mode: 'pinned', rev: requireRevision(options.rev) };
  return failReq('Fact read mode must be pinned or following');
}
function toTick(value: string | bigint | number): Tick {
  if (typeof value === 'bigint' && value >= 0n) return value.toString() as Tick;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value) as Tick;
  if (typeof value === 'string' && tickPattern.test(value)) return value as Tick;
  throw new Error(typeof value === 'bigint' && value < 0n ? 'Stored access epoch is negative' : 'Stored access epoch is invalid');
}
function toPurposeList(value: unknown, column: string): string[] {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string' && item.length > 0)) {
    throw new Error(`Stored ${column} is not a valid purpose list`);
  }
  return value as string[];
}
const factColumns = (purpose: string, required = purpose) =>
  `f.type, f.current_rev, f.access_epoch, f.purpose, f.retracted_rev, r.rev, r.kind, r.purpose AS revision_purpose,
   CASE WHEN (f.purpose @> ARRAY[${purpose}, ${required}] OR 'all'=ANY(f.purpose))
         AND (r.purpose @> ARRAY[${purpose}, ${required}] OR 'all'=ANY(r.purpose))
        THEN r.data END AS data`;
const factNotErased = "NOT EXISTS (SELECT 1 FROM tombstones WHERE learner_id=f.learner_id AND kind='fact' AND id=f.id)";
const slotDerivationColumns = `s.slot_key, s.current_id, s.last_id, s.last_error, d.id AS derivation_id, d.lifecycle,
  d.is_shadow, d.gather_tick::text, d.effective_tick::text, d.selection_ended_tick::text, d.invalidated_tick::text, d.value, d.manifest`;

async function readFact(
  tx: ReadTransaction, purpose: string, id: FactId, options: FactReadOptions, continuePin = false,
): Promise<FactSnapshot> {
  const checkedId = requireFactId(id), parsed = parseFactOptions(options);
  // Select the head and prove the entire path to it in the same statement.
  const target = continuePin ? 'f.current_rev' : 'COALESCE($3::integer, f.current_rev)';
  const proof = continuePin
    ? `($3::int=f.current_rev OR (${grantChainSql('f.learner_id', 'f.id', '$3::int', 'f.current_rev', true)}))
       AS continuous,`
    : '';
  const row = await queryOne<FactRow & { continuous?: boolean }>(
    tx,
    `SELECT ${factColumns('$4::text', '$5::text')}, ${proof}
       CASE WHEN $3::integer IS NULL THEN ${followingRevisionFloor('f', '$4::text')}
         ELSE f.current_rev END AS equivalent_rev
     FROM facts f LEFT JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,${target})
     WHERE f.learner_id=$1 AND f.id=$2 AND ${factNotErased}`,
    [tx.learner, checkedId, parsed.mode === 'pinned' ? parsed.rev : null, purpose, options.requirePurpose ?? purpose],
  );
  if (continuePin && row && row.continuous !== true) failRead('changed', 'Pinned grant chain is not continuous');
  return projectFactRow(tx, purpose, checkedId, parsed, options, row);
}
function projectFactRow(
  tx: ReadTransaction, purpose: string, factId: FactId,
  parsed: ParsedFactOptions, options: FactReadOptions, fact: FactRow | undefined,
): FactSnapshot {
  if (fact === undefined) throw new FactNotFoundError(`Fact ${factId} does not exist for this learner`);
  if (fact.retracted_rev !== null) failRead('retracted', `Fact ${factId} is retracted`);
  const targetRev = parsed.mode === 'following' ? fact.current_rev : parsed.rev;
  if (fact.rev === null) {
    if (parsed.mode === 'pinned') throw new FactNotFoundError(`Fact ${factId} has no revision ${targetRev}`);
    throw new Error(`Fact ${factId} current revision ${targetRev} is missing`);
  }
  if (fact.kind !== 'value') failRead('retracted', `Fact ${factId} revision ${targetRev} is a retraction`);
  const currentPurpose = toPurposeList(fact.purpose, 'facts.purpose');
  const revisionPurpose = toPurposeList(fact.revision_purpose, 'fact_revs.purpose');
  const required = options.requirePurpose === undefined ? purpose : requirePurpose(options.requirePurpose);
  if (![purpose, required].every(use => purposeAllows(currentPurpose, use) && purposeAllows(revisionPurpose, use))) {
    failRead('purpose', `Fact ${factId} does not allow read purpose ${purpose}`);
  }
  if (!isJson(fact.data)) throw new Error(`Fact ${factId} revision ${targetRev} data is not valid JSON`);
  const eq = parsed.mode === 'following' && fact.equivalent_rev < fact.rev
    ? { equivalentSince: { purpose, rev: fact.equivalent_rev as Revision } } : {};
  return {
    ref: { learner: tx.learner, id: factId, rev: fact.rev as Revision },
    type: fact.type, accessEpoch: toTick(fact.access_epoch), ...eq, value: fact.data, purpose: revisionPurpose,
  };
}
function requireSlotRef(ref: SlotRef): SlotRef {
  if (ref === null || typeof ref !== 'object') failReq('Slot reference must be an object');
  if (typeof ref.learner !== 'string' || !ref.learner.length) failReq('Slot learner must be a non-empty string');
  requireSlotType(ref.type);
  if (typeof ref.key !== 'string') failReq('Slot key must be a string');
  return ref;
}
function requireSlotMode(options: { readonly mode: SlotReadMode }): SlotReadMode {
  if (options !== null && typeof options === 'object' &&
      (options.mode === 'pinned' || options.mode === 'following' || options.mode === 'asof')) {
    return options.mode;
  }
  return failReq('Slot read mode must be pinned, following, or asof');
}
function encodeRangeScope(scope: JsonObject): string {
  if (!isPlainObj(scope)) failReq('Range scope must be a JSON object');
  try { return canonicalJsonString(scope); } catch (error) {
    return failReq(error instanceof Error ? `Range scope must be canonical JSON: ${error.message}` : 'Range scope must be canonical JSON');
  }
}
function parseOutcome<Value>(raw: unknown, id: string): Outcome<Value> {
  if (!isPlainObj(raw)) throw new Error(`Derivation ${id} outcome is not a valid object`);
  const keys = Object.keys(raw);
  if (raw.kind === 'value' && keys.length === 2 && Object.hasOwn(raw, 'value') && isJson(raw.value)) {
    return { kind: 'value', value: raw.value as Value };
  }
  if (raw.kind === 'unknown' && keys.length === 2 && typeof raw.reason === 'string') return { kind: 'unknown', reason: raw.reason };
  throw new Error(`Derivation ${id} outcome does not match Outcome contract`);
}
async function readLearnerWatermark(tx: ReadTransaction): Promise<Tick> {
  const row = await readLearnerRow(tx);
  if (!row) throw new Error(`Learner ${tx.learner} does not exist`);
  return toTick(row.clock);
}
type VerifyInputs = (inputs: Awaited<ReturnType<typeof collectManifestWitnesses>>) => Promise<void>;
async function validateSlotDerivation<Value>(
  tx: ReadTransaction, purpose: string, slotType: string, watermark: Tick, row: SlotDerivationRow,
  verifyInputs?: VerifyInputs,
): Promise<DerivationSnapshot<Value>> {
  const fail = (reason: SlotReadFailure, msg: string): never => { throw new SlotReadError(reason, msg); };
  const label = `Slot ${slotType}:${row.slot_key}`;
  if (row.key_erased) fail('erased', `${label} has been erased`);
  const errStatus = isPlainObj(row.last_error) ? row.last_error.status : undefined;
  if (errStatus === 'denied' || errStatus === 'unavailable') fail('denied', `${label} is ${errStatus}`);
  if (row.current_id === null) {
    const why = row.last_erased ? 'derivation has been erased' : 'has no current derivation';
    fail(row.last_erased ? 'erased' : 'not_found', `${label} ${why}`);
  }
  if (row.derivation_id === null) fail('not_found', `${label} current derivation is missing`);
  const dLabel = `Derivation ${row.derivation_id}`;
  if (row.value === null) fail('erased', `${dLabel} payload has been erased`);
  if (row.is_shadow === true || row.lifecycle !== 'effective' || row.selection_ended_tick !== null ||
      row.invalidated_tick !== null || row.effective_tick === null || row.gather_tick === null ||
      BigInt(row.effective_tick) < BigInt(row.gather_tick) || BigInt(row.effective_tick) > BigInt(watermark)) {
    fail('invalid', `${dLabel} is not an active effective derivation`);
  }
  let manifest: ReturnType<typeof parseManifest>;
  try { manifest = parseManifest(row.manifest); } catch (error) {
    fail('invalid', error instanceof Error ? `${dLabel} manifest is invalid: ${error.message}` : `${dLabel} manifest is invalid`);
  }
  if (manifest!.learner !== tx.learner) fail('learner_mismatch', `${dLabel} belongs to another learner`);
  if (manifest!.gatherTick !== row.gather_tick) fail('invalid', `${dLabel} gather tick does not match manifest`);
  const witnesses = await collectManifestWitnesses(tx, manifest!.inputs);
  const factInputs = witnesses.facts;
  if (factInputs.length && (await listTombstonedIds(tx, 'fact', [...new Set(factInputs.map(i => i.id))])).size > 0) {
    fail('erased', `${dLabel} depends on an erased fact`);
  }
  const ownVerdict = await revalidateManifest(tx, manifest!, manifest!.purpose);
  if (ownVerdict.kind === 'invalid') fail('invalid', `${dLabel} inputs are no longer valid: ${ownVerdict.reason}`);
  if (purpose !== manifest!.purpose && (await revalidateManifest(tx, manifest!, purpose)).kind === 'invalid') {
    fail('denied', `${dLabel} does not allow read purpose ${purpose}`);
  }
  await verifyInputs?.(witnesses);
  return {
    id: derivationId(row.derivation_id!),
    slot: { learner: tx.learner, type: slotType, key: row.slot_key },
    outcome: parseOutcome<Value>(row.value, row.derivation_id!),
  };
}
async function readSlot<Value>(
  tx: ReadTransaction, purpose: string, ref: SlotRef, verifyInputs?: VerifyInputs,
): Promise<DerivationSnapshot<Value>> {
  const checkedRef = requireSlotRef(ref);
  if (checkedRef.learner !== tx.learner) throw new SlotReadError('learner_mismatch', 'Slot learner does not match transaction');
  const row = await queryOne<SlotDerivationRow>(
    tx,
    `SELECT ${slotDerivationColumns},
       EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=s.learner_id AND t.kind='fact' AND t.id=s.slot_key) AS key_erased,
       EXISTS (SELECT 1 FROM derivations ld WHERE ld.learner_id=s.learner_id AND ld.id=s.last_id
         AND ld.value IS NULL AND ld.lifecycle='stale') AS last_erased
     FROM slot_state s LEFT JOIN derivations d
       ON (d.learner_id,d.slot_type,d.slot_key,d.id)=(s.learner_id,s.slot_type,s.slot_key,s.current_id)
     WHERE s.learner_id=$1 AND s.slot_type=$2 AND s.slot_key=$3`,
    [tx.learner, checkedRef.type, checkedRef.key],
  );
  if (!row) {
    const erased = (await listTombstonedIds(tx, 'fact', [checkedRef.key])).size > 0;
    throw new SlotReadError(
      erased ? 'erased' : 'not_found',
      `Slot ${checkedRef.type}:${checkedRef.key} ${erased ? 'has been erased' : 'does not exist for this learner'}`,
    );
  }
  return validateSlotDerivation<Value>(tx, purpose, checkedRef.type, await readLearnerWatermark(tx), row, verifyInputs);
}
async function readRange<Value>(
  tx: ReadTransaction, purpose: string, slotType: string, scope: JsonObject, verifyInputs?: VerifyInputs,
): Promise<RangeSnapshot<Value>> {
  const checkedType = requireSlotType(slotType), encodedScope = encodeRangeScope(scope), watermark = await readLearnerWatermark(tx);
  const rows = await queryRows<SlotDerivationRow>(
    tx,
    `SELECT ${slotDerivationColumns}, false AS key_erased, false AS last_erased
     FROM slot_state s JOIN derivations d ON (d.learner_id,d.slot_type,d.slot_key,d.id)=(s.learner_id,s.slot_type,s.slot_key,s.current_id)
     WHERE s.learner_id=$1 AND s.slot_type=$2 AND s.evidence_eligible AND s.scope_keys @> $3::jsonb
       AND d.value IS NOT NULL AND d.lifecycle='effective' AND d.selection_ended_tick IS NULL AND d.invalidated_tick IS NULL
       AND NOT d.is_shadow AND d.effective_tick IS NOT NULL AND d.effective_tick >= d.gather_tick
       AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=s.learner_id AND t.kind='fact' AND t.id=s.slot_key)
     ORDER BY s.slot_key`,
    [tx.learner, checkedType, encodedScope],
  );
  const members: DerivationSnapshot<Value>[] = [];
  for (const row of rows) {
    try {
      members.push(await validateSlotDerivation<Value>(tx, purpose, checkedType, watermark, row, verifyInputs));
    } catch (error) {
      if (!(error instanceof SlotReadError)) throw error;
    }
  }
  return { watermark, members };
}
/**
 * Bound to this transaction. Include holds in maySend and reopen for publication
 * outside it. Unlocked PG snapshots need a spare connection to check live grants.
 */
export async function openAuthorizedRead<P extends ReadPurpose>(
  tx: ReadTransaction,
  {
    purpose, recipient, maySend, allowPureGrantContinuation = false,
  }: {
    readonly purpose: P;
    readonly recipient: AuthorizedReadContext['recipient'];
    readonly maySend: ExternalSourceRecipient;
    readonly allowPureGrantContinuation?: boolean;
  },
): Promise<AuthorizedReadContext<P>> {
  requirePurpose(purpose);
  if (!['learner', 'model', 'external'].includes(recipient) || typeof maySend !== 'function') {
    failReq('An authorized read requires a recipient and its policy');
  }
  const authEpochTick = await readAuthChangedTick(tx);
  const actor = { purpose, maySend };
  const check = tx[liveReadCheck] ?? ((epoch, head) => readStillAuthorized(tx, tx.learner, epoch, head));
  async function deliver<T>(snapshot: T, head?: ReadHead): Promise<T> {
    if (!await check(authEpochTick, head)) failRead('changed', 'Read authority changed');
    return snapshot;
  }
  const verifyInputs: VerifyInputs = async ({ facts, hasUnwitnessedLeaf }) => {
    if (!facts.length || hasUnwitnessedLeaf) failRead('recipient', 'Derived evidence lacks a fact witness');
    const reader = snapshotFactReaders(tx)(purpose, maySend);
    await reader.preloadPinned(facts);
    for (const { id, rev } of facts) await reader.fact(id, { mode: 'pinned', rev: rev as Revision });
  };
  return Object.freeze({
    [authorizedReadBrand]: true as const,
    purpose,
    recipient,
    authEpochTick,
    async fact<Value = Json>(id: FactId, options: AuthorizedFactOptions) {
      const ref = { ...options, id };
      const continued = ref.mode === 'pinned' &&
        (ref.allowPureGrantContinuation ?? allowPureGrantContinuation) === true;
      const snapshot = await guardFactAccess(tx, ref, actor, readFact, undefined, continued);
      const head = continued || ref.mode === 'following' ? snapshot.ref : undefined;
      return deliver(snapshot as FactSnapshot<Value>, head);
    },
    async slot<Value = Json>(ref: SlotRef, options: { readonly mode: SlotReadMode }) {
      requireSlotMode(options);
      return deliver(await readSlot<Value>(tx, purpose, ref, verifyInputs));
    },
    async range<Value = Json>(type: string, scope: JsonObject) {
      return deliver(await readRange<Value>(tx, purpose, type, scope, verifyInputs));
    },
  });
}
const commandStorageReadSymbol = Symbol.for('@mangekyo/kernel.command-storage-read.v1');
type CommandStorageBinding = { readonly owner: ReadContext; readonly open: () => ReadContext };
const commandStorageReaders = new WeakMap<ReadContext, () => ReadContext>();
/** Storage-purpose read context for command-time structural invariants; never bound on authorized readers. */
export function commandStorageRead(read: unknown): ReadContext | undefined {
  if (typeof read !== 'object' || read === null) return undefined;
  const local = commandStorageReaders.get(read as ReadContext);
  if (local) return local();
  if (!Object.hasOwn(read, commandStorageReadSymbol)) return undefined;
  const binding = (read as Record<symbol, CommandStorageBinding | undefined>)[commandStorageReadSymbol];
  return binding?.owner === read && typeof binding.open === 'function' ? binding.open() : undefined;
}
export async function withCommandStorageRead<T>(
  read: ReadContext, tx: ReadTransaction, run: () => Promise<T> | T,
): Promise<T> {
  if (typeof read !== 'object' || read === null || authorizedReadBrand in (read as object)) {
    return await run();
  }
  const open = () => createCommandReadContext(tx, 'storage');
  const previousLocal = commandStorageReaders.get(read);
  const extensible = Object.isExtensible(read);
  const previousOwn = Object.getOwnPropertyDescriptor(read, commandStorageReadSymbol);
  commandStorageReaders.set(read, open);
  // Non-enumerable own-symbol bridge with owner identity survives src/dist dual-loading
  // without leaking through `{ ...read }` spreads or prototype delegation.
  if (extensible) {
    Object.defineProperty(read, commandStorageReadSymbol, {
      value: { owner: read, open } satisfies CommandStorageBinding,
      enumerable: false,
      configurable: true,
      writable: false,
    });
  }
  try {
    return await run();
  } finally {
    if (previousLocal) commandStorageReaders.set(read, previousLocal);
    else commandStorageReaders.delete(read);
    if (extensible) {
      if (previousOwn) Object.defineProperty(read, commandStorageReadSymbol, previousOwn);
      else delete (read as Record<symbol, unknown>)[commandStorageReadSymbol];
    }
  }
}
export function createCommandReadContext(tx: ReadTransaction, purpose: string, options?: CommandReadContextOptions): ReadContext {
  const checkedPurpose = requirePurpose(purpose), onRead = options?.onRead;
  const actor = { purpose: checkedPurpose, maySend: () => true };
  const factReaderOptions = onRead
    ? { onRead: (snapshot: FactSnapshot, mode: FactReadOptions['mode']) => onRead({ kind: 'fact', snapshot, mode }) } : undefined;
  const context: ReadContext = bindFactIndex(bindFactDraftState(bindFactMemoryHolds(bindFactGrantHistory({
    fact: <Value = Json>(id: FactId, readOptions: FactReadOptions) =>
      guardAccess(tx, { ...readOptions, id }, actor, factReaderOptions) as Promise<FactSnapshot<Value>>,
    slot: async <Value = Json>(ref: SlotRef, readOptions: { readonly mode: SlotReadMode }) => {
      const mode = requireSlotMode(readOptions), snapshot = await readSlot<Value>(tx, checkedPurpose, ref);
      onRead?.({ kind: 'slot', snapshot: snapshot as DerivationSnapshot, mode });
      return snapshot;
    },
    range: async <Value = Json>(slotType: string, scope: JsonObject) => {
      const snapshot = await readRange<Value>(tx, checkedPurpose, slotType, scope);
      onRead?.({ kind: 'range', slotType, scope, snapshot: snapshot as RangeSnapshot });
      return snapshot;
    },
  }, tx), tx), tx, checkedPurpose), tx, checkedPurpose);
  return context;
}
type FactWitness = {
  readonly id: FactId; readonly rev: number; readonly mode: FactReadOptions['mode'];
  readonly accessEpoch: Tick; readonly type?: string;
};
export type FactAccessActor = { readonly purpose: string; readonly maySend: (fact: FactSnapshot) => boolean };
export type FactAccessRef = {
  readonly id: FactId; readonly learner?: LearnerId; readonly accessEpoch?: Tick; readonly type?: string;
} & (
  | { readonly mode: 'following'; readonly rev?: number; readonly requirePurpose?: string }
  | { readonly mode: 'pinned'; readonly rev: number; readonly requirePurpose?: string }
);
export interface AuthorizedFactReaderOptions {
  readonly guard?: ExternalSourceGuard; readonly check?: ExternalSourceCheck;
  readonly remoteOnly?: boolean; readonly recipientOverride?: 'learner';
  readonly onRead?: (fact: FactSnapshot, mode: 'following' | 'pinned') => void;
}
export const guardAccess = (tx: ReadTransaction, ref: FactAccessRef, actor: FactAccessActor, options?: AuthorizedFactReaderOptions) =>
  guardFactAccess(tx, ref, actor, readFact, options);
async function guardFactAccess(
  tx: ReadTransaction, ref: FactAccessRef, actor: FactAccessActor, load: typeof readFact, readerOptions?: AuthorizedFactReaderOptions,
  continuePin = false,
) {
  if (!ref || typeof ref !== 'object') throw new InvalidReadRequestError('Expected a fact reference');
  if (ref.learner !== undefined && ref.learner !== tx.learner) failRead('recipient', 'Fact is unavailable to the recipient');
  const options = ref.mode === 'pinned'
    ? { ...ref, rev: ref.rev as Revision }
    : { mode: ref.mode, ...(ref.requirePurpose === undefined ? {} : { requirePurpose: ref.requirePurpose }) };
  const snapshot = await load(tx, requirePurpose(actor.purpose), ref.id, options, continuePin);
  if (actor.maySend(snapshot) !== true) failRead('recipient', 'Fact is unavailable to the recipient');
  if ((ref.accessEpoch !== undefined && snapshot.accessEpoch !== ref.accessEpoch) ||
      (!continuePin && ref.rev !== undefined && snapshot.ref.rev !== ref.rev) ||
      (ref.type !== undefined && snapshot.type !== ref.type)) {
    throw new FactReadDeniedError('changed', 'Fact witness no longer matches', 'witness_mismatch');
  }
  const verified = readerOptions?.guard?.isExternalSource(snapshot)
    ? await readerOptions.guard.verifyFact(tx, snapshot, {
      purpose: actor.purpose, recipient: readerOptions.recipientOverride ?? (actor.maySend as ExternalSourceRecipient), mode: ref.mode,
      ...(readerOptions.check ? { check: readerOptions.check } : {}),
      ...(readerOptions.remoteOnly !== undefined ? { remoteOnly: readerOptions.remoteOnly } : {}),
    })
    : snapshot;
  readerOptions?.onRead?.(verified, ref.mode);
  return verified;
}
function authorizedFactReader(
  tx: ReadTransaction, purpose: string, maySend: ExternalSourceRecipient, load: typeof readFact, options?: AuthorizedFactReaderOptions,
) {
  const actor = { purpose: requirePurpose(purpose), maySend };
  return bindFactIndex(bindFactDraftState(bindFactMemoryHolds(bindFactGrantHistory({
    fact: (id: FactId, readOptions: FactReadOptions) => guardFactAccess(tx, { ...readOptions, id }, actor, load, options),
    async reopen(witness: FactWitness) {
      if (witness.rev === undefined || witness.accessEpoch === undefined) {
        failReq('Reopening a witness requires revision and access epoch');
      }
      return guardFactAccess(tx, witness, actor, load, options);
    },
  }, tx), tx), tx, actor.purpose, actor.maySend), tx, actor.purpose, actor.maySend);
}
export const createAuthorizedFactReader = (
  tx: ReadTransaction, purpose: string, maySend: ExternalSourceRecipient, options?: AuthorizedFactReaderOptions,
) => authorizedFactReader(tx, purpose, maySend, readFact, options);
export function snapshotFactReaders(tx: ReadTransaction) {
  const reads = new Map<string, Promise<FactSnapshot>>();
  const pins = new Map<string, FactRow | undefined>();
  const pinKey = (use: string, id: FactId, rev: number) => JSON.stringify([use, id, rev]);
  const rowsByPurpose = new Map<string, Map<FactId, FactRow | undefined>>();
  const load: typeof readFact = (_tx, purpose, id, options) => {
    const key = JSON.stringify([purpose, id, options.mode, options.mode === 'pinned' ? options.rev : null, options.requirePurpose ?? null]);
    const existing = reads.get(key);
    if (existing) return existing;
    const preloaded = rowsByPurpose.get(purpose);
    const pin = options.mode === 'pinned' ? pinKey(purpose, id, options.rev) : undefined;
    const cachedPin = pin !== undefined && pins.has(pin);
    const row = cachedPin ? pins.get(pin) : preloaded?.get(id);
    const result = cachedPin || (preloaded?.has(id) && (options.mode === 'following' || row?.rev === options.rev))
      ? Promise.resolve().then(() => projectFactRow(tx, purpose, id, parseFactOptions(options), options, row))
      : readFact(tx, purpose, id, options);
    reads.set(key, result);
    return result;
  };
  return (purpose: string, maySend: ExternalSourceRecipient, options?: AuthorizedFactReaderOptions) => ({
    ...authorizedFactReader(tx, purpose, maySend, load, options),
    async preloadPinned(refs: readonly { id: FactId; rev: number }[]) {
      const missing = new Map<string, { id: FactId; rev: number }>();
      for (const { id, rev } of refs) {
        const key = pinKey(purpose, requireFactId(id), requireRevision(rev as Revision));
        if (!pins.has(key) && rowsByPurpose.get(purpose)?.get(id)?.rev !== rev) missing.set(key, { id, rev });
      }
      if (!missing.size) return;
      const batch = [...missing.values()];
      const rows = await queryRows<FactRow & { id: FactId; requested: number }>(tx,
        `SELECT f.id,p.rev AS requested,${factColumns('$4::text')},f.current_rev AS equivalent_rev
         FROM unnest($2::text[],$3::int[]) p(id,rev) JOIN facts f ON f.learner_id=$1 AND f.id=p.id
         LEFT JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,p.rev)
         WHERE ${factNotErased}`,
        [tx.learner, batch.map(r => r.id), batch.map(r => r.rev), purpose]);
      for (const key of missing.keys()) pins.set(key, undefined);
      for (const row of rows) pins.set(pinKey(purpose, row.id, row.requested), row);
    },
    async preloadFollowing(ids: readonly FactId[]) {
      let cache = rowsByPurpose.get(purpose);
      if (!cache) rowsByPurpose.set(purpose, cache = new Map());
      const missing = [...new Set(ids.map(requireFactId))].filter(id => !cache.has(id));
      if (!missing.length) return;
      const rows = await queryRows<FactRow & { id: FactId }>(
        tx,
        `SELECT f.id, ${factColumns('$3::text')}, ${followingRevisionFloor('f', '$3::text')} AS equivalent_rev
         FROM facts f LEFT JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
         WHERE f.learner_id=$1 AND f.id=ANY($2::text[]) AND ${factNotErased}`,
        [tx.learner, missing, purpose],
      );
      for (const id of missing) cache.set(id, undefined);
      for (const row of rows) cache.set(row.id, row);
    },
    async preloadFollowingLocked(ids: readonly FactId[]) {
      let cache = rowsByPurpose.get(purpose);
      if (!cache) rowsByPurpose.set(purpose, cache = new Map());
      const missing = [...new Set(ids.map(requireFactId))].filter(id => !cache.has(id));
      const requested = missing.length ? missing : [requireFactId(ids[0] ?? ('0'.repeat(26) as FactId))];
      const rows = await queryRows<FactRow & { id: FactId | null; learner_id: string }>(
        tx,
        `SELECT l.id AS learner_id, f.id, ${factColumns('$3::text')}, ${followingRevisionFloor('f', '$3::text')} AS equivalent_rev
         FROM learners l
         LEFT JOIN facts f ON f.learner_id=l.id AND f.id=ANY($2::text[]) AND ${factNotErased}
         LEFT JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
         WHERE l.id=$1 FOR UPDATE OF l`,
        [tx.learner, requested, purpose],
      );
      if (!rows.length) throw new Error('Learner does not exist');
      markLearnerLocked(tx, tx.learner);
      for (const id of missing) cache.set(id, undefined);
      for (const row of rows) if (row.id !== null) cache.set(row.id, row as FactRow & { id: FactId });
    },
  });
}
