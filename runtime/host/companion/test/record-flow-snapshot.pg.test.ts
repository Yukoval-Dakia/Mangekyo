import { appendFileSync } from 'node:fs';
import { once } from 'node:events';
import { get } from 'node:http';
import pg from 'pg';
import { expect, vi } from 'vitest';
import { applyFactWrites } from '../../../../kernel/src/commands/writes.ts';
import { withinLearnerTransaction } from '@mangekyo/kernel';
import {
  commandId, createPgDb, factId, learnerId, parseManifest, revalidateManifest, revalidateSnapshotManifest,
  type Db, type Revision,
} from '@mangekyo/kernel/host-api';
import { projectRecordFlow } from '@mangekyo/module-learner/views/record-flow';
import type { StudioRouteKit } from '../../core/context.ts';
import { isRequestError, requestError } from '../../core/endpoint-kit.ts';
import { createHttpRouteKit, createLocalSpaHttpServer, type CompiledHttpRoute } from '../../core/http-kit.ts';
import { stableId, studioLearner, syntheticStudyRecords } from '../../core/identity.ts';
import { loadAuthorizedRecordFlowSnapshot } from '../../core/record-flow.ts';
import { createCompanionRoutePack, type CompanionRouteDeps } from '../routes.ts';
import { openWorkspaceAccess } from '../workspace-access.ts';
import { seedDerivationSlot, seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';
import { loadStudioTestModules } from './modules.ts';

const id = (name: string) => factId(stableId('man-188-record-flow', name));
const scope = { learner: studioLearner };
const target = id('target');
const source = id('basis');
const turn = id('turn');
const child = id('child');
const childKey = id('child-key');
const childType = 'probe.auxiliary';
const rev = 1 as Revision;
const message = '只在双用途有效时显示的反馈';
const question = '固定讨论';
const storage = 'storage';
const teaching = 'teaching';
const both = [storage, teaching];
const clockSql = 'SELECT clock::text FROM learners WHERE id=$1';
const clockManifest = (gatherTick: string, learner = studioLearner) =>
  parseManifest({ version: 1, learner, purpose: storage, gatherTick, inputs: [] });

const workspacePgTest = (name: string, run: (db: Db) => Promise<void>) =>
  studioPgTest(name, async fixture => {
    const { rows: [row] } = await fixture.query<{ schema: string }>('SELECT current_schema() AS schema');
    const pool = new pg.Pool({ connectionString: process.env.MANGEKYO_TEST_DATABASE_URL, max: 2 });
    const db = createPgDb(pool, { schema: row!.schema });
    try {
      await run(db);
    } finally {
      await db.close();
    }
  });

function trace(value: unknown) {
  const output = process.env.MANGEKYO_RECORD_FLOW_PROOF_OUTPUT;
  if (output) appendFileSync(output, JSON.stringify(value) + '\n');
}

async function observeSql<T>(run: () => Promise<T>) {
  const intercept = vi.spyOn(pg.Client.prototype, 'query');
  try {
    const value = await run();
    const calls = intercept.mock.calls.flatMap(([sql, params]) =>
      typeof sql === 'string' && !/^(?:BEGIN|COMMIT|ROLLBACK|SET search_path)\b/.test(sql) ? [{ sql, params }] : [],
    );
    return { value, calls };
  } finally {
    intercept.mockRestore();
  }
}

async function seedFlow(db: Db, variant: {
  purpose?: string;
  grants?: readonly string[];
  mode?: 'following' | 'pinned';
  nested?: boolean;
  replaced?: boolean;
  revoke?: string;
} = {}) {
  const purpose = variant.purpose ?? teaching;
  const fact = { kind: 'fact', id: source, rev, mode: variant.mode ?? 'following', accessEpoch: '0' };
  const manifest = await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, target, 'activity.organizerNote', { title: '记录流', markdown: '固定输入' }, both);
    const grants = [...(variant.grants ?? both)];
    await seedStudioFact(tx, tick, source, 'activity.organizerNote', { title: '反馈依据', markdown: '固定输入' }, grants);
    await seedStudioFact(tx, tick, turn, 'activity.studyTurn', { answer: question, currentObject: { id: target } }, both);
    const head = { ...scope, version: 1, purpose, gatherTick: tick };
    if (variant.nested) {
      await seedDerivationSlot(tx, tick, {
        id: child, slotType: childType, slotKey: childKey, value: { marker: 'nested' }, manifest: { ...head, inputs: [fact] },
      });
    }
    const inputs = variant.nested ? [
      { kind: 'slot', slotType: childType, slotKey: childKey, derivationId: child, mode: 'following' },
    ] : [fact];
    const candidate = parseManifest({ ...head, inputs });
    await seedDerivationSlot(tx, tick, {
      id: id('feedback'), slotType: 'activity.teachingFeedback', slotKey: turn,
      value: { kind: 'value', value: { message } }, manifest: candidate,
    });
    return candidate;
  }));
  const revoked = variant.revoke;
  if (revoked) {
    await db.tx(scope, tx => tx.withLearnerWrite(tick => applyFactWrites(
      tx, tick, [{
        kind: 'set_purpose', id: source, expectedRev: rev, purpose: both.filter(value => value !== revoked), scopedPurpose: revoked,
      }],
      { actor: 'learner', purpose: storage, commandId: commandId(id('revoke')) }, () => ({}),
    )));
  }
  if (variant.replaced) {
    await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
      const replacement = id('new-child');
      await tx.insert('derivations', {
        learner_id: tx.learner, slot_type: childType, slot_key: childKey, scope_keys: '{}', id: replacement,
        deriver: 'd', value: '{}', lifecycle: 'effective', freshness: 'current', gather_tick: tick, effective_tick: tick,
        manifest: JSON.stringify({ ...manifest, gatherTick: tick, inputs: [fact] }),
      });
      await tx.query('UPDATE derivations SET lifecycle=$1 WHERE learner_id=$2 AND id=$3', ['superseded', tx.learner, child]);
      await tx.query('UPDATE slot_state SET current_id=$1 WHERE learner_id=$2 AND slot_type=$3 AND slot_key=$4',
        [replacement, tx.learner, childType, childKey]);
    }));
  }
  return manifest;
}

