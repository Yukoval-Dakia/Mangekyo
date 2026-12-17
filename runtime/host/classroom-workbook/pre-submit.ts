import * as k from '@mangekyo/kernel/host-api';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { busWitnessOf, openFrozenPreSubmitPaper, type PreSubmitRevisionCheck } from '@mangekyo/module-activity/views/pre-submit-revision';
import * as wb from '@mangekyo/module-activity/views/workbook-values';
import * as hc from '../core/index.ts';
import { tracePitfalls } from '../knowledge/process-trace.ts';
import { openKnowledgeEdge, type WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { studioWorkbookEvidence } from '../knowledge/posttest-reads.ts';
import { openFact } from './shared.ts';
import { selectAuthorizedPreSubmitItems } from '@mangekyo/module-learner/views/diagnosis-slice';
import {
  projectPreSubmitPitfalls, type PreSubmitPitfall, type PreSubmitPitfallRead,
} from '@mangekyo/module-learner/views/pre-submit-pitfalls';
import {
  buildPreSubmitPitfallRule, type PitfallRule, type WorkbookPreSubmitAuthority, type WorkbookPreSubmitReadOptions,
} from '../knowledge/workbook-pre-submit.ts';

export async function readWorkbookPreSubmitPitfalls(
  tx: k.ReadTransaction, paperId: k.FactId, options: WorkbookPreSubmitReadOptions = {},
): Promise<PreSubmitPitfall[]> {
  const use = options.purpose ?? hc.purpose;
  const maySend: WorkspaceSourceRecipient = options.maySend ?? (() => true);
  const scope: PreSubmitPitfallRead['scope'] = { learner: tx.learner, purpose: use, recipient: options.recipient ?? 'learner' };
  const authorized = k.snapshotFactReaders(tx)(use, maySend);
  const paperFact = await openFact(authorized, paperId);
  if (paperFact?.type !== wb.workbookPaperType) return [];
  const observedThrough = await k.readLearnerClock(tx);
  const candidates = options.rules ?? (await options.loadRules?.(tx, scope, paperId, maySend)) ?? [];
  const trace = use === hc.purpose && scope.recipient === 'learner'
    ? await tracePitfalls(tx, paperFact, maySend) : [];
  if (!candidates.length) return trace;
  const evidence = studioWorkbookEvidence(use, maySend);
  const witness = busWitnessOf(paperFact, 'following');
  const frozen = await openFrozenPreSubmitPaper({
    tx, read: authorized, purpose: use, observedThrough, witness, isDenied: k.isFactReadDenied,
    readConceptLinks: source => evidence.readItemConceptLinks(tx, source, observedThrough, edgeId =>
      openKnowledgeEdge(tx, edgeId, { recipient: 'workspace', purpose: use, maySend }),
    ),
  });
  if (!frozen) return trace;
  const concepts = new Set(frozen.items.flatMap(item => item.conceptIds));
  const relevant = candidates.filter(c => c.conceptIds.some(id => concepts.has(id)));
  const rules = (await Promise.all(relevant.map(c => buildPreSubmitPitfallRule(tx, scope, maySend, c))))
    .filter((r): r is PitfallRule => r !== undefined);
  if (!rules.length) return trace;
  const history = options.history ?? (await options.loadHistory?.(tx, scope, paperId)) ?? [];
  const openHistory = options.openItem ?? await options.prepareHistory?.(tx, scope, history, maySend);
  const base = await projectPreSubmitPitfalls({
    scope,
    reopen: (_scope, ref) =>
      openFact(authorized, ref.id, ref.mode === 'following' ? { mode: 'following' } : { mode: 'pinned', rev: ref.rev }),
    openItem: openHistory ?? (async () => undefined),
    ...(options.observeDiscipline ? { observeDiscipline: options.observeDiscipline } : {}),
    openPaper: async () => frozen,
  }, { asOfAt: options.asOfAt ?? new Date().toISOString(), observedThrough, paper: busWitnessOf(paperFact, 'following'), history, rules });
  return [...base, ...trace];
}

export async function verifyWorkbookPreSubmitRevision(
  tx: k.ReadTransaction, check: PreSubmitRevisionCheck, authority: WorkbookPreSubmitAuthority = {},
): Promise<readonly string[]> {
  const eligible = selectAuthorizedPreSubmitItems(
    await readWorkbookPreSubmitPitfalls(tx, check.paperId, { ...authority, asOfAt: check.submittedAt }), check.candidateItemIds,
  );
  if (!eligible.length) return [];
  const revised: string[] = [];
  const cutoff = (BigInt(await k.readLearnerClock(tx)) + 1n).toString() as k.Tick;
  const evidence = studioWorkbookEvidence(storagePurpose, () => true);
  for (const itemId of eligible) {
    const res = await evidence.readPreSubmitIndependence(
      tx, { id: check.paperId, rev: check.paperRev }, itemId,
      { learner: tx.learner, id: check.attemptId, rev: 1 as k.Revision }, cutoff,
    );
    if (res.independent) revised.push(itemId);
  }
  return revised;
}
