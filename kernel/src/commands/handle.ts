import { queryOne, queryRows } from '../db/insert.ts';
import { lockLearner } from '../db/learner.ts';
import type { Db, DbTransaction, ReadTransaction } from '../db/types.ts';
import {
  commandId, factId, learnerId, type CommandId, type FactId, type LearnerId, type Revision, type Tick,
} from '../declarations/ids.ts';
import type { CommandContext, CommandReceipt, FactWrite, Json, JsonObject, ValueSchema } from '../declarations/types.ts';
import { LifecycleError, assertDeletionWatermark, assertUnburned } from '../lifecycle.ts';
import type { LoadedModule } from '../loader.ts';
import { canonicalJsonString } from './canonical.ts';
import type { CommandRequest, CommandRuntimeOptions, FactChange, FactWriteTarget } from './contracts.ts';
import { KernelCommandError } from './errors.ts';
import { listFactsStatus } from './fact-queries.ts';
import {
  createCommandReadContext, FactNotFoundError, FactReadDeniedError, guardAccess, withCommandStorageRead,
} from './reads.ts';
import { applyFactWritesNextTick } from './writes.ts';

type StoredCommand = { readonly type: string; readonly input: unknown; readonly state: CommandReceipt['state']; readonly receipt: unknown };
type CommandDeclaration = {
  readonly schema: ValueSchema<unknown>; readonly destructive: boolean; readonly requiredPurpose?: string;
  readonly read: ((ctx: CommandContext) => unknown) | undefined;
  readonly write: (ctx: CommandContext, input: unknown, read: unknown) => unknown;
};
type CommandModule = { readonly module: LoadedModule; readonly declaration: CommandDeclaration };
type ProposalBasisRef = { readonly id: FactId; readonly rev?: Revision; readonly accessEpoch?: Tick };
type Proposal = { readonly id: CommandId; readonly input: Json; readonly state: 'pending' | 'confirmed' | 'rejected' | 'conflict' };
export type StoredProposal = Proposal & { readonly type: string; readonly purpose: string };

const terminalStates = new Set(['done', 'undone', 'rejected']);
const factIdPattern = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const tickPattern = /^(?:0|[1-9][0-9]*)$/;
const PROPOSAL_JOIN = 'FROM proposals p JOIN commands c ON (c.learner_id,c.id)=(p.learner_id,p.command_id)';
const isJsonRecord = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);
const rec = (v: unknown) => (isJsonRecord(v) ? v : undefined);
const inputEnvelope = (r: CommandRequest): JsonObject => ({ actor: r.actor, purpose: r.purpose, input: r.input });

async function checkLifetime(tx: ReadTransaction, request: CommandRequest) {
  await assertUnburned(tx, 'command', [request.id]);
  if (request.deletionWatermark !== undefined) await assertDeletionWatermark(tx, request.deletionWatermark);
}
function declarationFromRecord(value: Record<string, unknown>): CommandDeclaration {
  const { schema, destructive, requiredPurpose, read, write } = value;
  const badPurpose = requiredPurpose !== undefined && (typeof requiredPurpose !== 'string' || !requiredPurpose.trim());
  if (typeof schema !== 'object' || schema === null || !('parse' in schema) || typeof schema.parse !== 'function' ||
      typeof destructive !== 'boolean' || badPurpose || (read !== undefined && typeof read !== 'function') || typeof write !== 'function') {
    throw new Error('Invalid command declaration');
  }
  return {
    schema: schema as ValueSchema<unknown>, destructive,
    ...(requiredPurpose !== undefined ? { requiredPurpose } : {}),
    read: read as CommandDeclaration['read'], write: write as CommandDeclaration['write'],
  };
}
function commandModules(modules: readonly LoadedModule[]) {
  const commands = new Map<string, CommandModule>(), facts = new Map<string, Record<string, unknown>>();
  for (const module of modules) {
    for (const [type, fact] of module.facts) {
      if (facts.has(type)) throw new Error(`Duplicate fact definition: ${type}`);
      facts.set(type, fact);
    }
    for (const [type, decl] of module.commands) {
      if (commands.has(type)) throw new Error(`Duplicate command definition: ${type}`);
      commands.set(type, { module, declaration: declarationFromRecord(decl) });
    }
  }
  return { commands, facts };
}
function validateRequest(request: CommandRequest): void {
  learnerId(request.learner);
  commandId(request.id);
  if (typeof request.type !== 'string' || !request.type.length) throw new Error('Command type must be a non-empty string');
  if (request.actor !== 'learner' && request.actor !== 'companion') throw new Error('Command actor must be learner or companion');
  if (typeof request.purpose !== 'string' || !request.purpose.length) throw new Error('Command purpose must be a non-empty string');
  canonicalJsonString(request.input);
}
function checkReplay(command: StoredCommand, request: CommandRequest): CommandReceipt {
  if (command.type !== request.type || canonicalJsonString(command.input) !== canonicalJsonString(inputEnvelope(request))) {
    throw new KernelCommandError('duplicate_command', 'Command ID already used with a different command identity');
  }
  const receipt = command.receipt;
  if (typeof receipt !== 'object' || receipt === null || (receipt as CommandReceipt).commandId !== request.id ||
      (command.state !== 'proposed' && !terminalStates.has(command.state))) {
    throw new Error('Stored command receipt is invalid');
  }
  return receipt as CommandReceipt;
}
const findStoredCommand = (query: Pick<Db, 'query'>, learner: LearnerId, id: CommandId) =>
  queryOne<StoredCommand>(query, 'SELECT type, input, state, receipt FROM commands WHERE learner_id=$1 AND id=$2', [learner, id]);
