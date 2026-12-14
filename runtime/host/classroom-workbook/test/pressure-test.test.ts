import { expect, it } from 'vitest';
import { listLiveFactRows } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { openPracticeAdmission } from '../sealed-practice.ts';
import { openTakeaway } from '../takeaway.ts';
import { openWorkbook } from '../workbook.ts';

it('MAN-121 封闭练习交付追问前只记一次一级受助，交卷后仍为受助作答', async () => {
  const cfg = openStudioTestConfig('pressure-', { MANGEKYO_LLM_API_KEY: '', MANGEKYO_LLM_BASE_URL: '' });
  try {
    await withLearnerDatabase(studioLearner, async db => {
      const activity = await studioModule('activity');
      const admission = openPracticeAdmission(db, await studioModule('content'), activity, createStudioCommandHooks());
      const { id } = await admission.admit({ requestId: 'pressure-practice', generate: true, operation: 'add' }, '0');
      const wb = openWorkbook(db, activity);
      const hints = openTakeaway(db, activity);
      const paper = await wb.get(id);
      const itemId = paper.questions[0]!.id;
      const selectedSpan = '将每一位分别相加即可得到结果';
      const base = { paperRev: paper.revision, itemId, level: 'hint_l1', companionPrompt: true };
      const input = { ...base, pressureTest: { selectedSpan, draftBody: selectedSpan } };
      const events = () => studioHost(db).snapshot(tx => listLiveFactRows(tx, {
        types: ['activity.helpExposure', 'activity.workbookAttempt'], purpose: 'storage',
      }));
      await expect(hints.recordHintExposure(id, base)).rejects.toMatchObject({ status: 409 });
      await expect(hints.recordHintExposure(id, { ...input, itemId: 'other' })).rejects.toMatchObject({ status: 409 });
      await expect(hints.recordHintExposure(id, { ...input, paperRev: 2 })).rejects.toMatchObject({ status: 409 });
      await expect(hints.recordHintExposure(id, { ...input, pressureTest: {} })).rejects.toMatchObject({ status: 400 });
      expect(await events()).toHaveLength(0);
      const receipt = await hints.recordHintExposure(id, input);
      expect(receipt).toMatchObject({ recorded: true, itemId, level: 'hint_l1', counterexampleQuestion: expect.stringMatching(/？$/u) });
      expect(receipt).not.toHaveProperty('text');
      expect(await hints.recordHintExposure(id, input)).toEqual(receipt);
      const rows = await events();
      expect(rows).toMatchObject([{ type: 'activity.helpExposure', data: {
        kind: 'displayed', mount: { activityId: id, issuance: { id, rev: 1 }, item: { itemId } }, step: { kind: 'hint_l1' },
      } }]);
      expect(JSON.stringify(rows)).not.toContain(selectedSpan);
      const submitted = await wb.submit(id, { requestId: 'pressure-submit', answers: { [itemId]: '1' } });
      await expect(hints.read(id, submitted.attempts[0]!.id, itemId)).resolves.toMatchObject({ helpLevel: 'hinted' });
    }, { postgres: false });
  } finally {
    cfg.close();
  }
}, 25_000);
