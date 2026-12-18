import { indexFactWrites } from '../projections/catalog.ts';
import { isJson } from '../declarations/define.ts';
import { commandId, factId, type CommandId, type FactId, type Revision, type Tick } from '../declarations/ids.ts';
import type { FactWrite, Json } from '../declarations/types.ts';
import type { DbTransaction, ReadTransaction } from '../db/types.ts';
import { assertUnburned } from '../lifecycle.ts';
import { canonicalJsonString } from './canonical.ts';
import { ProtectedDraftError } from './errors.ts';
import type { Actor, FactChange, FactWriteTarget, WriteOptions } from './contracts.ts';

type FactSchema = { parse(value: unknown): unknown };
type FactRow = { readonly type: string; readonly current_rev: number; readonly purpose: readonly string[]; readonly sticky: boolean; readonly retracted_rev: number | null };
type PreparedWrite =
  | { readonly kind: 'create'; readonly id: FactId; readonly factType: string; data: Json; readonly purpose: readonly string[]; readonly sticky: boolean; readonly recreateIfRetracted: boolean }
  | { readonly kind: 'correct'; readonly id: FactId; readonly expectedRev: Revision; data: Json; readonly sticky?: boolean }
  | { readonly kind: 'restore'; readonly id: FactId; readonly expectedRev: Revision; data: Json; readonly purpose: readonly string[]; readonly sticky: boolean }
  | { readonly kind: 'revise'; readonly id: FactId; readonly expectedRev: Revision; data: Json }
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

