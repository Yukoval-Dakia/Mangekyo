import {
  readFactOrigin, readSupersedingFacts, snapshotFactReaders,
  type FactId, type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { collectSupersededClaimIds } from '@mangekyo/module-companion/views/memory-claims';
import { MEMORY_TYPES, claimBlock } from '@mangekyo/module-companion/views/learner-context-assembler';
import { admittedActivityFragments } from '@mangekyo/module-companion/views/activity-evidence';
import { citationExcerpt, extractedUnderstanding, isExtractedUnderstanding } from '@mangekyo/module-companion/views/understanding';
import { arr, rec, str } from '@mangekyo/module-learner/views/mastery';
import { teachingRead } from '../core/identity.ts';
import { trySync } from '../core/read-support.ts';
import { openClaimBasis, openFactWith, parseStoredClaim } from './claim-evidence.ts';
import {
  cleanRecallExcerpt, isRecallCarePaused, permitsRecallFact, recallText, studyRecollection,
} from './companion-recall.ts';
import { reopenDiscussionObject } from './discussion-history.ts';
import { completedCompanionTurn } from './companion-turn-reads.ts';
import { readPlaybookRecall } from './context-playbooks.ts';
import { teachingRecipient } from './context-focus.ts';
import { openStudioRetrieval } from './studio-retrieval.ts';
import { memoryBasis, openAuthorizedWorkbookRecall } from './learner-context.ts';
import { misconceptionWitnesses, readMisconceptions } from './misconceptions.ts';
import { listMemoryHolds } from './memory-holds.ts';

async function originalExcerpt(
  tx: ReadTransaction, source: FactSnapshot, root: FactSnapshot, held: ReadonlySet<string>,
  itemIds?: ReadonlyMap<string, string>,
): Promise<string> {
  const data = rec(source.value);
  if (root.type === 'companion.memoryAssertion' && isExtractedUnderstanding(root.value)) {
    const understanding = trySync(() => extractedUnderstanding(root.value));
    const citation = understanding?.evidence_refs.find(ref => ref.id === source.ref.id && ref.rev === source.ref.rev);
    if (!citation) return '';
    const item = citation.question_evidence ? citation.anchor : undefined;
    const original = trySync(() => admittedActivityFragments(source, item));
    if (!original) return '';
    return citationExcerpt({
      ...original, ref: { id: source.ref.id, rev: source.ref.rev, accessEpoch: source.accessEpoch },
    }, citation) ?? '';
  }
  if (source.type === 'activity.studyTurn') return recallText(data.answer);
  if (source.type === 'activity.workbookAttempt') {
    const rootData = rec(root.value);
    const ref = [...arr(rootData.sourceRefs), ...arr(rootData.evidence_refs), ...arr(rootData.evidence)]
      .map(rec).find(ref => ref.id === source.ref.id);
    const rootItemId = str(rec(rootData.source).id) === source.ref.id ? str(rootData.itemId) || undefined : undefined;
    const itemId = itemIds?.get(source.ref.id) ?? rootItemId ?? (typeof ref?.itemId === 'string' ? ref.itemId : undefined);
    return (await openAuthorizedWorkbookRecall(tx, source, itemId, ['teaching'], held))?.excerpt ?? '';
  }
  return '';
}

export async function readRecallPreview(
  tx: ReadTransaction, id: FactId, rev: number, epoch: string, now = new Date(),
): Promise<{ excerpt: string } | undefined> {
  if (await isRecallCarePaused(tx, now.getTime())) return;
  const held = await listMemoryHolds(tx);
  if (held.has(id)) return;
  const root = await openFactWith(teachingRead(tx), id);
  if (!root || root.ref.rev !== rev || root.accessEpoch !== epoch || !permitsRecallFact(root)) return;
  const data = rec(root.value);
  const sources: FactSnapshot[] = [];
  const itemIds = new Map<string, string>();
  let claimExcerpt: string | undefined;
  if (root.type === 'learner.playbook') {
    const read = teachingRead(tx);
    const concepts = arr(rec(data.scope).triggerConcepts).map(str);
    if (concepts.some(id => held.has(id))) return;
    const pick = await readPlaybookRecall(root, now.getTime(), async ref => {
      if (held.has(ref.id)) return;
      const source = await openFactWith(read, ref.id);
      return source && permitsRecallFact(source, { allowCitedTurnSource: true }) ? source : undefined;
    }, tx, concepts);
    if (!pick) return;
    claimExcerpt = (pick.antiPattern && pick.counters.length ? pick.counters : pick.steps).slice(0, 3).join('。');
  } else if (['learner.studyMark', 'activity.interactiveCheck', 'content.asset', 'activity.workspaceEntry',
    'content.knowledgeName'].includes(root.type)) {
    const reader = await openStudioRetrieval(tx, [], teachingRecipient(() => true), now, held);
    const concepts = root.type === 'content.knowledgeName' && str(data.entityId) ? [str(data.entityId)] : [];
    const candidate = await reader.openCandidate({ id, rev, epoch, type: root.type, concepts, basis: concepts, examId: null });
    if (!candidate) return;
    claimExcerpt = candidate.point.text;
  } else if (root.type === 'learner.misconception' || root.type === 'companion.mistakeCrystal' || data.kind === 'misconception') {
    const { items } = await readMisconceptions(tx, permitsRecallFact);
    const cause = items.find(item => item.fact.ref.id === id);
    if (!cause || held.has(cause.value.conceptId)) return;
    const rootSourceId = str(rec(data.source).id);
    if (root.type === 'learner.misconception' && rootSourceId && str(data.itemId)) itemIds.set(rootSourceId, str(data.itemId));
    for (const ref of [...cause.value.sourceRefs, ...cause.value.evidenceRefs]) {
      if (ref.itemId && !itemIds.has(ref.id)) itemIds.set(ref.id, ref.itemId);
    }
    const witnesses = misconceptionWitnesses(cause);
    if (witnesses.some(s => held.has(s.ref.id) || !permitsRecallFact(s))) return;
    sources.push(...witnesses.filter(s => s.ref.id !== id));
  } else if (MEMORY_TYPES.has(root.type)) {
    if (root.type === 'companion.claim' && claimBlock(data) !== 'B6') return;
    if (data.withdrawn || data.cognitive_state === 'resolved' || rec(data.belief).forgotten === true) return;
    const current = await readSupersedingFacts(tx, { types: [root.type], targets: [id] });
    if (collectSupersededClaimIds(current).get(root.type)?.has(id)) return;
    const object = rec(data.scope).object;
    const currentObject = typeof object === 'string' ? { id: object, rev: 1, kind: 'object' } : undefined;
    const citedRecall = (fact: FactSnapshot) => permitsRecallFact(fact, { allowCitedTurnSource: true });
    const basis = await memoryBasis(tx, root, {
      ...(currentObject && { currentObject }), now: now.toISOString(),
      async recipientCheck(fact) {
        sources.push(fact);
        return true;
      },
    }, now.getTime(), ['teaching'], held, snapshotFactReaders(tx), citedRecall);
    if (!basis?.length) return;
    if (root.type === 'companion.claim') {
      const claim = parseStoredClaim(root.value);
      const read = teachingRead(tx);
      const opened = claim ? await openClaimBasis(tx, claim, fid => openFactWith(read, fid), currentObject?.id) : undefined;
      if (!opened || 'cause' in opened) return;
      if (held.has(opened.source.ref.id) || !citedRecall(opened.source)) return;
      if (opened.basis.some(f => held.has(f.ref.id) || !citedRecall(f))) return;
      claimExcerpt = opened.excerpt;
    }
  } else if (root.type === 'activity.studyTurn') {
    const quote = studyRecollection(data);
    if (!quote || (await readFactOrigin(tx, root.ref.id, root.ref.rev))?.author !== 'learner') return;
    if (quote.object) {
      if (!(await completedCompanionTurn(tx, id))) return;
      if (!(await reopenDiscussionObject(tx, quote.object, held, () => true))) return;
    }
    sources.push(root);
  } else if (root.type === 'activity.workbookAttempt') {
    sources.push(root);
  }
  if (claimExcerpt !== undefined) {
    if (!permitsRecallFact(root)) return;
    const excerpt = cleanRecallExcerpt(claimExcerpt);
    return excerpt ? { excerpt: [...excerpt].slice(0, 360).join('') } : undefined;
  }
  for (const source of sources) {
    const allowCitedTurnSource = source.ref.id !== root.ref.id;
    if (held.has(source.ref.id) || !permitsRecallFact(source, { allowCitedTurnSource })) continue;
    const original = await originalExcerpt(tx, source, root, held, itemIds);
    const excerpt = cleanRecallExcerpt(original);
    if (excerpt) return { excerpt: [...excerpt].slice(0, 360).join('') };
  }
  return undefined;
}
