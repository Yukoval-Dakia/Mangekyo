import { expect, it } from 'vitest';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { getSession } from '../sessions.ts';
import { seedStudioFact, seedStudioTurn } from './fixtures/studio-pg.ts';

it('MAN-313 只给可用于教学且版本匹配的交入记录补上原件标识', { timeout: 30_000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    const sessionId = stableId('material-session');
    const materialId = stableId('material');
    const doc = { id: stableId('intake-document', materialId), type: 'activity.intakeDocument', rev: 1, epoch: '0' };
    const previous = { ...doc, epoch: '1' };
    const legacy = { ...doc, type: 'capture.intakeDocument', id: stableId('legacy'), title: '旧标题' };
    const privateDoc = { ...doc, id: stableId('private') };
    await studioHost(db).tx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, materialId, 'activity.textMaterial', { title: '笔记', text: '内容' });
      await seedStudioFact(tx, tick, doc.id, doc.type, { materialId, title: '笔记' });
      await seedStudioFact(tx, tick, legacy.id, legacy.type, { materialId, title: '笔记' });
      await seedStudioFact(tx, tick, privateDoc.id, privateDoc.type, { materialId, title: '私密笔记' }, ['storage']);
      await seedStudioTurn(tx, tick, sessionId, stableId('material-reply'), { sessionId, parentId: null, answer: '讲讲这份笔记' }, {
        message: '好的', rationale: '', reads: [], evidenceIds: [], workspaceBasis: [doc, previous, legacy, privateDoc],
      });
    }));
    expect((await getSession(db, sessionId)).turns[0]?.workspaceBasis).toEqual([
      { ...doc, title: '笔记', materialId }, previous, { ...legacy, materialId }, privateDoc,
    ]);
  }, { postgres: false }));
