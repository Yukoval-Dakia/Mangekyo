import { assertUnburned } from '../lifecycle.ts';
import {
  commandId,
  factId,
  type CommandId,
  type FactId,
  type Revision,
  type Tick,
} from '../declarations/ids.ts';
import { isJson } from '../declarations/define.ts';
import { canonicalJsonString } from './canonical.ts';
import type { FactRef, FactWrite, Json } from '../declarations/types.ts';
import type { DbTransaction, ReadTransaction } from '../db/types.ts';
import type { FactChange, FactWriteTarget, WriteOptions } from './contracts.ts';


type FactSchema = { parse(value: unknown): unknown };

type FactRow = {
  readonly type: string;
  readonly current_rev: number;
  readonly purpose: readonly string[];
  readonly sticky: boolean;
  readonly retracted_rev: number | null;
};

type PreparedWrite =
  | {
    readonly kind: 'create';
    readonly id: FactId;
    readonly factType: string;
    data: Json;
    readonly purpose: readonly string[];
    readonly sticky: boolean;
    readonly recreateIfRetracted: boolean;
  }
  | {
    readonly kind: 'correct';
    readonly id: FactId;
    readonly expectedRev: Revision;
    data: Json;
    readonly sticky?: boolean;
  }
  | {
    readonly kind: 'revise';
    readonly id: FactId;
    readonly expectedRev: Revision;
    data: Json;
  }
  | {
    readonly kind: 'retract';
    readonly id: FactId;
    readonly expectedRev: Revision;
    data: null;
  }
  | {
    readonly kind: 'set_purpose';
    readonly id: FactId;
    readonly expectedRev: Revision;
    readonly purpose: readonly string[];
    readonly scopedPurpose?: string;
    data: Json;
  };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFactSchema(value: unknown): value is FactSchema {
  return isRecord(value) && typeof value.parse === 'function';
}

function validatedRevision(value: unknown): Revision {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error('Fact revision must be a positive integer');
  }
  return value as Revision;
}

function validatePurpose(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  const purpose = value.map((entry) => {
    if (typeof entry !== 'string' || entry.length === 0) {
      throw new Error(`${label} entries must be non-empty strings`);
    }
    return entry;
  });
  if (new Set(purpose).size !== purpose.length) {
    throw new Error(`${label} entries must be unique`);
  }
  return purpose;
}

function validateJson(value: unknown, label: string): Json {
  canonicalJsonString(value);
  if (!isJson(value)) throw new Error(`${label} must be JSON`);
  return value;
}

function parseFactData(
  declaration: Record<string, unknown>,
  factType: string,
  data: unknown,
  label: string,
): Json {
  if (!isFactSchema(declaration.schema)) {
    throw new Error(`Fact type has no schema: ${factType}`);
  }
  return validateJson(declaration.schema.parse(validateJson(data, label)), `${label} schema result`);
}

function assertKnownFields(write: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(write).some((key) => !allowed.includes(key))) {
    throw new Error(`${write.kind} write has unknown fields`);
  }
}

