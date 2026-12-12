import { expect, it, vi } from 'vitest';
import { parseManifest } from '@mangekyo/kernel/host-api';
import { readMistakeCrystals } from '@mangekyo/module-companion/views/mistake-crystal-read';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { mutateFactAccess, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { createLearnerContextAssembler } from '../learner-context.ts';
import { teachingMemoryBasis } from '../teaching-memory-basis.ts';

it('shares pinned reads across crystals but checks every recipient and rejects a regranted witness', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    const attempts = ['a', 'b', 'c'].map(key => stableId('attempt', key));
    const sourceRefs = attempts.map(id => ({ id, rev: 1, accessEpoch: '0', itemId: 'q' }));
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      for (const id of attempts) {
        await seedStudioFact(tx, tick, id, 'activity.workbookAttempt', { feedback: [{ questionId: 'q', result: 'incorrect' }] });
      }
      for (const key of ['first', 'second']) {
        await seedStudioFact(tx, tick, stableId('crystal', key), 'companion.mistakeCrystal', {
          conceptId: stableId('concept', key), patternKey: key, rule: key, sourceRefs,
        });
      }
    }));
    await host.snapshot(async tx => {
      const queries = vi.spyOn(tx, 'query');
      const checked: string[] = [];
      const result = await readMistakeCrystals(tx, fact => {
        if (fact.type === 'activity.workbookAttempt') checked.push(fact.ref.id);
        return true;
      });
      expect(result.crystals).toHaveLength(2);
      expect(checked).toEqual([...attempts, ...attempts]);
      expect(queries.mock.calls.filter(([, params]) => attempts.includes(String(params?.[1])))).toHaveLength(3);
    });
    const assemble = (check: (id: string) => boolean = () => true) => host.snapshot(async tx => {
      const queries = vi.spyOn(tx, 'query');
      const context = await createLearnerContextAssembler(tx).assemble({
        surface: 'copilot', privacyProfile: 'standard', purposeMask: ['teaching'], anchorIds: [stableId('crystal', 'first')],
        recipientCheck: async fact => check(fact.ref.id), now: '2026-12-07T10:00:00Z', timeZone: 'Asia/Shanghai',
      });
      expect(queries.mock.calls.filter(([, params]) => attempts.includes(String(params?.[1])))).toHaveLength(3);
      return context;
    });
    const context = await assemble();
    expect(context.blocks.find(b => b.id === 'B6')?.items).toHaveLength(2);
    expect(context.witnesses.filter(w => w.type === 'companion.mistakeCrystal')).toHaveLength(2);
    expect(context.witnesses.filter(w => w.type === 'activity.workbookAttempt')).toEqual(
      attempts.map(id => ({ id, rev: 1, epoch: '0', mode: 'pinned', type: 'activity.workbookAttempt' })),
    );
    let checks = 0;
    const partial = await assemble(id => id !== attempts[0] || ++checks === 2);
    expect(checks).toBe(2);
    const kept = partial.blocks.find(b => b.id === 'B6')?.items;
    expect(kept).toHaveLength(1);
    expect(partial.witnesses.map(w => w.id)).toEqual([...attempts, kept?.[0]?.factId]);
    const denied = await host.snapshot(tx => readMistakeCrystals(tx, fact => fact.ref.id !== attempts[0]));
    expect(denied.unsupported).toHaveLength(2);
    const read = () => host.snapshot(tx => readMistakeCrystals(tx, () => true));
    await mutateFactAccess(db, attempts[0]!, { purpose: ['storage'], bumpEpoch: true });
    expect((await read()).crystals).toHaveLength(0);
    const revoked = await assemble();
    expect(revoked.blocks.find(b => b.id === 'B6')).toBeUndefined();
    expect(revoked.witnesses).toEqual([]);
    await mutateFactAccess(db, attempts[0]!, { purpose: ['teaching'], bumpEpoch: true });
    expect((await read()).unsupported).toHaveLength(2);
    expect((await assemble()).witnesses).toEqual([]);
    const current = stableId('crystal', 'current');
    await host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, current, 'companion.mistakeCrystal', {
        conceptId: stableId('concept', 'current'), patternKey: 'current', rule: 'current',
        sourceRefs: sourceRefs.map(ref => ref.id === attempts[0] ? { ...ref, accessEpoch: '2' } : ref),
      }),
    ));
    const refreshed = await assemble();
    expect(refreshed.witnesses.map(w => w.id)).toEqual([...attempts, current]);
    expect(refreshed.witnesses[0]?.epoch).toBe('2');
  }, { postgres: false });
});

it('requires a common purpose and current source, and rechecks supersession outside the teaching manifest', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    const turn = stableId('claim', 'turn');
    const claim = stableId('claim', 'directive');
    const text = '先画图';
    const ref = { id: turn, rev: 1, accessEpoch: '0' };
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, turn, 'activity.studyTurn', {
        caseId: 'companion', memoryVersion: 1, workspaceRevision: '1', answer: text,
      });
      await seedStudioFact(tx, tick, claim, 'companion.claim', {
        version: 1, category: 'preference', action: 'remember', authority: 'directive', origin: 'turn', text,
        evidence_refs: [{ ...ref, start: 0, excerpt: text }], supersedes: null, scope: { kind: 'general' },
      }, ['teaching', 'background-research']);
    }));
    const manifest = (id: string) => parseManifest({
      version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: '1',
      inputs: [{ kind: 'fact', ...ref, id, mode: 'following' }],
    });
    const check = () => host.snapshot(tx => teachingMemoryBasis(tx, manifest(claim), 'other'));
    const assemble = (allow: boolean, researchOnly = false) => host.snapshot(tx => createLearnerContextAssembler(tx).assemble({
      surface: 'copilot', privacyProfile: 'standard',
      purposeMask: researchOnly ? ['background-research'] : ['background-research', 'teaching'],
      recipientCheck: async fact => allow || fact.ref.id !== turn, now: '2026-12-07T10:00:00Z', timeZone: 'Asia/Shanghai',
    }));
    expect((await assemble(true)).witnesses.map(w => w.id)).toEqual([turn, claim]);
    expect((await assemble(true, true)).witnesses).toEqual([]);
    expect((await assemble(false)).witnesses).toEqual([]);
    expect((await check())?.ids.has(claim)).toBe(true);
    await host.snapshot(async tx => {
      const queries = vi.spyOn(tx, 'query');
      expect((await teachingMemoryBasis(tx, manifest(turn), 'other'))?.ids.size).toBe(0);
      expect(queries.mock.calls.some(([, params]) => Array.isArray(params?.[1]) && params[1].includes('companion.claim'))).toBe(false);
    });
    await host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, stableId('claim', 'forget'), 'companion.claim', {
        version: 1, action: 'forget', origin: 'learner', supersedes: { ...ref, id: claim },
      }, ['storage']),
    ));
    expect(await check()).toBeUndefined();
    expect((await assemble(true)).witnesses).toEqual([]);
  }, { postgres: false });
});
