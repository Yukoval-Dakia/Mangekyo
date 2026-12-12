import { expect, it } from 'vitest';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { ridingPaper } from '@mangekyo/module-activity/views/practice-values';
import { mutateFactAccess } from '../../companion/test/fixtures/studio-pg.ts';
import { studioLearner, studioModule } from '../../core/identity.ts';
import { openPractice } from '../routes.ts';

it('MAN-91 重放选回原答，重复请求不新增记录，撤权后重放不可读', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const practice = openPractice(db, await studioModule('activity'));
    const answers = { moving: 18, elapsed: null, target: 15 };
    const input = { version: ridingPaper.version, requestId: 'practice-first', answers };
    const first = (await practice.submit(input)).submission!;
    const changed = { ...input, answers: { ...answers, moving: 10 } };
    const second = (await practice.submit({ ...changed, requestId: 'practice-second' })).submission!;
    expect(await practice.submit(input)).toEqual({ paper: ridingPaper, submission: first, history: [first, second] });
    await expect(practice.submit(changed)).rejects.toMatchObject({ status: 409 });
    await expect(practice.submit({ ...input, version: 'obsolete' })).rejects.toMatchObject({ status: 409 });
    await expect(practice.submit({ ...input, requestId: 'new-invalid', version: 'obsolete' })).rejects.toMatchObject({ status: 400 });
    await mutateFactAccess(db, first.id, { purpose: ['storage'], bumpEpoch: true });
    await expect(practice.submit(input)).rejects.toMatchObject({ status: 403 });
    expect(await practice.read()).toEqual({ paper: ridingPaper, submission: second, history: [second] });
  }, { postgres: false });
}, 15_000);