function validateWrite(write: FactWrite, writeTarget: FactWriteTarget, options: WriteOptions): PreparedWrite {
  if (!isRecord(write)) throw new Error('Each fact write must be an object');
  if (write.kind === 'create') {
    assertKnownFields(write, ['kind', 'id', 'factType', 'data', 'purpose', 'sticky', 'recreateIfRetracted']);
    if (write.sticky !== undefined && (write.sticky !== true || options.actor !== 'learner'))
      throw new Error('Sticky creation requires a learner write');
    if (write.recreateIfRetracted !== undefined && (write.recreateIfRetracted !== true || options.actor !== 'learner'))
      throw new Error('Recreating a retracted fact requires a learner write');
    const declaration = typeof write.factType === 'string' && writeTarget(write.factType, write.kind);
    if (!declaration) {
      throw new Error('Create write must target a registry-owned fact type');
    }
    return {
      kind: 'create',
      id: factId(write.id),
      factType: write.factType,
      data: parseFactData(declaration, write.factType, write.data, 'Create write data'),
      sticky: write.sticky === true,
      recreateIfRetracted: write.recreateIfRetracted === true,
      purpose: write.purpose === undefined ? ['storage'] : validatePurpose(write.purpose, 'Create write purpose'),
    };
  }
  if (write.kind === 'correct') {
    assertKnownFields(write, ['kind', 'id', 'expectedRev', 'data', 'sticky']);
    if (options.actor !== 'learner') throw new Error('Correct writes are learner-only');
    if (write.sticky !== undefined && typeof write.sticky !== 'boolean') {
      throw new Error('Correct write sticky flag must be a boolean');
    }
    return {
      kind: 'correct',
      id: factId(write.id),
      expectedRev: validatedRevision(write.expectedRev),
      data: validateJson(write.data, 'Correct write data'),
      ...(write.sticky === undefined ? {} : { sticky: write.sticky }),
    };
  }
  if (write.kind === 'revise') {
    assertKnownFields(write, ['kind', 'id', 'expectedRev', 'data']);
    if (options.actor !== 'companion') throw new Error('Only a companion may revise its own draft');
    return {
      kind: 'revise',
      id: factId(write.id),
      expectedRev: validatedRevision(write.expectedRev),
      data: validateJson(write.data, 'Correct write data'),
    };
  }
  if (write.kind === 'retract') {
    assertKnownFields(write, ['kind', 'id', 'expectedRev']);
    return {
      kind: 'retract',
      id: factId(write.id),
      expectedRev: validatedRevision(write.expectedRev),
      data: null,
    };
  }
  if (write.kind !== 'set_purpose') throw new Error('Unknown fact write kind');
  assertKnownFields(write, ['kind', 'id', 'expectedRev', 'purpose', 'scopedPurpose']);
  const { scopedPurpose } = write;
  if (scopedPurpose !== undefined &&
      (options.actor !== 'learner' || typeof scopedPurpose !== 'string' || !scopedPurpose || scopedPurpose === 'all')) {
    throw new Error('A scoped purpose change requires one explicit learner purpose');
  }
  return {
    kind: 'set_purpose',
    id: factId(write.id),
    expectedRev: validatedRevision(write.expectedRev),
    purpose: validatePurpose(write.purpose, 'Set-purpose write purpose'),
    ...(scopedPurpose === undefined ? {} : { scopedPurpose }),
    data: null,
  };
}

function factRow(row: unknown, id: FactId): FactRow {
  if (!isRecord(row)) throw new Error(`Fact does not exist: ${id}`);
  if (typeof row.type !== 'string') throw new Error('Fact type is invalid');
  if (
    typeof row.current_rev !== 'number'
    || !Number.isSafeInteger(row.current_rev)
    || row.current_rev < 1
  ) {
    throw new Error('Fact current revision is invalid');
  }
  if (typeof row.sticky !== 'boolean') throw new Error('Fact sticky flag is invalid');
  if (row.retracted_rev !== null && typeof row.retracted_rev !== 'number') {
    throw new Error('Fact retracted revision is invalid');
  }
  return {
    type: row.type,
    current_rev: row.current_rev,
    purpose: validatePurpose(row.purpose, 'Fact purpose'),
    sticky: row.sticky,
    retracted_rev: row.retracted_rev,
  };
}

function storedJson(value: unknown): Json {
  if (isJson(value)) return value;
  if (typeof value === 'string') {
    try {
      return validateJson(JSON.parse(value), 'Stored fact data');
    } catch (error) {
      if (error instanceof Error && error.message === 'Stored fact data must be JSON') throw error;
      throw new Error('Stored fact data is invalid JSON');
    }
  }
  throw new Error('Stored fact data is invalid');
}

async function readFactRow(tx: ReadTransaction, id: FactId): Promise<FactRow | null> {
  const result = await tx.query<Record<string, unknown>>(
    `SELECT type, current_rev, purpose, sticky, retracted_rev
     FROM facts WHERE learner_id = $1 AND id = $2`,
    [tx.learner, id],
  );
  const row = result.rows[0];
  return row === undefined ? null : factRow(row, id);
}

