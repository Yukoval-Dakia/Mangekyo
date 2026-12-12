import { expect, it } from 'vitest';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import type { WorkspaceWitness } from '../../core/context.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { openWorkspaceTextbook } from '../textbook.ts';

it('save_page 优先核对来源与块锚点，固定引用按指定版本、裸 ID 按最后打开版本保存', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const turn = stableId('workspace-save');
    const id = stableId('save-page', turn, '1');
    const opened = new Map<string, WorkspaceWitness>();
    const save = openWorkspaceTextbook({
      db, turn, opened, basis: () => [], authorize: async () => {}, maySend: () => true,
      saved: (_receipt, witness) => { if (witness) opened.set(witness.id + ':' + witness.rev, witness); },
    });
    const ref = JSON.stringify({
      v: 1, fact: { id, rev: 1, type: 'content.textbookPage' }, anchor: { kind: 'block', blockId: 'intro' },
    });
    const patch = [{ op: 'replace_block', target: 'intro', content: '第二版' }];
    const wrongBlock = [{ ...patch[0], target: 'other' }];
    await expect(save({ title: '按版本保存', content: '第一版' }, 1)).resolves.toMatchObject({ status: 'saved', ref: id, rev: 1 });
    const missing = stableId('unopened');
    await expect(save({ ref, links: [missing], patch: wrongBlock }, 2)).resolves.toMatchObject({
      code: 'evidence_not_opened', field: 'links', next: { args: { refs: missing } },
    });
    await expect(save({ ref, patch: wrongBlock }, 2)).resolves.toMatchObject({ code: 'invalid_args', field: 'patch' });
    await expect(save({ ref, patch }, 2)).resolves.toMatchObject({ status: 'saved', rev: 2 });
    const edit = { expected_rev: 2, patch: [{ ...patch[0], content: '第三版' }] };
    await expect(save({ ref, ...edit }, 3)).resolves.toMatchObject({ code: 'version_conflict', field: 'expected_rev' });
    await expect(save({ ref: id, ...edit }, 3)).resolves.toMatchObject({ status: 'saved', rev: 3 });
    expect(opened.size).toBe(3);
  }, { postgres: false });
}, 20_000);
