import { expect, it } from 'vitest';
import { factWriter } from '../test/fact-writer.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../test/learner-database.ts';
import { factId, learnerId, type Revision } from './declarations/ids.ts';
import { withinLearnerTransaction } from './db/learner.ts';
import { stableId } from './declarations/random.ts';
import { readPendingEmbeddingRows } from './retrieval-store.ts';
import { ensureLearningRetrieval } from './retrieval-learning.ts';
import { applyKernelSchema } from './schema.ts';

const learner = learnerId(stableId('learning-upgrade'));
const material = factId(stableId('material')), intake = factId(stableId('intake-document', material));
const page = factId(stableId('page'));
const purpose = ['storage', 'teaching'];

it.skipIf(!testDatabaseUrl)('MAN-666 only the two row projectors opt out of JIT', () =>
  withLearnerDatabase(learner, async db => {
    await ensureLearningRetrieval(db);
    const scope = { learner, purpose: 'teaching' };
    await db.tx(scope, async tx => {
      await tx.query('SET LOCAL jit = on');
      // Observe the setting at each real index insert without relying on timings or the host's LLVM build.
      await tx.query("ALTER TABLE retrieval_index ADD COLUMN projected_jit text DEFAULT current_setting('jit')");
      await factWriter(withinLearnerTransaction(db, tx), scope)([
        { kind: 'create', id: page, factType: 'content.asset', data: { kind: 'concept', title: 'A' }, purpose },
        { kind: 'create', id: material, factType: 'activity.textMaterial', data: { text: 'B' }, purpose },
      ], 1);
      const { rows } = await tx.query(
        "SELECT projected_jit, current_setting('jit') AS caller_jit FROM retrieval_index WHERE learner_id=$1",
        [learner],
      );
      expect(rows).toEqual(Array(2).fill({ projected_jit: 'off', caller_jit: 'on' }));
    });
  }, { initialize: db => applyKernelSchema(db) }));

it.skipIf(!testDatabaseUrl)('MAN-284 / MAN-601 upgrades once and wakes only live retrieval dependencies', () =>
  withLearnerDatabase(learner, async db => {
    const write = factWriter(db, { learner, purpose: 'teaching' });
    await write([
      { kind: 'create', id: material, factType: 'activity.textMaterial', data: { title: '材料', text: '预览' }, purpose },
      { kind: 'create', id: intake, factType: 'activity.intakeDocument', purpose,
        data: { materialId: material, title: '原件', extraction: { status: 'ok', text: '识别结果' } } },
      { kind: 'create', id: page, factType: 'activity.workspaceEntry', data: { kind: 'page', body: '仅保存' } },
    ], 1);
    const pending = () => readPendingEmbeddingRows(db, learner, { model: 'test', dim: 512, limit: 10 });
    const versions = async () => (await pending()).map(({ factId, rev }) => [factId, rev]).sort();
    const setPurpose = (id: typeof page, rev: number, enabled: boolean, n: number) =>
      write([{ kind: 'set_purpose', id, expectedRev: rev as Revision, purpose: enabled ? purpose : ['storage'] }], n);
    expect(await pending()).toEqual([]);
    await Promise.all([ensureLearningRetrieval(db), ensureLearningRetrieval(db)]);
    expect(await versions()).toEqual([[material, 1], [intake, 1]].sort());
    await setPurpose(intake, 1, false, 2);
    expect(await pending()).toEqual([]);
    await setPurpose(intake, 2, true, 3);
    expect(await versions()).toEqual([[material, 1], [intake, 3]].sort());
    await write([{ kind: 'correct', id: material, expectedRev: 1 as Revision, data: { title: '修订', text: '新正文' } }], 4);
    expect(await pending()).toContainEqual({ factId: material, rev: 2, textToEmbed: '修订 新正文' });
    await write([{ kind: 'retract', id: material, expectedRev: 2 as Revision }], 5);
    expect(await pending()).toEqual([]);
    // MAN-601. The block-only link has no access dependency. Its downstream page does.
    const linked = factId(stableId('block')), leaf = factId(stableId('downstream'));
    const pinned = factId(stableId('frozen'));
    const addPage = (id: typeof page, data: object) => ({
      kind: 'create' as const, id, factType: 'activity.workspaceEntry', purpose,
      data: { kind: 'page', body: '正文', ...data },
    });
    await write([
      addPage(linked, { blocks: [{ body: { source: { fact: { id: page } } } }] }),
      addPage(leaf, { basis: [{ id: linked }] }),
      addPage(pinned, { basis: [{ id: page, rev: 1 }] }),
    ], 6);
    expect(await pending()).toEqual([]);
    await setPurpose(page, 1, true, 7);
    expect(await versions()).toEqual([[page, 2], [linked, 1], [leaf, 1]].sort());
    await setPurpose(page, 2, false, 8);
    expect(await pending()).toEqual([]);
  }, { initialize: db => applyKernelSchema(db) }));