const workspaceFor = async (db: Db) => openWorkspaceAccess(db, ...await loadStudioTestModules('activity', 'content', 'capture', 'plan'));
const cases = [
  { name: 'same purpose', setup: { purpose: storage }, counts: [5, 5], clocks: [1, 1], verdicts: ['valid', 'valid'] },
  { name: 'both purposes', setup: {}, counts: [7, 6], clocks: [2, 1], verdicts: ['valid', 'valid'] },
  { name: 'only requester', setup: { grants: [storage] }, counts: [7, 6], clocks: [2, 1], verdicts: ['valid', 'invalid'] },
  { name: 'only producer', setup: { grants: [teaching] }, counts: [5, 5], clocks: [1, 1], verdicts: ['invalid', 'valid'] },
  { name: 'revoke requester', setup: { revoke: storage }, counts: [5, 5], clocks: [1, 1], verdicts: ['invalid', 'invalid'] },
  { name: 'revoke producer, following', setup: { revoke: teaching }, counts: [5, 5], clocks: [1, 1], verdicts: ['invalid', 'invalid'] },
  { name: 'revoke producer, pinned', setup: { revoke: teaching, mode: 'pinned' }, counts: [5, 5], clocks: [1, 1], verdicts: ['invalid', 'invalid'] },
  { name: 'nested', setup: { nested: true }, counts: [14, 11], clocks: [4, 1], verdicts: ['valid', 'valid'] },
  { name: 'following slot replaced', setup: { nested: true, replaced: true }, counts: [8, 7], clocks: [2, 1], verdicts: ['invalid', 'invalid'] },
] as const;

for (const { name, setup, counts, clocks, verdicts } of cases) {
  workspacePgTest('workspace flow: ' + name, async db => {
    const manifest = await seedFlow(db, setup);
    const workspace = await workspaceFor(db);
    const baseline = await observeSql(() => db.snapshot(scope, async tx => {
      const { snap } = await loadAuthorizedRecordFlowSnapshot(tx, { excludedIds: syntheticStudyRecords });
      return projectRecordFlow(target, snap);
    }));
    const actual = await observeSql(() => workspace.flow(target));
    const decisions = await db.snapshot(scope, async tx => [
      await revalidateManifest(tx, manifest, storage), await revalidateManifest(tx, manifest),
    ]);
    trace({ name, baseline, actual, decisions });
    expect(actual.value).toEqual(baseline.value);
    expect(decisions.map(verdict => verdict.kind)).toEqual(verdicts);
    expect(actual.value.discussions.map(discussion => discussion.excerpt)).toEqual([
      verdicts.every(verdict => verdict === 'valid') ? message : question,
    ]);
    expect([baseline.calls.length, actual.calls.length]).toEqual(counts);
    expect([baseline, actual].map(result => result.calls.filter(call => call.sql === clockSql).length)).toEqual(clocks);
    const withoutClock = (calls: typeof baseline.calls) => calls.filter(call => call.sql !== clockSql);
    expect(withoutClock(actual.calls)).toEqual(withoutClock(baseline.calls));
  });
}