async function beginCommand(tx: DbTransaction, request: CommandRequest, declaration: CommandDeclaration) {
  await lockLearner(tx, request.learner);
  const state = await queryOne<StoredCommand & { burned: boolean; watermark: string }>(
    tx,
    `SELECT c.type, c.input, c.state, c.receipt,
       EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=$1 AND t.kind='command' AND t.id=$2) AS burned,
       (SELECT COALESCE(max(generation),0)::text FROM erasure_requests e WHERE e.learner_id=$1) AS watermark
     FROM learners l LEFT JOIN commands c ON c.learner_id=$1 AND c.id=$2 WHERE l.id=$1`,
    [request.learner, request.id],
  );
  if (!state) throw new Error('Learner does not exist');
  if (state.burned) throw new LifecycleError(410, '这项内容已永久删除。');
  if (request.deletionWatermark !== undefined && state.watermark !== request.deletionWatermark) {
    throw new LifecycleError(409, '删除状态已变化。请丢弃旧请求并同步设备。', 'deletion_watermark_stale');
  }
  if (state.type !== null) return checkReplay(state, request);
  if (declaration.requiredPurpose !== undefined && request.purpose !== declaration.requiredPurpose) {
    throw new KernelCommandError(
      'purpose_write_denied', `Command ${request.type} requires purpose ${declaration.requiredPurpose}`,
    );
  }
  return null;
}
const insertCommand = (tx: DbTransaction, request: CommandRequest, state: CommandReceipt['state'], receipt: CommandReceipt, tick: Tick) =>
  tx.insert('commands', {
    learner_id: request.learner, id: request.id, type: request.type,
    input: canonicalJsonString(inputEnvelope(request)), state, receipt: JSON.stringify(receipt), tick,
  });
