import type { PythonDeriverHost } from '../../executors/python-deriver/host.ts';
import { pythonAttemptsLimit } from '../../executors/teaching/agent-tools.ts';
import { snapshotFactReaders, type BusWitness, type FactId, type ReadTransaction } from '../../kernel/src/index.ts';
import { bindPulseReader, isTextbookPulseUnavailable, projectTextbookPulse, reopenPulseWitnesses } from '../../modules/activity/textbook-pulse-evidence.ts';
import { assetType } from '../../modules/content/asset.ts';
import { workspaceEntryType } from '../../modules/content/knowledge-edge.ts';
import { projectTextbookMastery, type TextbookMasteryScope } from '../../modules/learner/textbook-mastery.ts';
import { requireService, type StudioCrossDomainServices } from '../host-core/context.ts';
import { readCurrentQuestionVerification } from './iqdb-verification.ts';
import type { ExternalSourceCheck } from '../../kernel/src/host-api.ts';
import { checkStudioExternalFact } from '../host-core/external-source-host.ts';
import { resolveSource } from './source-read.ts';

type SnapshotReader = ReturnType<ReturnType<typeof snapshotFactReaders>>;
export type TextbookPulseHost = {
  readonly python: Pick<PythonDeriverHost, 'derive'>;
  readonly backtrace: (tx: ReadTransaction, read: { fact: SnapshotReader['fact'] }, facts: ReturnType<typeof snapshotFactReaders>) => Parameters<typeof projectTextbookPulse>[0]['backtrace'];
  readonly services?: StudioCrossDomainServices;
};

const teaching = 'teaching';

export async function textbookMasteryPulse(tx: ReadTransaction, check: ExternalSourceCheck, page: {
  id: string; rev: number; accessEpoch: string; purpose: readonly string[]; blocks: readonly { id: string }[]; archived?: boolean;
}, host: TextbookPulseHost) {
  const snapshot = snapshotFactReaders(tx);
  const own = (fact: { ref: { learner: string } }) => fact.ref.learner === tx.learner;
  const read = bindPulseReader(snapshot(teaching, own), async fact => { await checkStudioExternalFact(tx, fact, teaching, 'learner'); }) as SnapshotReader;
  const access = {
    learner: tx.learner, purpose: teaching, recipient: tx.learner, read,
    isUnavailable: isTextbookPulseUnavailable,
    preloadFollowingEdges: (ids: readonly FactId[]) => read.preloadFollowing(ids),
  };
  const reopen = (_scope: TextbookMasteryScope, refs: readonly BusWitness[]) => reopenPulseWitnesses(refs, async ref => {
    const fact = await read.reopen(ref);
    if (fact.type !== ref.type || fact.ref.rev !== ref.rev || fact.accessEpoch !== ref.accessEpoch) return;
    await checkStudioExternalFact(tx, fact, teaching, 'learner', async source => { await check(source); return fact; });
    return ref;
  });
  const studioWorkbookEvidence = requireService(host.services, 'studioWorkbookEvidence');
  type PulseArgs = Parameters<typeof projectTextbookPulse>[0];
  return projectTextbookPulse({
    tx, page,
    access: access as unknown as PulseArgs['access'],
    read: read as unknown as PulseArgs['read'],
    reopen: reopen as unknown as PulseArgs['reopen'],
    resolveLegacyQuestion: async pin => {
      const source = await resolveSource(tx, pin.id, { recipient: 'workspace', purpose: teaching, maySend: own });
      return source?.kind === 'question' && source.sourceRef.fact.id === pin.id && source.sourceRef.fact.rev === pin.rev;
    },
    slot: readCurrentQuestionVerification(tx),
    evidence: studioWorkbookEvidence(teaching, () => true, undefined, [workspaceEntryType, assetType]) as unknown as PulseArgs['evidence'],
    backtrace: host.backtrace(tx, { fact: read.fact }, snapshot),
    limit: pythonAttemptsLimit,
    derive: async (deriver, payload, refs) => {
      const result = await host.python.derive(deriver, payload);
      return result.kind === 'ok' && result.outcome.kind === 'value' && (await reopen({} as TextbookMasteryScope, refs)).length === refs.length ? result.outcome.value : null;
    },
    project: projectTextbookMastery as unknown as PulseArgs['project'],
  });
}
