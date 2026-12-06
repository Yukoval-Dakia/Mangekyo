import {
  isFactUnavailable, listFactIds, readAvailable, type Db, type FactId, type FactReadOptions,
  type FactSnapshot, type Json, type ReadContext, type ReadTransaction,
} from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { openWitness } from '../../modules/learner/memory-evidence.ts';
import { governPlaybookCommand, openReflection, playbook, playbookType, playbookValidUntil, retirePlaybookCommand, statusFromLift } from '../../modules/learner/playbook.ts';
import { createStudioCommandHooks } from '../host-core/command-hooks.ts';
import { createExternalSourceGuard } from '../host-core/context.ts';
import { clientRequest, requestError } from '../host-core/endpoint-kit.ts';
import { studioHost, studioLearner } from '../host-core/identity.ts';
import { readPlaybookEvidence } from '../knowledge/playbook-recall.ts';

const purpose = 'background-research';
export const listPlaybookIds = (tx: ReadTransaction, limit = 100) => listFactIds(tx, { types: [playbookType], order: 'changed_desc', limit });

export function openPlaybookEffectiveness(db: Db, learner: LoadedModule) {
  const host = studioHost(db);
  const command = host.boundHandler([learner], createStudioCommandHooks());
  return {
    read: () => {
      const guard = createExternalSourceGuard(db);
      return guard.readScope(studioLearner, { readOnly: true }).read(async (tx, check) => {
        const first = host.read(tx, 'storage');
        const authorized: ReadContext = {
          ...first,
          fact: async <Value = Json>(id: FactId, options: FactReadOptions) =>
            await guard.verifyFact(tx, await first.fact(id, options), purpose, check, false, 'learner') as FactSnapshot<Value>,
        };
        const entries = [];
        const now = Date.now();
        for (const id of await listPlaybookIds(tx)) {
          const current = await readAvailable(() => first.fact(id, { mode: 'following' }));
          if (!current) continue;
          const entry = playbook(current.value, { allowStatus: true });
          const expiry = playbookValidUntil(entry);
          if (expiry && Date.parse(expiry) <= now) continue;
          let evidence;
          try {
            await openReflection(authorized, entry);
            evidence = await readPlaybookEvidence(tx, current);
            if (evidence) await Promise.all(evidence.verificationRefs.map(ref => openWitness(authorized, ref, purpose)));
          } catch (error) {
            if (!isFactUnavailable(error) && guard.isUncheckedError(error)) throw error;
            continue;
          }
          entries.push({
            id, rev: current.ref.rev, version: entry.version, strategyId: entry.strategyId, category: entry.category,
            polarity: entry.polarity, status: entry.status === 'disputed' ? 'disputed' : statusFromLift(entry.polarity, evidence?.summary.verdict),
            triggerWhen: entry.trigger_when, actionHow: entry.action_how, counterexamples: entry.counterexamples,
            governance: entry.governance, origin: entry.dedup_meta.origin, evidence: evidence ?? null,
          });
        }
        return { entries };
      });
    },
    write(input: Record<string, unknown>, deletionWatermark: string) {
      if (typeof input.id !== 'string') throw requestError(400, '经验标识无效。');
      return command({
        actor: 'learner', purpose: 'storage', deletionWatermark, requestId: clientRequest(input.requestId),
        type: input.action === 'delete' ? retirePlaybookCommand : governPlaybookCommand,
        input: { id: input.id, expectedRev: input.expectedRev ?? null, ...(input.action !== 'delete' ? { action: input } : {}) } as Json,
      });
    },
  };
}