async function insertPendingProposal(tx: DbTransaction, request: CommandRequest): Promise<CommandReceipt> {
  const receipt: CommandReceipt = { commandId: request.id, state: 'proposed', wrote: [], proposals: [request.id] };
  await tx.withLearnerWrite(async tick => {
    await insertCommand(tx, request, 'proposed', receipt, tick);
    await tx.insert('proposals', {
      learner_id: request.learner, command_id: request.id, source_derivation_id: null,
      input: canonicalJsonString(request.input), state: 'pending', created_tick: tick, decided_tick: null, error: null,
    });
  });
  return receipt;
}
function extractProposalBasisRefs(input: Json): readonly ProposalBasisRef[] {
  if (!isJsonRecord(input)) return [];
  const refs: ProposalBasisRef[] = [], seen = new Set<string>();
  const pushRef = (value: unknown): void => {
    const obj = rec(value);
    if (!obj || typeof obj.id !== 'string' || !factIdPattern.test(obj.id)) return;
    const id = factId(obj.id), rawEpoch = obj.accessEpoch !== undefined ? obj.accessEpoch : obj.epoch;
    const rev = typeof obj.rev === 'number' && Number.isSafeInteger(obj.rev) && obj.rev >= 1 ? (obj.rev as Revision) : undefined;
    let accessEpoch: Tick | undefined;
    if (rawEpoch !== undefined) {
      if (typeof rawEpoch === 'string' && tickPattern.test(rawEpoch)) accessEpoch = rawEpoch as Tick;
      else if (typeof rawEpoch === 'number' && Number.isSafeInteger(rawEpoch) && rawEpoch >= 0) accessEpoch = String(rawEpoch) as Tick;
      else throw new FactReadDeniedError('changed', `Fact ${id} has invalid access epoch`);
    }
    const key = `${id}\0${rev ?? ''}\0${accessEpoch ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({ id, ...(rev !== undefined ? { rev } : {}), ...(accessEpoch !== undefined ? { accessEpoch } : {}) });
  };
  const pushList = (v: unknown) => { if (Array.isArray(v)) for (const e of v) pushRef(e); };
  const edge = rec(input.edge);
  for (const list of [
    input.basis, input.sourceUses, input.evidence_refs, edge?.sourceUses, rec(input.page)?.basis, rec(input.resolution)?.sourceUses,
  ]) pushList(list);
  for (const single of [input.verification, rec(edge?.from)?.sourceUse, rec(edge?.to)?.sourceUse]) pushRef(single);
  if (Array.isArray(input.children)) for (const child of input.children) pushList(rec(rec(child)?.resolution)?.sourceUses);
  if (Array.isArray(input.reattachments)) {
    for (const entry of input.reattachments) {
      const item = rec(entry);
      if (item) {
        pushRef(item.edge);
        pushList(item.evidence);
      }
    }
  }
  return refs;
}
async function validateProposalBasis(tx: ReadTransaction, request: CommandRequest): Promise<void> {
  const refs = extractProposalBasisRefs(request.input);
  if (!refs.length) return;
  const uniqueIds = [...new Set(refs.map(ref => ref.id))];
  await assertUnburned(tx, 'fact', uniqueIds);
  if (request.purpose !== 'storage') {
    for (const ref of refs) {
      const epoch = ref.accessEpoch !== undefined ? { accessEpoch: ref.accessEpoch } : {};
      const accessRef = ref.rev !== undefined
        ? { id: ref.id, mode: 'pinned' as const, rev: ref.rev, ...epoch }
        : { id: ref.id, mode: 'following' as const, ...epoch };
      await guardAccess(tx, accessRef, { purpose: request.purpose, maySend: () => true });
    }
    return;
  }
  const statuses = new Map((await listFactsStatus(tx, uniqueIds)).map(row => [row.id, row]));
  for (const ref of refs) {
    const status = statuses.get(ref.id);
    if (!status) throw new FactNotFoundError(`Fact ${ref.id} does not exist for this learner`);
    if (status.retractedRev !== null) throw new FactReadDeniedError('retracted', `Fact ${ref.id} is retracted`);
    if (ref.rev !== undefined && ref.rev > status.currentRev) throw new FactNotFoundError(`Fact ${ref.id} has no revision ${ref.rev}`);
    if (ref.accessEpoch !== undefined && status.accessEpoch !== ref.accessEpoch) {
      throw new FactReadDeniedError('changed', `Fact ${ref.id} witness no longer matches`, 'witness_mismatch');
    }
  }
}
export const readCommandProposals = (tx: ReadTransaction, type: string, match: JsonObject, id?: CommandId) =>
  queryRows<Proposal>(
    tx,
    `SELECT p.command_id AS id, p.input, p.state ${PROPOSAL_JOIN}
     WHERE p.learner_id=$1 AND c.type=$2 AND p.input @> $3::jsonb AND ($4::text IS NULL OR p.command_id=$4)
     ORDER BY p.created_tick DESC, p.command_id DESC LIMIT 50`,
    [tx.learner, type, canonicalJsonString(match), id ?? null],
  );
export const readProposalById = (tx: ReadTransaction, id: CommandId): Promise<StoredProposal | undefined> =>
  queryOne<StoredProposal>(
    tx,
    `SELECT p.command_id AS id, c.type, p.input, p.state, COALESCE(c.input->>'purpose', 'storage') AS purpose
     ${PROPOSAL_JOIN} WHERE p.learner_id=$1 AND p.command_id=$2`,
    [tx.learner, id],
  );
export const readRecordedCommand = (tx: ReadTransaction, id: CommandId) => findStoredCommand(tx, tx.learner, id);
export { UNDO_COMMAND_TYPE, undoCommand, type UndoCommandInput, type UndoCommandReceipt } from './undo.ts';

async function declaredWrites(
  tx: DbTransaction, request: CommandRequest, command: CommandModule, input: Json,
  bindRead: CommandRuntimeOptions['bindCommandRead'],
) {
  const parsedInput = command.declaration.schema.parse(input);
  const base = createCommandReadContext(tx, request.purpose);
  const read = bindRead ? bindRead(tx, request, base) : base;
  const context: CommandContext = { learner: request.learner, read };
  return withCommandStorageRead(read, tx, async () => {
    const readResult = await command.declaration.read?.(context);
    return await command.declaration.write(context, parsedInput, readResult) as readonly FactWrite[];
  });
}
async function commitCommand(
  tx: DbTransaction, request: CommandRequest, options: CommandRuntimeOptions, writes: readonly FactWrite[],
  writeTarget: FactWriteTarget, decide?: { readonly proposalId: CommandId; readonly state: 'confirmed' | 'rejected' },
): Promise<CommandReceipt> {
  const rejected = decide?.state === 'rejected';
  const finish = async (tick: Tick, changes: readonly FactChange[]): Promise<CommandReceipt> => {
    const scopedPurposeChanges = changes.flatMap(({ ref, scopedPurpose }) =>
      scopedPurpose === undefined ? [] : [{ id: ref.id, rev: ref.rev, purpose: scopedPurpose }]);
    const receipt: CommandReceipt = {
      commandId: request.id, state: rejected ? 'rejected' : 'done', wrote: changes.map(change => change.ref), proposals: [],
      ...(scopedPurposeChanges.length ? { scopedPurposeChanges } : {}), ...(decide ? { output: request.input } : {}),
    };
    await insertCommand(tx, request, receipt.state, receipt, tick);
    if (!rejected) await options.hooks.onFactsChanged(tx, tick, changes);
    if (decide) {
      await tx.query('UPDATE proposals SET state=$3, decided_tick=$4 WHERE learner_id=$1 AND command_id=$2', [
        request.learner, decide.proposalId, decide.state, tick,
      ]);
    }
    return receipt;
  };
  if (rejected || !writes.length) return tx.withLearnerWrite(tick => finish(tick, []));
  const { tick, changes } = await applyFactWritesNextTick(
    tx, writes, { actor: request.actor, purpose: request.purpose, commandId: request.id }, writeTarget,
  );
  return finish(tick, changes);
}
export function createCommandHandler(db: Db, options: CommandRuntimeOptions) {
  const { commands, facts } = commandModules(options.modules);
  const writeTarget = (command: CommandModule, type: string): FactWriteTarget => {
    const grants = options.crossModuleWrites?.[type];
    return (fact, kind) => command.module.facts.get(fact) ?? (grants?.[kind]?.includes(fact) ? facts.get(fact) : undefined);
  };
  const runInTx = (request: CommandRequest, declaration: CommandDeclaration, work: (tx: DbTransaction) => Promise<CommandReceipt>) =>
    db.tx({ learner: request.learner }, async tx => (await beginCommand(tx, request, declaration)) ?? work(tx));
  const execute = async (request: CommandRequest, requireProposal: boolean) => {
    validateRequest(request);
    const command = commands.get(request.type);
    if (!command) {
      return db.snapshot({ learner: request.learner }, async tx => {
        await checkLifetime(tx, request);
        const recorded = await findStoredCommand(tx, tx.learner, request.id);
        if (recorded) return checkReplay(recorded, request);
        throw new KernelCommandError('unknown_command', `Unknown command: ${request.type}`);
      });
    }
    if (requireProposal || (request.actor === 'companion' && command.declaration.destructive)) {
      return runInTx(request, command.declaration, async tx => {
        if (isJsonRecord(request.input)) {
          const subjects = [request.input.id, request.input.intakeId, request.input.materialId]
            .filter((v): v is string => typeof v === 'string');
          await assertUnburned(tx, 'fact', subjects);
        }
        command.declaration.schema.parse(request.input);
        await validateProposalBasis(tx, request);
        await options.hooks.beforeProposal?.(tx, request);
        return insertPendingProposal(tx, request);
      });
    }
    return runInTx(request, command.declaration, async tx => commitCommand(
      tx, request, options, await declaredWrites(tx, request, command, request.input, options.bindCommandRead),
      writeTarget(command, request.type),
    ));
  };
  return Object.assign((request: CommandRequest) => execute(request, false), {
    propose: (request: CommandRequest) => execute(request, true),
    async decideProposal(
      decision: Omit<CommandRequest, 'actor' | 'input'> & { proposalId: CommandId; selection: Json },
      select: (tx: ReadTransaction, proposedInput: Json) => Promise<Json | null>,
    ) {
      const { proposalId, selection, ...identity } = decision;
      const request: CommandRequest = { ...identity, actor: 'learner', input: { proposalId, selection } };
      validateRequest(request);
      commandId(proposalId);
      const command = commands.get(request.type);
      if (!command) throw new KernelCommandError('unknown_command', 'Command does not support proposals');
      return runInTx(request, command.declaration, async tx => {
        const [proposal] = await readCommandProposals(tx, request.type, {}, proposalId);
        if (!proposal) throw new KernelCommandError('proposal_not_found', 'Proposal not found');
        if (proposal.state !== 'pending') throw new KernelCommandError('proposal_decided', 'Proposal already decided');
        const input = await select(tx, proposal.input);
        if (input !== null) await validateProposalBasis(tx, { ...request, input });
        const writes = input === null ? [] : await declaredWrites(tx, request, command, input, options.bindCommandRead);
        return commitCommand(tx, request, options, writes, writeTarget(command, request.type), {
          proposalId, state: input === null ? 'rejected' : 'confirmed',
        });
      });
    },
  });
}
