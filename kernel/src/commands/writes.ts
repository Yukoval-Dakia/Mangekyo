import { indexFactWrites } from '../projections/catalog.ts';
import { isJson } from '../declarations/define.ts';
import { commandId, factId, type CommandId, type FactId, type Revision, type Tick } from '../declarations/ids.ts';
import type { FactWrite, Json } from '../declarations/types.ts';
import type { DbTransaction, ReadTransaction } from '../db/types.ts';
import { LifecycleError } from '../lifecycle.ts';
import { canonicalJsonString } from './canonical.ts';
import { ProtectedDraftError } from './errors.ts';
import type { Actor, FactChange, FactWriteTarget, WriteOptions } from './contracts.ts';

type FactSchema = { parse(value: unknown): unknown };
type FactRow = { readonly type: string; readonly current_rev: number; readonly purpose: readonly string[]; readonly sticky: boolean; readonly retracted_rev: number | null };
type PreparedWrite =
  | { readonly kind: 'create'; readonly id: FactId; readonly factType: string; data: Json; readonly purpose: readonly string[]; readonly sticky: boolean; readonly recreateIfRetracted: boolean }
  | { readonly kind: 'correct'; readonly id: FactId; readonly expectedRev: Revision; data: Json; readonly sticky?: boolean }
  | { readonly kind: 'restore'; readonly id: FactId; readonly expectedRev: Revision; data: Json; readonly purpose: readonly string[]; readonly sticky: boolean }
  | { readonly kind: 'revise'; readonly id: FactId; readonly expectedRev: Revision; data: Json; readonly purpose?: readonly string[] }
  | { readonly kind: 'retract'; readonly id: FactId; readonly expectedRev: Revision; data: null }
  | { readonly kind: 'set_purpose'; readonly id: FactId; readonly expectedRev: Revision; readonly purpose: readonly string[]; readonly scopedPurpose?: string; data: Json };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isFactSchema = (v: unknown): v is FactSchema => isRecord(v) && typeof v.parse === 'function';
const failWrite = (message: string): never => { throw new Error(message); };
const validatedRevision = (value: unknown): Revision => {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) return value as Revision;
  return failWrite('Fact revision must be a positive integer');
};
function validatePurpose(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value)) failWrite(`${label} must be an array`);
  const purpose = (value as unknown[]).map(e =>
    typeof e === 'string' && e.length ? e : failWrite(`${label} entries must be non-empty strings`),
  );
  if (new Set(purpose).size !== purpose.length) failWrite(`${label} entries must be unique`);
  return purpose;
}
const samePurposes = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every(use => b.includes(use));
function validateJson(value: unknown, label: string): Json {
  canonicalJsonString(value);
  return isJson(value) ? value : failWrite(`${label} must be JSON`);
}
const parseFactData = (declaration: Record<string, unknown>, factType: string, data: unknown, label: string): Json =>
  isFactSchema(declaration.schema)
    ? validateJson(declaration.schema.parse(validateJson(data, label)), `${label} schema result`)
    : failWrite(`Fact type has no schema: ${factType}`);
const assertKnownFields = (write: Record<string, unknown>, allowed: readonly string[]): void => {
  if (Object.keys(write).some(key => !allowed.includes(key))) failWrite(`${write.kind} write has unknown fields`);
};

