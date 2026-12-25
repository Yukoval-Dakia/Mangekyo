import * as k from '@mangekyo/kernel/host-api';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { isPracticeWorkbookTx } from '@mangekyo/module-activity/views/workbook-operations';
import { busWitnessOf, openFrozenPreSubmitPaper, type PreSubmitRevisionCheck } from '@mangekyo/module-activity/views/pre-submit-revision';
import * as wb from '@mangekyo/module-activity/views/workbook-values';
import * as hc from '../core/index.ts';
import { tracePitfalls } from '../knowledge/process-trace.ts';
import { scopedKnowledgeEdges, verifyPaperSources, type WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { studioWorkbookEvidence } from '../knowledge/posttest-reads.ts';
import { openFact } from './shared.ts';
import { selectAuthorizedPreSubmitItems } from '@mangekyo/module-learner/views/diagnosis-slice';
import {
  projectPreSubmitPitfalls, type PreSubmitPitfall, type PreSubmitPitfallRead,
} from '@mangekyo/module-learner/views/pre-submit-pitfalls';
import {
  buildPreSubmitPitfallRule, preSubmitCauses, preSubmitConceptReader,
  type PitfallRule, type WorkbookPreSubmitAuthority, type WorkbookPreSubmitReadOptions,
} from '../knowledge/workbook-pre-submit.ts';

export async function readWorkbookPreSubmitPitfalls(
  tx: k.ReadTransaction, paperId: k.FactId, options: WorkbookPreSubmitReadOptions = {},
): Promise<PreSubmitPitfall[]> {
  const use = options.purpose ?? hc.purpose;
  const held = await listMemoryHolds(tx);
  const maySend: WorkspaceSourceRecipient = fact => !held.has(fact.ref.id) && (options.maySend?.(fact) ?? true);
  const scope: PreSubmitPitfallRead['scope'] = { learner: tx.learner, purpose: use, recipient: options.recipient ?? 'learner' };
  const readers = k.snapshotFactReaders(tx);
  const authorized = readers(use, maySend);
  const paperFact = await openFact(authorized, paperId);
  if (paperFact?.type !== wb.workbookPaperType || await isPracticeWorkbookTx(tx, paperId)) return [];
  const observedThrough = await k.readLearnerClock(tx);
  const trace = use === hc.purpose && scope.recipient === 'learner'
    ? await tracePitfalls(tx, paperFact, maySend) : [];
  const paper = wb.workbookPaper(paperFact.value);
  const access = { recipient: 'workspace' as const, purpose: use, maySend, held };
  if (!await verifyPaperSources(tx, paper, access)) return trace;
  await authorized.preloadFollowing(paper.questions.flatMap(q => q.conceptIds ?? []));
  const edge = scopedKnowledgeEdges(tx, access, readers);
  const evidence = studioWorkbookEvidence(use, maySend);
  const witness = busWitnessOf(paperFact, 'following');
  const frozen = await openFrozenPreSubmitPaper({
    tx, read: authorized, purpose: use, observedThrough, witness, isDenied: k.isFactReadDenied,
    readConceptLinks: source => evidence.readItemConceptLinks(tx, source, observedThrough, edge),
  }, preSubmitConceptReader(tx, authorized, use, maySend, held));
  if (!frozen) return trace;
  const concepts = new Set(frozen.items.flatMap(item => item.conceptIds));
  if (!concepts.size) return trace;
  const causes = preSubmitCauses(tx, maySend, use, [...concepts]);
  const candidates = options.rules ?? (await options.loadRules?.(tx, scope, paperId, maySend, causes)) ?? [];
  const relevant = candidates.filter(c => c.conceptIds.some(id => concepts.has(id)));
  await authorized.preloadFollowing(relevant.filter(c => c.kind !== 'misconception').map(c => c.id));
  const rules = (await Promise.all(relevant.map(c => buildPreSubmitPitfallRule(tx, scope, maySend, c, causes, authorized))))
    .filter((r): r is PitfallRule => r !== undefined && (!r.supportingItems || r.supportingItems.length >= 2));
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
