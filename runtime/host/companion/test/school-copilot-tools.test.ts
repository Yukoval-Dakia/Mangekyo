import { expect, it } from 'vitest';
import { createLearningTurnAdapter } from '../../../../executors/teaching/learning-tools.ts';
import { presentationTool } from '../../../../executors/teaching/workspace-tools.ts';
import { readFactCollection } from '../../../../kernel/src/commands/fact-collection.ts';
import { createCommandReadContext } from '../../../../kernel/src/host-api.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { planRule, planRuleType, type PlanRule } from '../../../../modules/plan/views/rules.ts';
import { extractTodaySignalsFromC5 } from '../../../../modules/plan/views/today-c5-signals.ts';
import { projectTodayCopilotExtras } from '../../../../modules/plan/views/today-extras.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { createLearnerContextAssembler } from '../../knowledge/learner-context.ts';
import { openLearningTools } from '../learning-tools.ts';
import { openWorkspaceTools } from '../workspace-agent.ts';
import { seedStudioFact } from './fixtures/studio-pg.ts';

function createTools(db: Parameters<typeof openLearningTools>[0]['db'], turn: string) {
  const authorize = async () => {};
  const workspace = {
    ...openWorkspaceTools({ db, turn, prior: [], maySend: () => true, authorize, track: () => {} }),
    presentationTool: presentationTool({}, ''),
  };
  return openLearningTools({
    db,
    turn,
    manageBeliefs: false,
    workspace,
    maySend: () => true,
    authorize,
    authorizeRemote: async () => true,
    track: () => {},
    trackRetention: () => {},
    readContext: async () => undefined,
    onDelivered: () => {},
    saveBelief: async () => '',
  });
}

async function readPlanRules(db: Parameters<typeof openLearningTools>[0]['db']): Promise<PlanRule[]> {
  return studioHost(db).snapshot(async tx => {
    const rules: PlanRule[] = [];
    for await (const fact of readFactCollection(tx, createCommandReadContext(tx, 'storage'), [planRuleType])) {
      rules.push(planRule(fact.value));
    }
    return rules;
  });
}

it('executes manage_activity reconcile_schoolwork and report_overload, persists plan.rule, and projects immediately to Today', async () => {
  await withLearnerDatabase(
    studioLearner,
    async db => {
      const turn = stableId('man46', 'school-copilot-turn');
      const day = '2026-12-07';
      await db.tx({ learner: studioLearner }, tx =>
        tx.withLearnerWrite(async tick => {
          await seedStudioFact(
            tx,
            tick,
            stableId('man46', 'crystal-auth'),
            'companion.mistakeCrystal',
            { rule: '导数单调性大卷讨论参数时要先核对定义域端点' },
            ['teaching', 'storage'],
          );
          await seedStudioFact(
            tx,
            tick,
            stableId('man46', 'crystal-private'),
            'companion.mistakeCrystal',
            { rule: '导数单调性大卷仅存不教秘密提示' },
            ['storage'],
          );
        }),
      );

      const learning = createLearningTurnAdapter(createTools(db, turn), 'test-model');
      expect((await learning.registry.findTools('manage_activity')).matchedNames).toEqual(['manage_activity']);
      expect((await learning.registry.findTools('校内作业核销')).matchedNames).toContain('manage_activity');
      expect((await learning.registry.findTools('过载缺课保护')).matchedNames).toContain('manage_activity');

      const invoke = async (args: Record<string, unknown>, step: number) =>
        JSON.parse((await learning.execute('manage_activity', args, step, Promise.resolve()))!.content);

      const hwRes = await invoke(
        {
          action: 'reconcile_schoolwork',
          topic: '导数单调性大卷',
          minutes: 30,
          stuckPrompt: '第三题参数分类卡住了',
          date: day,
          timeZone: 'Asia/Shanghai',
        },
        1,
      );
      expect(hwRes).toMatchObject({
        ok: true,
        data: {
          status: 'saved',
          rev: 1,
          topic: '导数单调性大卷',
          date: day,
          minutes: 30,
          writeOffSummary: expect.stringContaining('已核销今日校内作业「导数单调性大卷」（30 分钟）'),
          unstuckTrigger: {
            spoilerProtected: true,
            sentence: expect.stringContaining('先核对定义域端点'),
          },
        },
      });
      expect(hwRes.data.ruleId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
      expect(hwRes.data.undo_token).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
      expect(hwRes.data.unstuckTrigger.sentence).not.toContain('仅存不教秘密提示');

      const stormRes = await invoke(
        {
          action: 'report_overload',
          sentence: '昨天发烧缺课两天，今天三科月考卷子太多',
          date: day,
          timeZone: 'Asia/Shanghai',
        },
        2,
      );
      expect(stormRes).toMatchObject({
        ok: true,
        data: {
          status: 'saved',
          rev: 1,
          severity: 'missed_class',
          date: day,
          until: '2026-12-08',
          relievedExtraMinutes: true,
          summary: expect.stringContaining('已开启缺课补位保护'),
        },
      });
      expect(await invoke({ action: 'report_overload', sentence: '昨天发烧缺课两天，今天三科月考卷子太多', date: day, timeZone: 'Asia/Shanghai' }, 2)).toEqual(
        stormRes,
      );

      const rules = await readPlanRules(db);
      expect(rules).toHaveLength(2);
      expect(rules).toContainEqual({ kind: 'schoolwork', date: day, topic: '导数单调性大卷', minutes: 30 });
      expect(rules).toContainEqual({
        kind: 'storm',
        date: day,
        until: '2026-12-08',
        note: '昨天发烧缺课两天，今天三科月考卷子太多',
        severity: 'missed_class',
      });

      const c5Signals = await studioHost(db).snapshot(async tx =>
        extractTodaySignalsFromC5(
          await createLearnerContextAssembler(tx).assemble({
            surface: 'today',
            privacyProfile: 'standard',
            purposeMask: ['teaching'],
            recipientCheck: async () => true,
            now: `${day}T12:00:00.000Z`,
            timeZone: 'Asia/Shanghai',
          }),
        ),
      );
      const extras = projectTodayCopilotExtras({
        now: `${day}T12:00:00.000Z`,
        timeZone: 'Asia/Shanghai',
        day,
        rules,
        c5Signals,
        protectedItems: [],
        items: [],
      });
      expect(extras.homeworkTriage.activeSchoolwork).toEqual([{ topic: '导数单调性大卷', minutes: 30 }]);
      expect(extras.schoolStorm).toMatchObject({ kind: 'storm', severity: 'missed_class', date: day, until: '2026-12-08' });

      expect(await invoke({ action: 'reconcile_schoolwork', topic: '   ' }, 3)).toMatchObject({ ok: false, code: 'invalid_args' });
      expect(await invoke({ action: 'report_overload', sentence: '   ' }, 4)).toMatchObject({ ok: false, code: 'invalid_args' });
      expect(await invoke({ action: 'reconcile_schoolwork', topic: '数列', date: 'bad-date' }, 5)).toMatchObject({
        ok: false,
        code: 'invalid_args',
      });
      expect(await invoke({ action: 'unknown_action' }, 6)).toMatchObject({ ok: false, code: 'invalid_args' });
      expect(await readPlanRules(db)).toHaveLength(2);
    },
    { postgres: false },
  );
});
