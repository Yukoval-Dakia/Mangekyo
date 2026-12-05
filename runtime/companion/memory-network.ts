import { factId, type Db, type Json, type ReadTransaction } from '../../kernel/src/host-api.ts';
import { readGoal } from '../../modules/activity/learning-overview.ts';
import { readMemoryNetworkView } from '../../modules/companion/memory-network.ts';
import type { MemoryOverviewResponse } from '../../modules/companion/memory-overview.ts';
import { memoryPreferenceWriteError, validateMemoryPreference } from '../../modules/companion/memory-preference-write.ts';
import { declarePreferenceCommand, retractPreferenceCommand, revisePreferenceCommand, setPreferencePurposesCommand } from '../../modules/learner/preference-values.ts';
import { describeBasisFact, projectLearnerModelFlowSignals, recordFlowStudyMarks, type FlowGraphSnapshot } from '../../modules/learner/record-flow.ts';
import { createStudioCommandHooks } from '../host-core/command-hooks.ts';
import { registerStudioService } from '../host-core/context.ts';
import { endpointCommand, endpointRequestId, openStudioEndpointHost, requestError } from '../host-core/endpoint-kit.ts';
import { stableId, studioModule } from '../host-core/identity.ts';

export function openMemoryNetwork(db: Db) {
  const host = openStudioEndpointHost(db);
  async function preferenceWrite(action: 'declare' | 'revise' | 'retract' | 'purposes', input: Record<string, unknown>) {
    const learner = await studioModule('learner');
    const handle = host.boundHandler([learner], createStudioCommandHooks());
    const request = endpointRequestId(input), id = action === 'declare' ? factId(stableId('learner-preference', request)) : factId(String(input.id));
    const body = action === 'declare'
      ? { id, teach: true, research: input.research !== false, data: { text: input.text ?? null, tags: [], scope: {} } }
      : action === 'revise' ? { id, expectedRev: input.expectedRev, preserveScope: true, data: { text: input.text ?? null, tags: [], scope: {} } }
      : action === 'purposes' ? { id, expectedRev: input.expectedRev, teaching: input.teaching === true, research: input.research === true }
      : { id, expectedRev: input.expectedRev };
    const type = action === 'declare' ? declarePreferenceCommand : action === 'revise' ? revisePreferenceCommand : action === 'purposes' ? setPreferencePurposesCommand : retractPreferenceCommand;
    const receipt = await handle(endpointCommand('storage', type, stableId('memory-preference-command', action, id, request), body as Json));
    return { ref: receipt.wrote[0] ?? { id, rev: 0 } };
  }
  return {
    async readNetwork({ tx, snap, mastery, weaknessConceptIds, overview, mayReadForTeaching }: {
      tx: ReadTransaction;
      snap: FlowGraphSnapshot;
      mastery: ReadonlyMap<string, { status: string; independentCount: number }>;
      weaknessConceptIds: readonly string[];
      overview: Pick<MemoryOverviewResponse, 'stickyDirectives' | 'hypotheses'>;
      mayReadForTeaching: (id: string) => Promise<boolean>;
    }) {
      const goal = await readGoal(tx, { callerPurpose: 'storage', maySend: () => true });
      return readMemoryNetworkView(tx, {
        goal,
        masteryEntries: [...mastery.entries()],
        weaknessConceptIds,
        directives: overview.stickyDirectives,
        hypotheses: overview.hypotheses,
        mayReadForTeaching,
        signalsFor: (focusIds, limit) => projectLearnerModelFlowSignals(focusIds, snap, limit),
        titleFor: id => describeBasisFact('content.asset', snap.factsById.get(id)?.data).title ?? '未命名知识点',
        revisionFor: id => snap.factsById.get(id)?.rev,
        marksFor: id => recordFlowStudyMarks(snap, id),
      });
    },
    async mutatePreference(action: 'declare' | 'revise' | 'retract' | 'purposes', input: Record<string, unknown>) {
      if (action !== 'purposes') validateMemoryPreference(action, input, requestError);
      return preferenceWrite(action, input).catch(error => { throw memoryPreferenceWriteError(error, requestError); });
    },
  };
}

registerStudioService('openMemoryNetwork', db => openMemoryNetwork(db));