export async function isUneditedCompanionDraft(tx: ReadTransaction, id: FactId, sticky?: boolean) {
  if (sticky ?? (await readFactRow(tx, id))?.sticky ?? true) return false;
  const {rows:[birth]} = await tx.query<{author: string}>(
    'SELECT author FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND rev=1', [tx.learner, id],
  );
  return birth?.author === 'companion';
}

async function readCurrentData(tx: DbTransaction, id: FactId, rev: Revision): Promise<Json> {
  const result = await tx.query<{ data: unknown }>(
    `SELECT data FROM fact_revs
     WHERE learner_id = $1 AND fact_id = $2 AND rev = $3`,
    [tx.learner, id, rev],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error('Current fact revision is missing');
  return storedJson(row.data);
}

function validateOptions(options: WriteOptions): CommandId {
  if (options.actor !== 'learner' && options.actor !== 'companion') {
    throw new Error('Write actor is invalid');
  }
  if (typeof options.purpose !== 'string' || options.purpose.length === 0) {
    throw new Error('Write purpose must be a non-empty string');
  }
  return commandId(options.commandId);
}

export async function applyFactWrites(
  tx: DbTransaction,
  tick: Tick,
  writes: readonly FactWrite[],
  options: WriteOptions,
  writeTarget: FactWriteTarget,
): Promise<readonly FactChange[]> {
  const auditedCommandId = validateOptions(options);
  if (!Array.isArray(writes)) throw new Error('Command writes must be an array');
  const initialWrites = writes;
  const validated = initialWrites.map((write) => validateWrite(write, writeTarget, options));
  const seenFactIds = new Set<string>();
  for (const write of validated) {
    if (seenFactIds.has(write.id)) {
      throw new Error('A command cannot write the same fact more than once');
    }
    seenFactIds.add(write.id);
  }

  await assertUnburned(tx, 'fact', [...seenFactIds]);
  const rows = new Map<string, FactRow>();
  for (const write of validated) {
    const row = await readFactRow(tx, write.id);
    if (write.kind === 'create') {
      if (row !== null) {
        if (write.recreateIfRetracted && row.retracted_rev !== null && row.type === write.factType) {
          rows.set(write.id, row);
          continue;
        }
        throw new Error(`Fact already exists: ${write.id}`);
      }
      continue;
    }
    if (row === null) throw new Error(`Fact does not exist: ${write.id}`);
    const declaration = writeTarget(row.type, write.kind);
    if (!declaration) throw new Error(`Fact type is not registry-owned: ${row.type}`);
    if (row.retracted_rev !== null) throw new Error(`Fact is retracted: ${write.id}`);
    if (row.current_rev !== write.expectedRev) throw new Error(`Fact revision conflict: ${write.id}`);
    const learnerManagement = options.actor === 'learner' && (write.kind === 'set_purpose' || write.kind === 'retract');
    if (!learnerManagement && !row.purpose.includes('all') && !row.purpose.includes(options.purpose)) {
      throw new Error(`Fact purpose does not allow this write: ${write.id}`);
    }
    if (write.kind === 'set_purpose') {
      const { scopedPurpose } = write;
      if (scopedPurpose !== undefined &&
          (row.purpose.includes('all') || write.purpose.includes('all') ||
           row.purpose.includes(scopedPurpose) === write.purpose.includes(scopedPurpose) ||
           row.purpose.some(use => use !== scopedPurpose && !write.purpose.includes(use)) ||
           write.purpose.some(use => use !== scopedPurpose && !row.purpose.includes(use)))) {
        throw new Error('A scoped purpose change must preserve all other purposes');
      }
      const currentData = await readCurrentData(tx, write.id, validatedRevision(row.current_rev));
      write.data = currentData;
    }
    if (options.actor === 'companion' && row.sticky) {
      if (write.kind === 'retract') {
        throw new Error(`Companion cannot retract sticky fact: ${write.id}`);
      }
      if (write.kind === 'set_purpose') {
        throw new Error(`Companion cannot change purpose of sticky fact: ${write.id}`);
      }
    }
    if (write.kind === 'revise' && !await isUneditedCompanionDraft(tx, write.id, row.sticky))
      throw new Error('Only an unedited companion draft can be revised');
    if (write.kind === 'correct' || write.kind === 'revise') {
      write.data = parseFactData(declaration, row.type, write.data, 'Correct write data');
    }
    rows.set(write.id, row);
  }

  const changes: FactChange[] = [];
  for (const write of validated) {
    if (write.kind === 'create') {
      const priorRetracted = rows.get(write.id);
      if (priorRetracted) {
        const rev = priorRetracted.current_rev + 1;
        const result = await tx.query(
          `UPDATE facts
           SET current_rev = $3,
               purpose = $4::text[],
               sticky = $5,
               retracted_rev = NULL,
               access_epoch = access_epoch + 1,
               changed_tick = $6
           WHERE learner_id = $1 AND id = $2 AND current_rev = $7 AND retracted_rev IS NOT NULL`,
          [tx.learner, write.id, rev, write.purpose, write.sticky, tick, priorRetracted.current_rev],
        );
        if (result.rowCount !== 1) throw new Error('Fact update conflict');
        await tx.insert('fact_revs', {
          learner_id: tx.learner,
          fact_id: write.id,
          rev,
          data: JSON.stringify(write.data),
          purpose: write.purpose,
          sticky: write.sticky,
          source_derivation_id: null,
          kind: 'value',
          author: options.actor,
          command_id: auditedCommandId,
          tick,
          corrects_rev: priorRetracted.current_rev,
        });
        changes.push({
          ref: { learner: tx.learner, id: write.id, rev: validatedRevision(rev) },
          factType: write.factType,
          kind: 'create',
        });
        continue;
      }
      await tx.insert('facts', {
        learner_id: tx.learner,
        id: write.id,
        type: write.factType,
        current_rev: 1,
        access_epoch: 0,
        purpose: write.purpose,
        sticky: write.sticky,
        retracted_rev: null,
        created_tick: tick,
        changed_tick: tick,
      });
      await tx.insert('fact_revs', {
        learner_id: tx.learner,
        fact_id: write.id,
        rev: 1,
        data: JSON.stringify(write.data),
        purpose: write.purpose,
        sticky: write.sticky,
        source_derivation_id: null,
        kind: 'value',
        author: options.actor,
        command_id: auditedCommandId,
        tick,
        corrects_rev: null,
      });
      changes.push({
        ref: { learner: tx.learner, id: write.id, rev: validatedRevision(1) },
        factType: write.factType,
        kind: 'create',
      });
      continue;
    }

    const row = rows.get(write.id);
    if (row === undefined) throw new Error(`Fact does not exist: ${write.id}`);
    const rev = row.current_rev + 1;
    const purpose = write.kind === 'set_purpose' ? write.purpose : row.purpose;
    const sticky = write.kind === 'correct' && options.actor === 'learner' && write.sticky === false
      ? false
      : write.kind === 'correct' || row.sticky;
    const result = await tx.query(
      `UPDATE facts
       SET current_rev = $3,
           purpose = $4::text[],
           sticky = $5,
           retracted_rev = $6,
           access_epoch = access_epoch + CASE WHEN $7 THEN 1 ELSE 0 END,
           changed_tick = $8
       WHERE learner_id = $1 AND id = $2 AND current_rev = $9`,
      [
        tx.learner,
        write.id,
        rev,
        purpose,
        sticky,
        write.kind === 'retract' ? rev : null,
        write.kind === 'retract' || write.kind === 'set_purpose',
        tick,
        row.current_rev,
      ],
    );
    if (result.rowCount !== 1) throw new Error('Fact update conflict');
    await tx.insert('fact_revs', {
      learner_id: tx.learner,
      fact_id: write.id,
      rev,
      data: JSON.stringify(write.data),
      purpose,
      sticky,
      source_derivation_id: null,
      kind: write.kind === 'retract' ? 'retraction' : 'value',
      author: options.actor,
      command_id: auditedCommandId,
      tick,
      corrects_rev: row.current_rev,
    });
    changes.push({
      ref: { learner: tx.learner, id: write.id, rev: validatedRevision(rev) },
      factType: row.type,
      kind: write.kind,
      ...(write.kind === 'set_purpose' && write.scopedPurpose ? { scopedPurpose: write.scopedPurpose } : {}),
    });
  }
  return changes;
}