function validateWrite(write: FactWrite, writeTarget: FactWriteTarget, options: WriteOptions): PreparedWrite {
  if (!isRecord(write)) throw new Error('Each fact write must be an object');
  if (write.kind === 'create') {
    assertKnownFields(write, ['kind', 'id', 'factType', 'data', 'purpose', 'sticky', 'recreateIfRetracted']);
    if (write.sticky !== undefined && (write.sticky !== true || options.actor !== 'learner')) {
      throw new Error('Sticky creation requires a learner write');
    }
    if (write.recreateIfRetracted !== undefined && (write.recreateIfRetracted !== true || options.actor !== 'learner')) {
      throw new Error('Recreating a retracted fact requires a learner write');
    }
    const declaration = typeof write.factType === 'string' && writeTarget(write.factType, write.kind);
    if (!declaration) throw new Error('Create write must target a registry-owned fact type');
    return {
      kind: 'create', id: factId(write.id), factType: write.factType,
      data: parseFactData(declaration, write.factType, write.data, 'Create write data'),
      sticky: write.sticky === true, recreateIfRetracted: write.recreateIfRetracted === true,
      purpose: write.purpose === undefined ? ['storage'] : validatePurpose(write.purpose, 'Create write purpose'),
    };
  }
  const base = () => ({ id: factId(write.id), expectedRev: validatedRevision(write.expectedRev) });
  if (write.kind === 'correct') {
    assertKnownFields(write, ['kind', 'id', 'expectedRev', 'data', 'sticky']);
    if (options.actor !== 'learner') throw new Error('Correct writes are learner-only');
    if (write.sticky !== undefined && typeof write.sticky !== 'boolean') throw new Error('Correct write sticky flag must be a boolean');
    return {
      kind: 'correct', ...base(), data: validateJson(write.data, 'Correct write data'),
      ...(write.sticky === undefined ? {} : { sticky: write.sticky }),
    };
  }
  if (write.kind === 'restore') {
    assertKnownFields(write, ['kind', 'id', 'expectedRev', 'data', 'purpose', 'sticky']);
    if (typeof write.sticky !== 'boolean') throw new Error('Restore write sticky flag must be a boolean');
    return {
      kind: 'restore', ...base(), data: validateJson(write.data, 'Restore write data'),
      purpose: validatePurpose(write.purpose, 'Restore write purpose'), sticky: write.sticky,
    };
  }
  if (write.kind === 'revise') {
    assertKnownFields(write, ['kind', 'id', 'expectedRev', 'data', 'purpose']);
    if (options.actor !== 'companion') throw new Error('Only a companion may revise its own draft');
    return {
      kind: 'revise', ...base(), data: validateJson(write.data, 'Correct write data'),
      ...(write.purpose === undefined ? {} : { purpose: validatePurpose(write.purpose, 'Revise write purpose') }),
    };
  }
  if (write.kind === 'retract') {
    assertKnownFields(write, ['kind', 'id', 'expectedRev']);
    return { kind: 'retract', ...base(), data: null };
  }
  if (write.kind !== 'set_purpose') throw new Error('Unknown fact write kind');
  assertKnownFields(write, ['kind', 'id', 'expectedRev', 'purpose', 'scopedPurpose']);
  const { scopedPurpose } = write;
  if (scopedPurpose !== undefined &&
      (options.actor !== 'learner' || typeof scopedPurpose !== 'string' || !scopedPurpose || scopedPurpose === 'all')) {
    throw new Error('A scoped purpose change requires one explicit learner purpose');
  }
  return {
    kind: 'set_purpose', ...base(), purpose: validatePurpose(write.purpose, 'Set-purpose write purpose'),
    ...(scopedPurpose === undefined ? {} : { scopedPurpose }), data: null,
  };
}

function factRow(row: unknown, id: FactId): FactRow {
  if (!isRecord(row)) throw new Error(`Fact does not exist: ${id}`);
  if (typeof row.type !== 'string') throw new Error('Fact type is invalid');
  if (typeof row.current_rev !== 'number' || !Number.isSafeInteger(row.current_rev) || row.current_rev < 1) throw new Error('Fact current revision is invalid');
  if (typeof row.sticky !== 'boolean') throw new Error('Fact sticky flag is invalid');
  if (row.retracted_rev !== null && typeof row.retracted_rev !== 'number') throw new Error('Fact retracted revision is invalid');
  return { type: row.type, current_rev: row.current_rev, purpose: validatePurpose(row.purpose, 'Fact purpose'), sticky: row.sticky, retracted_rev: row.retracted_rev };
}

