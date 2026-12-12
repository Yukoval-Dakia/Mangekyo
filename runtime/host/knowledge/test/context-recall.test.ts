import { expect, it } from 'vitest';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { mutateFactAccess, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { createLearnerContextAssembler } from '../learner-context.ts';
import { openStudioRetrieval } from '../studio-retrieval.ts';

const now = '2026-12-07T23:59:59.999Z';
const id = (name: string) => stableId('context-recall', name);
const input = { surface: 'copilot', privacyProfile: 'standard', purposeMask: ['teaching'], now, timeZone: 'UTC' } as const;

it('requires the original access epoch for both a pinned playbook and a scoped memory', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    const ref = { id: id('attempt'), rev: 1, accessEpoch: '0' };
    const type = 'companion.memoryAssertion';
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, ref.id, 'activity.workbookAttempt', {});
      await seedStudioFact(tx, tick, id('playbook'), 'learner.playbook', {
        polarity: 'effective', governance: { learnerPin: true, ttlUntil: now }, action_how: ['先画图'], evidence_refs: [ref],
      });
      await seedStudioFact(tx, tick, id('memory'), type, {
        text: '容易漏端点', scope: { subject: '数学', conditions: [id('concept')] },
        links: [{ kind: 'concept', id: id('concept') }], evidence: [{ ...ref, direction: 'support', itemId: 'q1' }],
      });
    }));
    const recall = () => host.snapshot(async tx => {
      const row = { id: id('memory'), type, rev: 1, epoch: '0', concepts: [id('concept')], basis: [ref.id], examId: null };
      const ports = await openStudioRetrieval(tx, row.concepts, 'learner', new Date(now));
      const hit = await ports.openCandidate(row);
      const context = await createLearnerContextAssembler(tx).assemble({ ...input, recipientCheck: async () => true });
      return { hit, playbook: context.blocks.find(b => b.id === 'B5'), omissions: context.omissions };
    });
    const first = await recall();
    expect(first.hit?.witnesses.map(w => w.id)).toEqual([id('memory'), ref.id]);
    expect(first.hit?.point).toMatchObject({ topic: 'misconception', state: 'tentative' });
    expect(first.playbook?.items[0]).toMatchObject({ sourceLabel: '你的偏好', text: '先画图' });
    await mutateFactAccess(db, ref.id, { purpose: ['storage'], bumpEpoch: true });
    await mutateFactAccess(db, ref.id, { purpose: ['teaching'], bumpEpoch: true });
    const regranted = await recall();
    expect(regranted.hit).toBeUndefined();
    expect(regranted.playbook).toBeUndefined();
    expect(regranted.omissions).toContainEqual({ blockId: 'B5', cause: 'purpose_denied', count: 1 });
  }, { postgres: false });
});

it('counts denied anchors against the eight-match limit and preserves the exam and session time boundaries', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    const anchors = Array.from({ length: 9 }, (_, i) => id(String(i)));
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      for (const key of anchors) await seedStudioFact(tx, tick, key, 'content.asset', { title: key });
      await seedStudioFact(tx, tick, id('exam'), 'plan.rule', { kind: 'exam', date: '2026-12-21', text: '  ', rule: '考试' });
      await seedStudioFact(tx, tick, id('far'), 'plan.rule', { kind: 'exam', date: '2026-12-22', text: '过远' });
      await seedStudioFact(tx, tick, id('expired'), 'plan.rule', { kind: 'session', expiresAt: now, text: '过期' });
    }));
    const seen: string[] = [];
    const context = await host.snapshot(tx => createLearnerContextAssembler(tx).assemble({
      ...input, anchorIds: ['invalid', anchors[0]!, ...anchors],
      recipientCheck: async fact => {
        seen.push(fact.ref.id);
        return fact.type === 'plan.rule' || fact.ref.id === anchors[8];
      },
    }));
    expect(seen).toEqual([id('exam'), ...anchors.slice(0, 8)]);
    expect(context.blocks.find(b => b.id === 'B3')?.items.map(i => i.text)).toEqual(['考试']);
    expect(context.blocks.find(b => b.id === 'B4')).toBeUndefined();
  }, { postgres: false });
});
