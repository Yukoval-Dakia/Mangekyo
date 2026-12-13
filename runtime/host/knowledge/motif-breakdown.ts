import {
  commandId, factId, isFactUnavailable, listEffectReceipts, listLiveFactRows, readable, snapshotFactReaders, stableId,
  type Db, type ExternalSourceCheck, type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { readConceptAttemptEvidence } from '@mangekyo/module-activity/views/concept-evidence';
import { studyTurn, studyTurnType } from '@mangekyo/module-activity/views/turn-values';
import {
  knowledgeEdgeEvidenceType, knowledgeUseKey, parseEdgeEvidence, parseKnowledgeEdge, type KnowledgeSourceUse,
} from '@mangekyo/module-content/views/knowledge-edge';
import { readAuthorizedKnowledgeGraph } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { sourceUseOf } from '@mangekyo/module-content/views/parse';
import {
  buildMotifBreakdownPrompt, groundedMotifPairs, selectMotifBreakdownPrompt,
} from '@mangekyo/module-plan/views/motif-breakdown-prompt';
import { localRollingDay } from '@mangekyo/module-plan/views/rolling-load';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { createExternalSourceReader, externalSourceReadScope } from '../core/external-source-host.ts';
import { purpose, studioHost, studioLearner, studioModule, ulidExact } from '../core/identity.ts';
import { bindStudioSessionEffectWriter } from '../core/session-effects.ts';
import { readSessionHistory } from './session-history.ts';
import { createKnowledgeGraphAccess } from './source-read.ts';

const label = 'motif-breakdown';
const stale = () => new RequestError(409, '边界共创依据已变化，请重新打开。');
const current = (fact: FactSnapshot, ref: KnowledgeSourceUse) => knowledgeUseKey(sourceUseOf(fact)) === knowledgeUseKey(ref);
const owner = (tx: ReadTransaction, day: string) => stableId(label, tx.learner, day);
const receipts = (tx: ReadTransaction, day: string) =>
  listEffectReceipts(tx, { ownerKind: 'session', ownerId: owner(tx, day), labels: [label] });
const today = () => {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  return localRollingDay(new Date().toISOString(), zone)!.slice(0, 10);
};

async function readPairs(tx: ReadTransaction, check: ExternalSourceCheck, pageId?: string) {
  const read = createExternalSourceReader(tx, {
    purpose, check, remoteOnly: true, base: snapshotFactReaders(tx)(purpose, () => true),
  });
  if (pageId !== undefined && !ulidExact.test(pageId)) throw stale();
  const access = createKnowledgeGraphAccess(tx, read, purpose, check);
  const graph = await readAuthorizedKnowledgeGraph(tx, { ...access, motifEvidence: true });
  const concepts = new Set(graph.nodes.filter(n => n.chapters?.some(c => c.id === pageId)).map(n => n.id));
  const edges = graph.edges.filter(edge => edge.kind === 'shares_motif' &&
    (!pageId || concepts.has(edge.fromId) || concepts.has(edge.toId)));
  if (!edges.length) return { read, pairs: [], concepts };
  const { attempts } = await readConceptAttemptEvidence(tx, read, graph.questionConceptLinks, isFactUnavailable);
  const independent = new Set(attempts.filter(a =>
    a.exposure === 'independent' && a.outcome !== 'unknown' && a.evidenceKind !== 'correction',
  ).map(a => a.conceptId));
  const pairs = groundedMotifPairs(graph.nodes.map(node => ({
    ...node, notesCount: node.counts.notes, independentCount: Number(independent.has(node.id)),
  })), edges);
  return { read, pairs, concepts };
}

type PairContext = Awaited<ReturnType<typeof readPairs>>;

async function readNotes(tx: ReadTransaction, { read, pairs }: PairContext) {
  const notes: { id: string; edgeId: string; text: string }[] = [];
  if (!pairs.length) return notes;
  const eligible = new Set(pairs.flatMap(pair => pair.edgeIds));
  const rows = await listLiveFactRows(tx, { types: [knowledgeEdgeEvidenceType], purpose, order: 'created_desc' });
  for (const row of rows) {
    const note = parseEdgeEvidence(row.data).motifNote;
    if (!note || !eligible.has(note.edgeRef.id)) continue;
    const edge = await readable(() => read.fact(note.edgeRef.id, { mode: 'following' }));
    if (!edge || !current(edge, note.edgeRef)) continue;
    const turn = await readable(() => read.fact(note.turnRef.id, { mode: 'following' }));
    if (!turn || turn.type !== studyTurnType || !current(turn, note.turnRef)) continue;
    const text = studyTurn(turn.value).answer?.slice(note.offset).trim();
    if (text) notes.push({ id: row.id, edgeId: edge.ref.id, text });
  }
  return notes;
}

async function prepare(tx: ReadTransaction, check: ExternalSourceCheck, input: Record<string, unknown>, resume: boolean) {
  const day = resume ? String(input.day) : today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw stale();
  const pageId = input.pageId === undefined ? undefined : String(input.pageId);
  const shown = await receipts(tx, day);
  if (!resume && shown.length) return null;
  const context = await readPairs(tx, check, pageId);
  const pair = context.pairs.find(card => card.edgeIds[0] === input.edgeId);
  if (!pair) return null;
  const member = pair.members.find(m => !pageId || context.concepts.has(factId(m.nodeId)));
  if (!member) return null;
  const view = resume ? buildMotifBreakdownPrompt(pair)
    : selectMotifBreakdownPrompt([pair], member.nodeId, shown.length);
  if (!view) return null;
  const edge = await context.read.fact(factId(view.edgeId), { mode: 'following' });
  const token = stableId(owner(tx, day), knowledgeUseKey(sourceUseOf(edge)), pageId ?? '', view.prompt);
  if (resume && !shown.some(entry => entry.step_key === token)) throw stale();
  return { view: { ...view, day, pageId }, edge, token, read: context.read };
}

async function confirmedTurn(tx: ReadTransaction, check: ExternalSourceCheck, input: Record<string, unknown>) {
  const prepared = await prepare(tx, check, input, true);
  if (!prepared || input.confirmed !== true || typeof input.turnId !== 'string' || !ulidExact.test(input.turnId)) throw stale();
  const { view, edge, read } = prepared;
  const turn = await readable(() => read.fact(factId(String(input.turnId)), { mode: 'following' }));
  if (turn?.type !== studyTurnType) throw stale();
  const submission = studyTurn(turn.value);
  if (submission.caseId !== 'companion' || submission.turnOnly || submission.classroom ||
      submission.attachment || !submission.answer) throw stale();
  const history = await readSessionHistory(tx, submission.sessionId, check);
  const index = history.findIndex(item => item.id === turn.ref.id);
  const reply = history[index]?.feedback;
  if (history[index]?.status !== 'ready') throw stale();
  if (reply?.action !== 'companion_reply' || 'carePause' in reply || !/(?:^|\n)「反例成立」$/.test(reply.message.trim())) throw stale();
  const quote = `【${view.title}】\n${view.prompt}`;
  const anchor = history.slice(0, index + 1).findLast(item => item.submission.answer?.startsWith('【拆类比边界】'));
  const original = anchor?.submission.answer;
  if (!anchor || (original !== quote && !original?.startsWith(quote + '\n\n'))) throw stale();
  const source = await readable(() => read.fact(factId(anchor.id), { mode: 'following' }));
  if (source?.type !== studyTurnType) throw stale();
  const offset = anchor.id === turn.ref.id ? quote.length : 0;
  if (!submission.answer.slice(offset).trim()) throw stale();
  const { verification: _proof, ...claim } = parseKnowledgeEdge(edge.value);
  return { claim, motifNote: { edgeRef: sourceUseOf(edge), turnRef: sourceUseOf(turn), offset } };
}

export function openMotifBreakdown(db: Db) {
  const scope = () => externalSourceReadScope(db, studioLearner);
  return {
    list: (pageId?: string) => scope().read(async (tx, check) => {
      const context = await readPairs(tx, check, pageId);
      const notes = await readNotes(tx, context);
      const canOffer = !(await receipts(tx, today())).length;
      const pairs = context.pairs.map(pair => ({ ...pair, edgeId: pair.edgeIds[0]! }));
      return { pairs, notes, canOffer };
    }),
    offer: (input: Record<string, unknown>) => scope().publishAfterChecks(
      (tx, check) => prepare(tx, check, input, false),
      async (tx, prepared) => {
        if (!prepared) return null;
        const { token, view } = prepared;
        await bindStudioSessionEffectWriter(tx, owner(tx, view.day))(token, label, { token }, {});
        return view;
      },
    ),
    probe: (input: Record<string, unknown>) => scope().read(async (tx, check) => {
      const prepared = await prepare(tx, check, input, true);
      if (!prepared) throw stale();
      return prepared.view;
    }),
    confirm: (input: Record<string, unknown>) => scope().publishAfterChecks(
      (tx, check) => confirmedTurn(tx, check, input),
      async (tx, { claim, motifNote }) => {
        const id = factId(stableId(label, motifNote.edgeRef.id, motifNote.turnRef.id));
        const handle = studioHost(db).boundHandler([await studioModule('content')], createStudioCommandHooks(), tx);
        const receipt = await handle({
          type: 'content.recordKnowledgeEdgeEvidence', purpose, id: commandId(id),
          input: { id, purpose, method: 'independent_check', edge: claim, motifNote },
        });
        if (receipt.state !== 'done' || receipt.wrote[0]?.id !== id) throw stale();
        return { evidenceId: id, edgeId: motifNote.edgeRef.id };
      },
    ),
  };
}