async function readFactRow(tx: ReadTransaction, id: FactId): Promise<FactRow | null> {
  const { rows: [row] } = await tx.query<Record<string, unknown>>(
    'SELECT type, current_rev, purpose, sticky, retracted_rev FROM facts WHERE learner_id=$1 AND id=$2', [tx.learner, id],
  );
  return row === undefined ? null : factRow(row, id);
}
export async function isUneditedCompanionDraft(tx: ReadTransaction, id: FactId, sticky?: boolean) {
  if (sticky ?? (await readFactRow(tx, id))?.sticky ?? true) return false;
  const { rows: [birth] } = await tx.query<{ author: string; learnerEdited: boolean }>(
    `SELECT author, EXISTS (SELECT 1 FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND author='learner') AS "learnerEdited"
     FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND rev=1`,
    [tx.learner, id],
  );
  return birth?.author === 'companion' && !birth.learnerEdited;
}
type LoadedFactRow = FactRow & {
  readonly id: FactId; readonly data: unknown; readonly burned: boolean;
};
type RevisionInsert = {
  fact_id: FactId; rev: number; data: string; purpose: readonly string[]; sticky: boolean; kind: 'value' | 'retraction';
  author: Actor; write_kind: PreparedWrite['kind']; write_ordinal: number; tick: Tick; corrects_rev: number | null;
};
function validateOptions(options: WriteOptions): CommandId {
  if (options.actor !== 'learner' && options.actor !== 'companion') throw new Error('Write actor is invalid');
  if (typeof options.purpose !== 'string' || !options.purpose.length) throw new Error('Write purpose must be a non-empty string');
  return commandId(options.commandId);
}
async function applyFactWritesCore(
  tx: DbTransaction, tickInput: Tick | null, writes: readonly FactWrite[], options: WriteOptions,
  writeTarget: FactWriteTarget, advanceTick: boolean,
): Promise<{ readonly tick: Tick; readonly changes: readonly FactChange[] }> {
  const auditedCommandId = validateOptions(options);
  if (!Array.isArray(writes)) throw new Error('Command writes must be an array');
  const validated = writes.map(write => validateWrite(write, writeTarget, options));
  const seenFactIds = new Set<string>();
  for (const write of validated) {
    if (seenFactIds.has(write.id)) throw new Error('A command cannot write the same fact more than once');
    seenFactIds.add(write.id);
  }
  const columns = `w.id, f.type, f.current_rev, f.purpose, f.sticky, f.retracted_rev, r.data,
       EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=$1 AND t.kind='fact' AND t.id=w.id) AS burned
     FROM unnest($2::text[]) AS w(id)
     LEFT JOIN facts f ON f.learner_id=$1 AND f.id=w.id
     LEFT JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)`;
  const loaded = await tx.query<LoadedFactRow & { next_tick: string | null }>(
    advanceTick
      ? `WITH ticked AS (UPDATE learners SET clock=clock+1 WHERE id=$1 RETURNING clock)
         SELECT (SELECT clock::text FROM ticked) AS next_tick, ${columns}`
      : `SELECT NULL::text AS next_tick, ${columns}`,
    [tx.learner, [...seenFactIds]],
  );
  const tick = advanceTick ? loaded.rows[0]?.next_tick as Tick | undefined : tickInput;
  if (tick === undefined || tick === null) throw new Error('Learner does not exist');
  if (loaded.rows.some(row => row.burned)) throw new LifecycleError(410, '这项内容已永久删除。');
  const loadedById = new Map(loaded.rows.map(row => [row.id, row]));
  const rows = new Map<string, FactRow>();
  for (const write of validated) {
    const raw = loadedById.get(write.id);
    const row = raw && raw.type !== null ? factRow(raw, write.id) : null;
    if (write.kind === 'create') {
      if (row === null) continue;
      if (write.recreateIfRetracted && row.retracted_rev !== null && row.type === write.factType) {
        rows.set(write.id, row);
        continue;
      }
      throw new Error(`Fact already exists: ${write.id}`);
    }
    if (row === null) throw new Error(`Fact does not exist: ${write.id}`);
    const declaration = writeTarget(row!.type, write.kind);
    if (!declaration) failWrite(`Fact type is not registry-owned: ${row!.type}`);
    if (row!.retracted_rev !== null && write.kind !== 'restore') failWrite(`Fact is retracted: ${write.id}`);
    if (row!.current_rev !== write.expectedRev) failWrite(`Fact revision conflict: ${write.id}`);
    const learnerManagement = options.actor === 'learner' && (write.kind === 'set_purpose' || write.kind === 'retract');
    if (write.kind !== 'restore' && !learnerManagement && !row!.purpose.includes('all') && !row!.purpose.includes(options.purpose)) {
      failWrite(`Fact purpose does not allow this write: ${write.id}`);
    }
    if (write.kind === 'restore' && options.actor === 'companion' &&
        (!samePurposes(row!.purpose, write.purpose) || write.sticky !== row!.sticky)) {
      failWrite(`Companion restore must preserve purpose and sticky: ${write.id}`);
    }
    if (write.kind === 'set_purpose') {
      const { scopedPurpose } = write;
      if (scopedPurpose !== undefined && (row!.purpose.includes('all') || write.purpose.includes('all') ||
          row!.purpose.includes(scopedPurpose) === write.purpose.includes(scopedPurpose) ||
          row!.purpose.some(use => use !== scopedPurpose && !write.purpose.includes(use)) ||
          write.purpose.some(use => use !== scopedPurpose && !row!.purpose.includes(use)))) {
        failWrite('A scoped purpose change must preserve all other purposes');
      }
      if (raw?.data === undefined) throw new Error('Current fact revision is missing');
      if (!isJson(raw.data)) throw new Error('Stored fact data is invalid');
      write.data = raw.data;
    }
    if (options.actor === 'companion' && row!.sticky && (write.kind === 'retract' || write.kind === 'set_purpose')) {
      const action = write.kind === 'retract' ? 'retract' : 'change purpose of';
      failWrite(`Companion cannot ${action} sticky fact: ${write.id}`);
    }
    if (write.kind === 'revise' && !(await isUneditedCompanionDraft(tx, write.id, row!.sticky))) {
      throw new ProtectedDraftError('Only an unedited companion draft can be revised');
    }
    if (write.kind === 'correct' || write.kind === 'restore' || write.kind === 'revise') {
      write.data = parseFactData(declaration!, row!.type, write.data, 'Correct write data');
    }
    rows.set(write.id, row!);
  }
  const changes: FactChange[] = [], revisionRows: RevisionInsert[] = [];
  const factUpdates: Record<string, unknown>[] = [], factCreates: Record<string, unknown>[] = [];
  for (const write of validated) {
    if (write.kind === 'create') {
      const priorRetracted = rows.get(write.id);
      if (priorRetracted) {
        const rev = validatedRevision(priorRetracted.current_rev + 1);
        factUpdates.push({
          id: write.id, expected_rev: priorRetracted.current_rev, next_rev: rev, purpose: write.purpose,
          sticky: write.sticky, retracted: null, bump: true, tick, require_retracted: true,
        });
        revisionRows.push({
          fact_id: write.id, rev, data: JSON.stringify(write.data), purpose: write.purpose, sticky: write.sticky,
          kind: 'value', author: options.actor, write_kind: 'restore', write_ordinal: changes.length, tick,
          corrects_rev: priorRetracted.current_rev,
        });
        changes.push({ ref: { learner: tx.learner, id: write.id, rev }, factType: write.factType, kind: 'create' });
        continue;
      }
      factCreates.push({ id: write.id, type: write.factType, purpose: write.purpose, sticky: write.sticky, tick });
      revisionRows.push({
        fact_id: write.id, rev: 1, data: JSON.stringify(write.data), purpose: write.purpose, sticky: write.sticky,
        kind: 'value', author: options.actor, write_kind: 'create', write_ordinal: changes.length, tick, corrects_rev: null,
      });
      changes.push({ ref: { learner: tx.learner, id: write.id, rev: validatedRevision(1) }, factType: write.factType, kind: 'create' });
      continue;
    }
    const row = rows.get(write.id);
    if (row === undefined) throw new Error(`Fact does not exist: ${write.id}`);
    const purpose = write.kind === 'set_purpose' || write.kind === 'restore' || write.kind === 'revise' && write.purpose !== undefined
      ? write.purpose ?? row.purpose : row.purpose;
    const sticky = write.kind === 'restore' ? write.sticky
      : write.kind === 'correct' && options.actor === 'learner' && write.sticky === false ? false : write.kind === 'correct' || row.sticky;
    const rev = validatedRevision(row.current_rev + 1);
    const retraction = write.kind === 'retract';
    const purposeChanged = purpose.length !== row.purpose.length || purpose.some(use => !row.purpose.includes(use));
    factUpdates.push({
      id: write.id, expected_rev: row.current_rev, next_rev: rev, purpose, sticky,
      retracted: retraction ? rev : null,
      bump: retraction || write.kind === 'set_purpose' || write.kind === 'restore' || purposeChanged, tick,
      require_retracted: false,
    });
    revisionRows.push({
      fact_id: write.id, rev, data: JSON.stringify(write.data), purpose, sticky,
      kind: retraction ? 'retraction' : 'value', author: options.actor, write_kind: write.kind,
      write_ordinal: changes.length, tick, corrects_rev: row.current_rev,
    });
    changes.push({
      ref: { learner: tx.learner, id: write.id, rev }, factType: row.type, kind: write.kind,
      ...(write.kind === 'set_purpose' && write.scopedPurpose ? { scopedPurpose: write.scopedPurpose } : {}),
    });
  }
  if (factUpdates.length || factCreates.length) {
    const written = await tx.query<{ updated: number }>(
      `WITH touched AS (
         UPDATE facts f SET current_rev=v.next_rev, purpose=v.purpose, sticky=v.sticky, retracted_rev=v.retracted,
           access_epoch=f.access_epoch + CASE WHEN v.bump THEN 1 ELSE 0 END, changed_tick=v.tick
         FROM jsonb_to_recordset($2::jsonb) AS v(id text, expected_rev integer, next_rev integer, purpose text[],
           sticky boolean, retracted integer, bump boolean, tick bigint, require_retracted boolean)
         WHERE f.learner_id=$1 AND f.id=v.id AND f.current_rev=v.expected_rev
           AND (NOT v.require_retracted OR f.retracted_rev IS NOT NULL)
         RETURNING f.id),
       created AS (
         INSERT INTO facts (learner_id,id,type,current_rev,access_epoch,purpose,sticky,retracted_rev,created_tick,changed_tick)
         SELECT $1,v.id,v.type,1,0,v.purpose,v.sticky,NULL,v.tick,v.tick
         FROM jsonb_to_recordset($3::jsonb) AS v(id text, type text, purpose text[], sticky boolean, tick bigint)
         RETURNING id)
       SELECT (SELECT count(*)::int FROM touched) AS updated`,
      [tx.learner, JSON.stringify(factUpdates), JSON.stringify(factCreates)],
    );
    if (written.rows[0]?.updated !== factUpdates.length) throw new Error('Fact update conflict');
  }
  const revisions = revisionRows.map(row => ({ ...row, command_id: auditedCommandId }));
  await tx.query(
    `INSERT INTO fact_revs (learner_id,fact_id,rev,data,purpose,sticky,source_derivation_id,kind,author,
       command_id,write_kind,write_ordinal,tick,corrects_rev)
     SELECT $1,v.fact_id,v.rev,v.data::jsonb,v.purpose,v.sticky,NULL,v.kind,v.author,$3,v.write_kind,v.write_ordinal,
       v.tick,v.corrects_rev
     FROM jsonb_to_recordset($2::jsonb) AS v(fact_id text, rev integer, data text, purpose text[], sticky boolean,
       kind text, author text, write_kind text, write_ordinal integer, tick bigint, corrects_rev integer)
     ORDER BY v.write_ordinal`,
    [tx.learner, JSON.stringify(revisions), auditedCommandId],
  );
  await indexFactWrites(tx, changes.map(change => change.ref.id));
  return { tick, changes };
}
export async function applyFactWrites(
  tx: DbTransaction, tick: Tick, writes: readonly FactWrite[], options: WriteOptions, writeTarget: FactWriteTarget,
): Promise<readonly FactChange[]> {
  return (await applyFactWritesCore(tx, tick, writes, options, writeTarget, false)).changes;
}
/** Advance the learner clock in the same statement as write validation. The caller holds the learner lock. */
export async function applyFactWritesNextTick(
  tx: DbTransaction, writes: readonly FactWrite[], options: WriteOptions, writeTarget: FactWriteTarget,
): Promise<{ readonly tick: Tick; readonly changes: readonly FactChange[] }> {
  if (!writes.length) {
    throw new Error('Fact writes must contain at least one write for next-tick application');
  }
  return applyFactWritesCore(tx, null, writes, options, writeTarget, true);
}
