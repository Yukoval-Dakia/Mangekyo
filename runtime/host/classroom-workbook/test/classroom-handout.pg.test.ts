import { expect, it } from 'vitest';
import { factId } from '../../../../kernel/src/host-api.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { workbookAttemptType } from '../../../../modules/activity/views/workbook-values.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { openTextbook } from '../../knowledge/textbook.ts';
import { executeEditHandoutBlocksTool, openClassrooms } from '../classroom.ts';

const sampleArtifactView = {
  version: 2,
  id: 'optics_cls_1',
  revision: 'r1',
  title: '全反射光路实验',
  fallback: '入射角超过临界角时折射光消失，发生全反射。',
  sections: [{ id: 's1', title: '光路', layout: 'stack', nodes: [{ kind: 'text', id: 'n1', text: '拖动入射角观察。' }] }],
};

it('runs Classroom 2.0 end-to-end: background prep, AI handout patch, freeze guard, in-place submit, bridge state, textbook distill & archive', async () => {
  await withLearnerDatabase(
    studioLearner,
    async db => {
      const [activity, content] = await Promise.all([studioModule('activity'), studioModule('content')]);
      const hooks = createStudioCommandHooks();
      const rooms = openClassrooms(db, activity, hooks);
      const textbook = openTextbook(db, content, hooks);

      // 1. Background classroom_prep builds ready Classroom 2.0 with explanation + question + GenUI 2.0 artifact
      const prepped = await rooms.prepInBackground({
        requestId: 'prep-cls-e2e-001',
        topic: '光的全反射与临界角',
        minutes: 20,
        jobId: 'job-prep-001',
        blocks: [
          { id: 'b1', kind: 'explanation', title: '直觉画面', markdown: '光从光密介质射向光疏介质时折射角大于入射角。' },
          { id: 'b2', kind: 'question', title: '临界角计算', snapshot: { prompt: 'n=2 时 sin C 等于多少？', kind: 'short-answer' }, gradingKey: { expected: '0.5', explanation: 'sin C = 1/n = 0.5。' } },
          { id: 'b3', kind: 'artifact', title: '全反射交互图', view: sampleArtifactView },
        ],
      });
      expect(prepped.version).toBe(2);
      expect(prepped.handout?.preparedByJobId).toBe('job-prep-001');
      expect(prepped.handout?.blocks).toHaveLength(3);
      expect((await rooms.listActive()).items.some(i => i.id === prepped.id && i.handoutReady === true)).toBe(true);

      // 2. Right-pane AI tool edit_handout_blocks mutates unpresented blocks and refuses frozen presented block
      const aiOk = JSON.parse(await executeEditHandoutBlocksTool(db, prepped.sessionId, {
        summary: '补充常见反例',
        operations: [{ op: 'insert', afterBlockId: 'b3', block: { id: 'b4', kind: 'explanation', title: '常见反例', markdown: '光疏到光密不会发生全反射。' } }],
      })) as { ok: boolean; changedBlockIds?: string[] };
      expect(aiOk).toMatchObject({ ok: true, changedBlockIds: ['b4'] });

      const aiBlocked = JSON.parse(await executeEditHandoutBlocksTool(db, prepped.sessionId, {
        operations: [{ op: 'delete', targetBlockId: 'b1' }],
      })) as { ok: boolean; error?: string };
      expect(aiBlocked.ok).toBe(false);
      expect(aiBlocked.error).toContain('冻结');

      // Malformed patch op returns HTTP 400 (never HTTP 500 TypeError)
      await expect(rooms.patchHandout(factId(prepped.id), { requestId: 'bad-patch-0001', operations: [{ op: 'insert' }] }))
        .rejects.toMatchObject({ status: 400 });

      // 3. In-place question submit writes formal activity.workbookAttempt fact & freezes block
      const submitted = await rooms.submitBlock(factId(prepped.id), 'b2', { requestId: 'sub-b2-0001', answer: '0.5' });
      const qBlock = submitted.classroom.handout?.blocks.find(b => b.id === 'b2');
      expect(qBlock?.status).toBe('answered');
      expect(qBlock?.kind === 'question' ? qBlock.answerState?.result : null).toBe('correct');
      const storedAttempt = await studioHost(db).snapshot(tx =>
        tx.query<{ type: string }>('SELECT type FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, submitted.submissionId]),
      );
      expect(storedAttempt.rows[0]?.type).toBe(workbookAttemptType);

      // 4. Persist MangekyoBridge state on GenUI 2.0 artifact block
      const withState = await rooms.updateBlockState(factId(prepped.id), 'b3', { requestId: 'state-b3-0001', patch: { theta: 30, revealed: true } });
      const artBlock = withState.handout?.blocks.find(b => b.id === 'b3');
      expect(artBlock?.kind === 'artifact' ? artBlock.bridgeState : null).toEqual({ theta: 30, revealed: true });

      // 5. 1-click distill GenUI 2.0 artifact block into Personal Textbook (kind: 'interaction')
      const distilled = await rooms.distillBlock(factId(prepped.id), 'b3', { requestId: 'distill-b3-0001' }, textbook);
      expect(distilled.href).toContain('/textbooks/page#textbook=');
      const tbPage = await textbook.get({ learner: studioLearner, id: distilled.pageId, purpose: 'storage' });
      expect(tbPage.kind === 'textbook' && tbPage.blocks[0]?.body.kind).toBe('interaction');

      // 6. Archive directly from active (no forced extra probes) -> strictly freezes replay
      const latest = await rooms.get(factId(prepped.id));
      const archived = await rooms.mutate(factId(prepped.id), 'archive', { requestId: 'arch-0001', expectedRev: latest.rev });
      expect(archived.status).toBe('archived');
      expect(archived.handout?.archivedSnapshot).toBeDefined();
      await expect(rooms.updateBlockState(factId(prepped.id), 'b3', { requestId: 'state-after-arch', patch: { theta: 60 } }))
        .rejects.toMatchObject({ status: 409 });
    },
    { postgres: Boolean(testDatabaseUrl) },
  );
}, 30_000);