async function advanceFactRevision(
  tx: DbTransaction,
  spec: {
    readonly id: FactId; readonly expectedRev: number; readonly purpose: readonly string[]; readonly sticky: boolean;
    readonly kind: 'value' | 'retraction'; readonly data: Json; readonly author: Actor; readonly commandId: CommandId;
    readonly tick: Tick; readonly operation: PreparedWrite['kind']; readonly ordinal: number;
    readonly bumpEpoch: boolean; readonly requireRetracted?: boolean;
  },
): Promise<Revision | null> {
  const nextRev = spec.expectedRev + 1;
  const updated = await tx.query(
    `UPDATE facts SET current_rev=$3, purpose=$4::text[], sticky=$5, retracted_rev=$6,
       access_epoch=access_epoch + CASE WHEN $7 THEN 1 ELSE 0 END, changed_tick=$8
     WHERE learner_id=$1 AND id=$2 AND current_rev=$9${spec.requireRetracted ? ' AND retracted_rev IS NOT NULL' : ''}`,
    [tx.learner, spec.id, nextRev, [...spec.purpose], spec.sticky, spec.kind === 'retraction' ? nextRev : null, spec.bumpEpoch, spec.tick, spec.expectedRev],
  );
  if (updated.rowCount !== 1) return null;
  await tx.insert('fact_revs', {
    learner_id: tx.learner, fact_id: spec.id, rev: nextRev, data: JSON.stringify(spec.data), purpose: [...spec.purpose],
    sticky: spec.sticky, source_derivation_id: null, kind: spec.kind, author: spec.author,
    command_id: spec.commandId, write_kind: spec.operation, write_ordinal: spec.ordinal, tick: spec.tick, corrects_rev: spec.expectedRev,
  });
  return validatedRevision(nextRev);
}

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
    assertKnownFields(write, ['kind', 'id', 'expectedRev', 'data']);
    if (options.actor !== 'companion') throw new Error('Only a companion may revise its own draft');
    return { kind: 'revise', ...base(), data: validateJson(write.data, 'Correct write data') };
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
async function readCurrentData(tx: DbTransaction, id: FactId, rev: Revision): Promise<Json> {
  const { rows: [row] } = await tx.query<{ data: unknown }>(
    'SELECT data FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND rev=$3', [tx.learner, id, rev],
  );
  if (row === undefined) throw new Error('Current fact revision is missing');
  if (!isJson(row.data)) throw new Error('Stored fact data is invalid');
  return row.data;
}
function validateOptions(options: WriteOptions): CommandId {
  if (options.actor !== 'learner' && options.actor !== 'companion') throw new Error('Write actor is invalid');
  if (typeof options.purpose !== 'string' || !options.purpose.length) throw new Error('Write purpose must be a non-empty string');
  return commandId(options.commandId);
}
export async function applyFactWrites(
  tx: DbTransaction, tick: Tick, writes: readonly FactWrite[], options: WriteOptions, writeTarget: FactWriteTarget,
): Promise<readonly FactChange[]> {
  const auditedCommandId = validateOptions(options);
  if (!Array.isArray(writes)) throw new Error('Command writes must be an array');
  const validated = writes.map(write => validateWrite(write, writeTarget, options));
  const seenFactIds = new Set<string>();
  for (const write of validated) {
    if (seenFactIds.has(write.id)) throw new Error('A command cannot write the same fact more than once');
    seenFactIds.add(write.id);
  }
  await assertUnburned(tx, 'fact', [...seenFactIds]);
  const rows = new Map<string, FactRow>();
  for (const write of validated) {
    const row = await readFactRow(tx, write.id);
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
      write.data = await readCurrentData(tx, write.id, validatedRevision(row!.current_rev));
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
  const changes: FactChange[] = [];
  for (const write of validated) {
    if (write.kind === 'create') {
      const priorRetracted = rows.get(write.id);
      if (priorRetracted) {
        const rev = await advanceFactRevision(tx, {
          id: write.id, expectedRev: priorRetracted.current_rev, purpose: write.purpose, sticky: write.sticky,
          kind: 'value', data: write.data, author: options.actor, commandId: auditedCommandId, tick,
          operation: 'restore', ordinal: changes.length, bumpEpoch: true, requireRetracted: true,
        });
        if (rev === null) throw new Error('Fact update conflict');
        changes.push({ ref: { learner: tx.learner, id: write.id, rev }, factType: write.factType, kind: 'create' });
        continue;
      }
      await tx.insert('facts', {
        learner_id: tx.learner, id: write.id, type: write.factType, current_rev: 1, access_epoch: 0,
        purpose: write.purpose, sticky: write.sticky, retracted_rev: null, created_tick: tick, changed_tick: tick,
      });
      await tx.insert('fact_revs', {
        learner_id: tx.learner, fact_id: write.id, rev: 1, data: JSON.stringify(write.data), purpose: write.purpose,
        sticky: write.sticky, source_derivation_id: null, kind: 'value', author: options.actor,
        command_id: auditedCommandId, tick, corrects_rev: null, write_kind: 'create', write_ordinal: changes.length,
      });
      changes.push({ ref: { learner: tx.learner, id: write.id, rev: validatedRevision(1) }, factType: write.factType, kind: 'create' });
      continue;
    }
    const row = rows.get(write.id);
    if (row === undefined) throw new Error(`Fact does not exist: ${write.id}`);
    const purpose = write.kind === 'set_purpose' || write.kind === 'restore' ? write.purpose : row.purpose;
    const sticky = write.kind === 'restore' ? write.sticky
      : write.kind === 'correct' && options.actor === 'learner' && write.sticky === false ? false : write.kind === 'correct' || row.sticky;
    const rev = await advanceFactRevision(tx, {
      id: write.id, expectedRev: row.current_rev, purpose, sticky,
      kind: write.kind === 'retract' ? 'retraction' : 'value', data: write.data,
      author: options.actor, commandId: auditedCommandId, tick,
      operation: write.kind, ordinal: changes.length,
      bumpEpoch: write.kind === 'retract' || write.kind === 'set_purpose' || write.kind === 'restore',
    });
    if (rev === null) throw new Error('Fact update conflict');
    changes.push({
      ref: { learner: tx.learner, id: write.id, rev }, factType: row.type, kind: write.kind,
      ...(write.kind === 'set_purpose' && write.scopedPurpose ? { scopedPurpose: write.scopedPurpose } : {}),
    });
  }
  await indexFactWrites(tx, changes.map(change => change.ref.id));
  return changes;
}
