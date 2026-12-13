// V1 compatibility projection deriver. Re-derives the legacy verification
// status shape from the playbook fact plus the v2 (or legacy-seeded) lift
// outcome. The raw-evidence-only reflection guard (anti-echo-chamber) is
// inherited from playbook.ts unchanged.
import { defineDeriver, factId, isRecord, type FactId, type Revision } from '@mangekyo/kernel';
import { openWitness } from '../views/memory-evidence.ts';
import { openReflection, playbook, playbookType, readPlaybookLift, retirePlaybookCommand,
  understandingStatusType, verifiedStatus, type PlaybookStatus } from '../views/playbook.ts';

function playbookGardeningProposal(id: FactId, expectedRev: Revision, status: PlaybookStatus) {
  if (status.status !== 'demoted' || status.liftId === null) return null;
  return {
    light: 'yellow' as const,
    dedupKey: `retire-playbook/${id}/${expectedRev}/${status.liftId}`,
    command: { type: retirePlaybookCommand, input: { id, expectedRev, version: status.version, liftId: status.liftId } },
  };
}

export default defineDeriver({
  name: 'learner/understanding-status', version: '2', slot: understandingStatusType,
  async gather(ctx, key: {playbookId: string; at?: string}) {
    const id = factId(key.playbookId);
    const fact = await ctx.read.fact(id, {mode: 'following'});
    if (fact.type !== playbookType) throw new Error('需要待核验的策略。');
    const proposal = playbook(fact.value, { allowStatus: true });
    const {process} = await openReflection(ctx.read, proposal);
    const lift = await readPlaybookLift(ctx.read, ctx.learner, id, proposal);
    const status = verifiedStatus(id, proposal, lift, key.at);
    const isV2 = lift.outcome.kind === 'value' && isRecord(lift.outcome.value) && isRecord(lift.outcome.value.summary);
    for (const ref of status.verificationRefs) await openWitness(ctx.read, ref, isV2 ? 'teaching' : 'background-research');
    return {kind: 'input', data: {...status, ...(process ? {process} : {}),
      gardeningProposal: playbookGardeningProposal(id, fact.ref.rev, status)}, effects: []};
  },
  derive(status) { return {kind: 'value', value: status}; },
});
