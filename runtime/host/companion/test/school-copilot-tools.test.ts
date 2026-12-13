import { expect, it } from 'vitest';
import { createLearningTurnAdapter } from '../../../../executors/teaching/learning-tools.ts';
import { presentationTool } from '../../../../executors/teaching/workspace-tools.ts';
import { readFactCollection } from '../../../../kernel/src/commands/fact-collection.ts';
import { createCommandReadContext } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import rule from '@mangekyo/module-plan/facts/rule';
import { planRuleType, type PlanRule } from '@mangekyo/module-plan/views/rules';
import { extractTodaySignalsFromC5 } from '@mangekyo/module-plan/views/today-c5-signals';
import { projectTodayCopilotExtras } from '@mangekyo/module-plan/views/today-extras';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';
import { createLearnerContextAssembler } from '../../knowledge/learner-context.ts';
import { openLearningTools } from '../learning-tools.ts';
import { openWorkspaceTools } from '../workspace-agent.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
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
      rules.push(rule.schema.parse(fact.value));
    }
    return rules;
  });
}

it(
  'executes manage_activity reconcile_schoolwork and report_overload, persists plan.rule, and projects immediately to Today',
  { timeout: 20_000 },
  async () => {
  await withLearnerDatabase(
    studioLearner,
    async db => {
      const turn = stableId('man46', 'school-copilot-turn');
      const day = '2026-12-07';
      await db.tx({ learner: studioLearner }, tx =>
        tx.withLearnerWrite(async tick => {
          const attempts = ['first', 'second', 'third'].map(key => stableId('man46', 'attempt', key));
          const sourceRefs = attempts.map(id => ({ id, rev: 1, accessEpoch: '0', itemId: 'q' }));
          for (const id of attempts) {
            await seedStudioFact(tx, tick, id, 'activity.workbookAttempt', { feedback: [{ questionId: 'q', result: 'incorrect' }] });
          }
          const basis = { conceptId: stableId('man46', 'concept'), patternKey: 'domain', sourceRefs };
          await seedStudioFact(tx, tick, stableId('man46', 'crystal-auth'), 'companion.mistakeCrystal', {
            ...basis, rule: '导数单调性大卷讨论参数时要先核对定义域端点',
          }, ['teaching', 'storage']);
          await seedStudioFact(tx, tick, stableId('man46', 'crystal-private'), 'companion.mistakeCrystal', {
            ...basis, rule: '导数单调性大卷仅存不教秘密提示',
          }, ['storage']);
          await seedStudioFact(tx, tick, stableId('man46', 'crystal-unsupported'), 'companion.mistakeCrystal', {
            rule: '导数单调性大卷没有可核对来源的提示',
          }, ['teaching', 'storage']);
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
          writeOffSummary: expect.stringContaining('已记录今日校内作业「导数单调性大卷」（30 分钟）'),
          unstuckTrigger: {
            spoilerProtected: true,
            sentence: expect.stringContaining('先核对定义域端点'),
          },
        },
      });
      expect(hwRes.data.ruleId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
      expect(hwRes.data.undo_token).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
      expect(hwRes.data.unstuckTrigger.sentence).not.toContain('仅存不教秘密提示');

      const replay = await invoke({
        action: 'reconcile_schoolwork', topic: '导数单调性大卷', minutes: 30, stuckPrompt: '第三题参数分类卡住了',
        date: day, timeZone: 'Asia/Shanghai',
      }, 1);
      expect(replay.data.ruleId).toBe(hwRes.data.ruleId);
      expect(replay.data.rev).toBe(1);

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

      const audit = await db.query(
        `SELECT r.author, c.input->>'actor' AS actor, c.state FROM fact_revs r
         JOIN commands c ON c.learner_id = r.learner_id AND c.id = r.command_id
         WHERE r.learner_id = $1 AND c.id IN ($2,$3)`,
        [studioLearner, hwRes.data.undo_token, stormRes.data.undo_token],
      );
      expect(audit.rows).toEqual(Array(2).fill({ author: 'companion', actor: 'companion', state: 'done' }));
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
      expect(c5Signals.mistakeCrystals.map(item => item.rule)).toEqual(['导数单调性大卷讨论参数时要先核对定义域端点']);
      const extras = projectTodayCopilotExtras({
        now: `${day}T12:00:00.000Z`,
        timeZone: 'Asia/Shanghai',
        day,
        rules: [
          { id: stableId('earlier'), rev: 2, data: { kind: 'storm', date: day, until: day, severity: 'overload', note: '更早的一条保护' } },
          ...rules.map(data => ({ id: (data.kind === 'storm' ? stormRes : hwRes).data.ruleId, rev: 1, data })),
        ],
        c5Signals,
        protectedItems: [],
        items: [],
      });
      expect(extras.homeworkTriage.activeSchoolwork).toEqual([{ id: hwRes.data.ruleId, rev: 1, topic: '导数单调性大卷', minutes: 30 }]);
      expect(extras.schoolStorm).toMatchObject({ id: stormRes.data.ruleId, rev: 1,
        kind: 'storm', severity: 'missed_class', date: day, until: '2026-12-08' });

      expect(await invoke({ action: 'reconcile_schoolwork', topic: '   ' }, 3)).toMatchObject({ ok: false, code: 'invalid_args' });
      expect(await invoke({ action: 'report_overload', sentence: '   ' }, 4)).toMatchObject({ ok: false, code: 'invalid_args' });
      expect(await invoke({ action: 'reconcile_schoolwork', topic: '数列', date: 'bad-date' }, 5)).toMatchObject({
        ok: false,
        code: 'invalid_args',
      });
      expect(await invoke({ action: 'unknown_action' }, 6)).toMatchObject({ ok: false, code: 'invalid_args' });
      expect(await readPlanRules(db)).toHaveLength(2);
      const [activity, plan] = await loadStudioTestModules('activity', 'plan');
      const organizer = openOrganizer(db, activity, plan, undefined, undefined, undefined, () => day + 'T04:00:00.000Z');
      const today = () => organizer.today(new URLSearchParams({ timeZone: 'Asia/Shanghai' }));
      expect(await today()).toMatchObject({
        schoolStorm: { id: stormRes.data.ruleId, rev: 1 }, homeworkTriage: extras.homeworkTriage,
      });
      const { sendAs } = studioTestCommands(db, [activity, plan], 'school-guard', 'storage');
      const lock = { kind: 'lock', date: day, activityId: 'fixed' };
      const target = { id: stableId('rule', 'lock'), expectedRev: null, data: lock };
      await expect(sendAs('plan.recordSchoolRule', 'lock', target, 'companion')).rejects.toThrow('只能新增');
      await expect(sendAs('plan.saveRule', 'lock', target, 'companion')).resolves.toMatchObject({ state: 'proposed', wrote: [] });
      const goal = { id: stableId('rule', 'goal'), data: { text: '复习导数' } };
      await expect(sendAs('activity.setStudyGoal', 'goal', goal, 'companion')).resolves.toMatchObject({ state: 'proposed', wrote: [] });
      const edit = { id: stormRes.data.ruleId, expectedRev: 1, data: rules.find(r => r.kind === 'storm') };
      await expect(sendAs('plan.recordSchoolRule', 'edit', edit, 'companion')).rejects.toThrow('只能新增');
      await expect(sendAs('plan.recordSchoolRule', 'long', {
        ...target, data: { ...edit.data, until: '2027-01-01' },
      }, 'companion')).rejects.toThrow('最多覆盖三天');
      for (const { ruleId, rev } of [hwRes.data, stormRes.data]) {
        const undo = { id: ruleId, expectedRev: rev, data: null };
        await expect(sendAs('plan.saveRule', 'agent-' + ruleId, undo, 'companion')).resolves.toMatchObject({ state: 'proposed' });
        await organizer.rule({ requestId: 'undo-' + ruleId, ...undo }, '0');
      }
      expect(await readPlanRules(db)).toHaveLength(0);
      expect(await today()).toMatchObject({ schoolStorm: null, homeworkTriage: { activeSchoolwork: [] } });
    },
    { postgres: false },
  );
});
