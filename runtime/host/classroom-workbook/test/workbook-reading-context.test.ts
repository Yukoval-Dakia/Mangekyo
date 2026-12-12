import { expect, it } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel/host-api';
import { workspaceEntryType } from '@mangekyo/module-activity/views/workspace-entry-values';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { stableId, studioLearner, studioModule } from '../../core/identity.ts';
import { openWorkbook } from '../workbook.ts';

it('回溯帮助绑定本题与许可，打开后依据失效则拒绝登记展示', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const content = { id: factId(stableId('trace-question')), rev: 1 as Revision };
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, content.id, workspaceEntryType, {
        kind: 'question', title: '旧题', body: '1 + 1', answer: '2', tags: [], links: [], basis: [],
      }, ['storage', 'teaching'])));
    let available = true;
    const workbook = openWorkbook(db, await studioModule('activity'), {
      context: { backtrace: () => async () => available ? [{ text: '先回看旧题', content, witnesses: [] }] : null },
    });
    const { id } = await workbook.save({
      requestId: 'trace-mount', title: '回溯测试',
      questions: ['q1', 'q2'].map(itemId => ({
        id: itemId, kind: 'exact', prompt: '1 + 1', answers: ['2'], sourceQuestionRef: content,
      })),
    });
    const signal = new AbortController().signal;
    const { items } = await workbook.readingLabels(id, new URLSearchParams({ paperRev: '1' }), signal);
    const ref = items[0]!.readingContext[0]!.ref;
    const permit = await workbook.recordPresentation(id, {
      kind: 'question', paper: { id, rev: 1 }, items: ['q1', 'q2'], phase: 'permit',
    });
    const target = { paperRev: 1, itemId: 'q1', ref };
    const open = { ...target, ...permit, phase: 'opened' };
    await expect(workbook.readingContext(id, { ...open, itemId: 'q2' }, signal)).rejects.toMatchObject({ status: 403 });
    const opened = await workbook.readingContext(id, open, signal);
    expect(opened).toMatchObject({ kind: 'backtrace', text: '先回看旧题' });
    if (!('displayRef' in opened)) throw new Error('未返回展示许可');
    const display = { ...target, phase: 'displayed', displayRef: opened.displayRef };
    available = false;
    await expect(workbook.readingContext(id, display, signal)).rejects.toMatchObject({ status: 403 });
    available = true;
    await expect(workbook.readingContext(id, display, signal)).resolves.toEqual({ recorded: true });
  }, { postgres: false });
}, 25_000);
