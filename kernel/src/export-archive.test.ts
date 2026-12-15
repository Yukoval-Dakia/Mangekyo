import { expect, it } from 'vitest';
import { withLearnerDatabase } from '../test/learner-database.ts';
import { listErasureRequestsRows } from './commands/fact-queries.ts';
import { learnerId } from './declarations/ids.ts';
import { exportLearnerArchive } from './export-archive.ts';

const learner = learnerId('01KFS4AAA00000000000000000');

it('exports active facts & derivations while excluding tombstones, ephemeral_24h, and erased values', { timeout: 20_000 }, () =>
  withLearnerDatabase(learner, async db => {
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      const f = (id: string, type: string, retracted_rev: number | null = null) =>
        ({ learner_id: learner, id, type, current_rev: 1, retracted_rev, purpose: ['storage'], created_tick: tick, changed_tick: tick });
      const r = (fact_id: string, data: unknown, kind = 'value') =>
        ({ learner_id: learner, fact_id, rev: 1, data: JSON.stringify(data), purpose: ['storage'], sticky: false, kind, author: 'learner', command_id: `c-${fact_id}`, tick });
      const d = (id: string, value: unknown, lifecycle: string, inputs: unknown[]) =>
        ({ learner_id: learner, id, slot_type: 's', slot_key: 'f-keep', deriver: 'plan/v1', scope_keys: '{}', value: value === null ? null : JSON.stringify(value), lifecycle, freshness: 'current', gather_tick: tick, effective_tick: lifecycle === 'effective' ? tick : null, manifest: JSON.stringify({ purpose: 'storage', inputs }) });
      await tx.insert('facts', [f('f-keep', 'study.note'), f('f-ephem', 'capture.intake'), f('f-retract', 'study.note', 1)]);
      await tx.insert('fact_revs', [r('f-keep', { text: 'kept' }), r('f-ephem', { purposePreset: 'ephemeral_24h', text: 'secret' }), r('f-retract', {}, 'retraction')]);
      await tx.insert('erasure_requests', { learner_id: learner, request_id: 'er-1', root_id: 'f-erased', expected_rev: 1, generation: '42' });
      await tx.insert('erasure_requests', { learner_id: learner, request_id: 'er-0', root_id: 'prior', expected_rev: 1, generation: '9' });
      expect((await listErasureRequestsRows(tx, { limit: 1 }))[0]?.generation).toBe('42');
      await tx.insert('tombstones', { learner_id: learner, id: 'f-erased', kind: 'fact', generation: '42' });
      await tx.insert('derivations', [d('d-ok', { ok: true }, 'effective', [{ id: 'f-keep' }]), d('d-null', null, 'stale', []), d('d-tomb', { leak: true }, 'superseded', [{ id: 'f-erased' }])]);
    }));
    const archive = await db.snapshot({ learner }, tx => exportLearnerArchive(tx, { learnerId: learner, exportedAt: '2026-12-02T00:00:00.000Z' }));
    expect(archive).toMatchObject({ deletionWatermark: '42', omissions: ['permanently_erased', 'ephemeral_24h'], summary: { factCount: 1, derivationCount: 1, omittedErasedCount: 1, omittedRetractedCount: 1 } });
    expect([archive.facts.map(x => x.id), archive.derivations.map(x => x.id)]).toEqual([['f-keep'], ['d-ok']]);
  }, { postgres: false }));
