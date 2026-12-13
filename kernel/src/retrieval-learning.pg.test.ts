import { expect, it } from 'vitest';
import { factWriter } from '../test/fact-writer.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../test/learner-database.ts';
import { factId, learnerId, type Revision } from './declarations/ids.ts';
import { stableId } from './declarations/random.ts';
import { readPendingEmbeddingRows } from './retrieval-store.ts';
import { ensureLearningRetrieval } from './retrieval-learning.ts';
import { applyKernelSchema } from './schema.ts';

const learner = learnerId(stableId('learning-upgrade'));
const material = factId(stableId('material')), intake = factId(stableId('intake-document', material));
const page = factId(stableId('page'));
const purpose = ['storage', 'teaching'];

it.skipIf(!testDatabaseUrl)('MAN-284 upgrades v24 functions and historical sources once, then follows new revisions', () =>
  withLearnerDatabase(learner, async db => {
    const write = factWriter(db, { learner, purpose: 'teaching' });
    await write([
      { kind: 'create', id: material, factType: 'activity.textMaterial', data: { title: '材料', text: '预览' }, purpose },
      { kind: 'create', id: intake, factType: 'activity.intakeDocument', purpose,
        data: { materialId: material, title: '原件', extraction: { status: 'ok', text: '识别结果' } } },
      { kind: 'create', id: page, factType: 'activity.workspaceEntry', data: { kind: 'page', body: '仅保存' } },
    ], 1);
    const pending = () => readPendingEmbeddingRows(db, learner, { model: 'test', dim: 512, limit: 10 });
    expect(await pending()).toEqual([]);
    await Promise.all([ensureLearningRetrieval(db), ensureLearningRetrieval(db)]);
    expect((await pending()).map(row => row.factId).sort()).toEqual([material, intake].sort());
    await write([{ kind: 'set_purpose', id: intake, expectedRev: 1 as Revision, purpose: ['storage'] }], 2);
    expect(await pending()).toEqual([]);
    await write([{ kind: 'set_purpose', id: intake, expectedRev: 2 as Revision, purpose }], 3);
    expect(await pending()).toHaveLength(2);
    await write([{ kind: 'correct', id: material, expectedRev: 1 as Revision, data: { title: '修订', text: '新正文' } }], 4);
    expect(await pending()).toContainEqual({ factId: material, rev: 2, textToEmbed: '修订 新正文' });
    await write([{ kind: 'retract', id: material, expectedRev: 2 as Revision }], 5);
    expect(await pending()).toEqual([]);
  }, { initialize: db => applyKernelSchema(db) }));
