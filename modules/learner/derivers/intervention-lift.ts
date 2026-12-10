import { defineDeriver, type GatherContext } from '@mangekyo/kernel';
import { interventionLiftType, type InterventionLiftV2Input, type LiftInput, type WitnessRef } from '../views/intervention-lift.ts';
import { openWitness } from '../views/memory-evidence.ts';
import { openReflection, playbook, playbookType } from '../views/playbook.ts';

const LIFT_PURPOSE = 'background-research';

export default defineDeriver({
  name: 'learner/intervention-lift',
  version: '1',
  slot: interventionLiftType,
  async gather(ctx, run: InterventionLiftV2Input | ((ctx: GatherContext) => Promise<LiftInput | InterventionLiftV2Input>)) {
    const resolved = typeof run === 'function' ? await run(ctx) : run;
    const isV2 = 'episodes' in resolved;
    const { playbookId, version, strategyId } = resolved;
    const fact = await ctx.read.fact(playbookId, { mode: 'following' });
    if (fact.type !== playbookType) throw new Error('需要待核验的策略。');
    const proposal = playbook(fact.value, { allowStatus: true });
    if (proposal.version !== version || proposal.strategyId !== strategyId) {
      throw new Error('对账必须使用当前策略版本。');
    }
    await openReflection(ctx.read, proposal);

    const opened = new Map<string, Awaited<ReturnType<typeof openWitness>>>();
    const reopen = async (ref: WitnessRef | undefined, allowed?: readonly string[], errMsg = '对账见证类型不符。') => {
      if (!ref) return;
      const key = JSON.stringify([ref.id, ref.rev, ref.accessEpoch]);
      const witness = opened.get(key) ?? (await openWitness(ctx.read, ref, LIFT_PURPOSE));
      opened.set(key, witness);
      if (allowed && !allowed.includes(witness.type)) throw new Error(errMsg);
    };

    if (isV2) {
      if (resolved.polarity !== proposal.polarity) throw new Error('升降级对账必须使用当前极性。');
      for (const episode of resolved.episodes) {
        await reopen(episode.exposure, ['memory.memoryUtilization', 'activity.artifactAction', 'activity.organizerNote', 'activity.organizerSaveNote', 'study.turn']);
        for (const attempt of episode.attempts) {
          await reopen(attempt.submission, ['activity.workbookAttempt', 'activity.retentionPosttestSubmission', 'activity.workbookCorrection']);
        }
      }
      for (const pair of resolved.pairs) {
        await reopen(pair.intervention, ['memory.memoryUtilization', 'activity.artifactAction', 'activity.organizerNote', 'activity.retentionPosttest', 'study.turn']);
        await reopen(pair.baseline?.submission, ['activity.workbookAttempt', 'activity.retentionPosttestSubmission']);
        await reopen(pair.posttest?.submission, ['activity.workbookAttempt', 'activity.retentionPosttestSubmission']);
      }
      return { kind: 'input', data: resolved, effects: [] };
    }

    for (const pair of resolved.interventions) {
      if (pair.playbookId !== playbookId || pair.version !== version || pair.strategyId !== proposal.strategyId) {
        throw new Error('干预与策略版本不符。');
      }
      await reopen(pair.intervention);
      await reopen(pair.baseline?.submission, ['activity.workbookAttempt', 'activity.retentionPosttestSubmission'], '前后测需要正式交卷记录。');
      await reopen(pair.posttest?.submission, ['activity.workbookAttempt', 'activity.retentionPosttestSubmission'], '前后测需要正式交卷记录。');
    }
    return { kind: 'input', data: resolved, effects: [] };
  },
  derive(_input: LiftInput | InterventionLiftV2Input) {
    throw new Error('Lift 需要冻结输入和 Python 执行器。');
  },
});