workspacePgTest('manifest clock follows the PostgreSQL read-only snapshot across a concurrent commit', async db => {
  const future = clockManifest('1');
  const old = await observeSql(() => db.snapshot(scope, async tx => {
    const sql = "SELECT current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS mode";
    const settings = (await tx.query<{ isolation: string; mode: string }>(sql)).rows[0];
    const before = await revalidateSnapshotManifest(tx, future);
    const committedTick = await db.tx(scope, writer => writer.withLearnerWrite(async tick => tick));
    const after = await revalidateSnapshotManifest(tx, future);
    return { settings, before, committedTick, after };
  }));
  const fresh = await observeSql(() => db.snapshot(scope, tx => revalidateSnapshotManifest(tx, future)));
  trace({ name: 'concurrent commit', old, fresh });
  const ahead = { kind: 'invalid', reason: 'Gather tick is ahead of the learner clock' };
  expect(old.value).toEqual({ settings: { isolation: 'repeatable read', mode: 'on' }, before: ahead, committedTick: '1', after: ahead });
  expect(fresh.value).toEqual({ kind: 'valid', freshness: 'current' });
  expect(old.calls.filter(call => call.sql === clockSql)).toHaveLength(1);
  expect(fresh.calls.filter(call => call.sql === clockSql)).toHaveLength(1);
});

workspacePgTest('a bound write transaction and a locked snapshot read the clock for each manifest check', async db => {
  const future = clockManifest('1');
  const write = await observeSql(() => db.tx(scope, writer => withinLearnerTransaction(db, writer).snapshot(scope, async tx => {
    expect(tx).toBe(writer);
    const before = await revalidateSnapshotManifest(tx, future);
    const after = await writer.withLearnerWrite(() => revalidateSnapshotManifest(tx, future));
    return [before.kind, after.kind];
  })));
  const locked = await observeSql(() => db.snapshot(scope, async tx => {
    const mode = (await tx.query<{ mode: string }>("SELECT current_setting('transaction_read_only') AS mode")).rows[0];
    const before = await revalidateSnapshotManifest(tx, future);
    const after = await revalidateSnapshotManifest(tx, future);
    return { mode, verdicts: [before.kind, after.kind] };
  }, { lockLearner: true }));
  trace({ name: 'write and locked', write, locked });
  expect(write.value).toEqual(['invalid', 'valid']);
  expect(locked.value).toEqual({ mode: { mode: 'off' }, verdicts: ['valid', 'valid'] });
  expect(write.calls.filter(call => call.sql === clockSql)).toHaveLength(2);
  expect(locked.calls.filter(call => call.sql === clockSql)).toHaveLength(2);
});

workspacePgTest('manifest clock stays lazy when the learner does not match', async db => {
  const wrongLearner = clockManifest('0', learnerId(id('other-learner')));
  const result = await observeSql(() => db.snapshot(scope, tx => revalidateSnapshotManifest(tx, wrongLearner)));
  trace({ name: 'learner mismatch', result });
  expect(result.value).toEqual({ kind: 'invalid', reason: 'Manifest learner does not match transaction' });
  expect(result.calls).toEqual([]);
});

workspacePgTest('GET /api/workspace/records/:ulid/flow renders only currently authorized feedback', async db => {
  await seedFlow(db, { nested: true });
  const workspace = await workspaceFor(db);
  const routes: CompiledHttpRoute[] = [];
  const kit = createHttpRouteKit(routes, { readJson: async () => ({}), parseWatermark: () => '0' });
  createCompanionRoutePack({
    db, workspace, studio: {} as CompanionRouteDeps['studio'], memoryManagement: {} as CompanionRouteDeps['memoryManagement'],
    recall: {} as CompanionRouteDeps['recall'],
  })(kit as StudioRouteKit);
  const server = createLocalSpaHttpServer({
    port: 0, allowedHostsEnv: 'localhost', accessToken: '', webDistRoot: '.', spaPages: new Set(), spaPageRegex: /$^/,
    routes, makeError: requestError, isExpectedRequestError: error => isRequestError(error) ? error : undefined,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Loopback address missing');
    const endpoint = '/api/workspace/records/' + target + '/flow';
    const load = () => observeSql(() => new Promise<{ status: number | undefined; body: unknown }>((resolve, reject) => {
      get({ host: '127.0.0.1', port: address.port, path: endpoint, headers: { host: 'localhost' } }, async response => {
        try {
          const chunks = [];
          for await (const chunk of response) chunks.push(chunk);
          resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) });
        } catch (error) {
          reject(error);
        }
      }).on('error', reject);
    }));
    const before = await load();
    await db.tx(scope, tx => tx.withLearnerWrite(tick => applyFactWrites(
      tx, tick, [{ kind: 'set_purpose', id: source, expectedRev: rev, purpose: [storage], scopedPurpose: teaching }],
      { actor: 'learner', purpose: storage, commandId: commandId(id('http-revoke')) }, () => ({}),
    )));
    const after = await load();
    trace({ endpoint, before, after });
    expect(before.value).toMatchObject({
      status: 200, body: { identity: { id: target }, discussions: [{ excerpt: message }] },
    });
    expect(after.value).toMatchObject({
      status: 200, body: { identity: { id: target }, discussions: [{ excerpt: question }] },
    });
    expect(before.calls).toHaveLength(11);
    expect(after.calls).toHaveLength(6);
  } finally {
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
});
