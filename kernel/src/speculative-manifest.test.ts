import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import { createPgliteDb } from './db/pglite.ts';
import { factId, learnerId, type Tick } from './declarations/ids.ts';
import { stableId } from './declarations/random.ts';
import type { Manifest } from './derivations/manifest.ts';
import { applyKernelSchema } from './schema.ts';
import {
  captureSpeculativeManifest,
  computeBasisDigest,
  revalidateSpeculativeManifest,
} from './speculative-manifest.ts';

describe('speculative-manifest', () => {
  it('computes order-independent deterministic 64-hex basis digests', () => {
    const learner = learnerId(stableId('learner-spec-1'));
    const a = { kind: 'fact' as const, id: factId(stableId('fact-a')), rev: 1, accessEpoch: '0' as Tick, mode: 'following' as const };
    const b = { kind: 'fact' as const, id: factId(stableId('fact-b')), rev: 2, accessEpoch: '0' as Tick, mode: 'pinned' as const };
    const m1: Manifest = { version: 1, learner, purpose: 'research', gatherTick: '5' as Tick, inputs: [a, b] };
    const m2: Manifest = { version: 1, learner, purpose: 'research', gatherTick: '5' as Tick, inputs: [b, a] };

    const d1 = computeBasisDigest(m1);
    expect(d1).toMatch(/^[0-9a-f]{64}$/);
    expect(d1).toBe(computeBasisDigest(m2));
    expect(computeBasisDigest([a, b])).toBe(computeBasisDigest([b, a]));
  });

  it('validates fresh manifests and fails closed on digest mismatch, watermark advance, or stale following fact', async () => {
    const db = createPgliteDb(new PGlite());
    const learner = learnerId(stableId('learner-spec-2'));
    const fid = factId(stableId('fact-spec-1'));
    try {
      await applyKernelSchema(db);
      await db.query('INSERT INTO learners (id) VALUES ($1)', [learner]);
      const gatherTick = await db.tx({ learner }, tx => tx.withLearnerWrite(async t => {
        await tx.insert('facts', {
          learner_id: learner, id: fid, type: 'activity.note', current_rev: 1,
          access_epoch: 0, purpose: ['research'], sticky: false, created_tick: t, changed_tick: t,
        });
        await tx.insert('fact_revs', {
          learner_id: learner, fact_id: fid, rev: 1, data: JSON.stringify({ text: 'v1' }),
          purpose: ['research'], sticky: false, kind: 'value', author: 'learner', command_id: 'cmd-1', tick: t,
        });
        return t;
      }));

      const manifest: Manifest = {
        version: 1,
        learner,
        purpose: 'research',
        gatherTick,
        inputs: [{ kind: 'fact', id: fid, rev: 1, accessEpoch: '0' as Tick, mode: 'following' }],
      };

      const captured = await db.snapshot({ learner }, tx => captureSpeculativeManifest(tx, manifest));
      expect(captured.deletionWatermark).toBe('0');

      // 1. Valid path
      const ok = await db.snapshot({ learner }, tx => revalidateSpeculativeManifest(tx, captured, { requireCurrent: true }));
      expect(ok).toEqual({ valid: true, freshness: 'current', basisDigest: captured.basisDigest, deletionWatermark: '0' });

      // 2. Digest mismatch fails closed
      const badDigest = await db.snapshot({ learner }, tx =>
        revalidateSpeculativeManifest(tx, { ...captured, basisDigest: '0'.repeat(64) }),
      );
      expect(badDigest).toMatchObject({ valid: false, reason: 'digest_mismatch' });

      // 3. Fact update invalidates following manifest
      await db.tx({ learner }, tx => tx.withLearnerWrite(async t => {
        await tx.query('UPDATE facts SET current_rev = 2, changed_tick = $3 WHERE learner_id = $1 AND id = $2', [learner, fid, t]);
        await tx.insert('fact_revs', {
          learner_id: learner, fact_id: fid, rev: 2, data: JSON.stringify({ text: 'v2' }),
          purpose: ['research'], sticky: false, kind: 'value', author: 'learner', command_id: 'cmd-2', tick: t,
        });
      }));
      const stale = await db.snapshot({ learner }, tx => revalidateSpeculativeManifest(tx, captured));
      expect(stale).toMatchObject({ valid: false, reason: 'manifest_invalid' });

      // 4. Deletion watermark advance fails closed immediately (0 resurrection)
      await db.tx({ learner }, tx => tx.withLearnerWrite(async t => {
        await tx.insert('erasure_requests', {
          learner_id: learner, request_id: 'erase-req-1', root_id: 'erase-root-1', expected_rev: 1, generation: t,
        });
      }));
      const erased = await db.snapshot({ learner }, tx => revalidateSpeculativeManifest(tx, captured));
      expect(erased).toMatchObject({ valid: false, reason: 'watermark_advanced' });
    } finally {
      await db.close();
    }
  });
});
