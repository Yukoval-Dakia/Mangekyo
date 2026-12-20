import {
  factId, listRevisionProvenance, type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { sourceReference } from '@mangekyo/module-activity/views/source-values';
import { workbookAttempt, workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { workbookRecallValue } from '@mangekyo/module-companion/views/belief';
import { memoryAssertion } from '@mangekyo/module-companion/views/memory-assertion';
import { matchesMemoryAssertionScope } from '@mangekyo/module-companion/views/memory-slice';
import { openObjectiveCitations } from '@mangekyo/module-companion/views/objective-evidence';
import type { SentWitness } from '@mangekyo/module-companion/views/recall-packet';
import type { GatewayWitness } from '@mangekyo/module-companion/views/study-context';
import { extractedUnderstanding, isExtractedUnderstanding } from '@mangekyo/module-companion/views/understanding';
import { purposeReader, toWitness } from '../core/identity.ts';
import { trySync } from '../core/read-support.ts';
import { textSlice } from '../core/reading.ts';
import { matchesRef, openFactWith } from './claim-evidence.ts';
import { openHypothesisObject } from './current-learning-object.ts';
import { resolveSource, type WorkspaceSourceRecipient } from './source-read.ts';
import { openUnderstandingCitations } from './understanding-read.ts';

export async function openMemoryAnswer(
  tx: ReadTransaction, source: { id: string; itemId: string }, maySend: WorkspaceSourceRecipient,
  held?: ReadonlySet<string>,
) {
  const fact = await openFactWith(purposeReader(tx, maySend), factId(source.id));
  if (fact?.type !== workbookAttemptType) return undefined;
  const { submittedAt, gradingVersion, feedback } = workbookAttempt(fact.value);
  const ref = sourceReference(fact, { kind: 'answer-slot', itemId: source.itemId, slotId: 'answer' });
  const basis: GatewayWitness[] = [];
  const projection = await resolveSource(tx, ref, {
    recipient: 'workspace', maySend, ...(held ? { held } : {}), track: o => basis.push(toWitness(o, 'following')),
  }, 'following');
  if (projection?.content == null || projection.content === '') return undefined;
  const content = typeof projection.content === 'string' ? textSlice(projection.content, 0, 600).content : projection.content;
  const sourceWitness: SentWitness<GatewayWitness> = {
    ...toWitness(fact, 'following'),
    fragment: { itemId: source.itemId, slotId: 'answer', ...(typeof content === 'string' ? { end: content.length } : {}) },
  };
  return {
    fact, ref, content: content as string | number, submittedAt, gradingVersion, witness: sourceWitness, basis,
    result: feedback?.find(e => e.questionId === source.itemId)?.result,
  };
}

export async function openReviewedMemory(
  tx: ReadTransaction, fact: FactSnapshot, memory: ReturnType<typeof memoryAssertion>,
  maySend: WorkspaceSourceRecipient, held?: ReadonlySet<string>,
) {
  const originals = [];
  for (const ref of memory.evidence) {
    const item = await openMemoryAnswer(tx, ref, maySend, held);
    if (!item || !matchesRef(item.fact, ref)) return;
    originals.push(item);
  }
  const provenance = await listRevisionProvenance(tx, originals.map(item => item.fact.ref));
  const value = workbookRecallValue(fact, memory, originals, provenance.map(r => ({ fact_id: r.id, author: r.author, tick: r.tick })));
  return value && { value, originals };
}

export async function openHypothesisEvidence(
  tx: ReadTransaction, data: ReturnType<typeof extractedUnderstanding>, purpose: string,
  maySend: WorkspaceSourceRecipient, held?: ReadonlySet<string>,
) {
  const sources = await openObjectiveCitations(tx, data.evidence_refs, purpose, maySend);
  if (sources.length !== data.evidence_refs.length) return;
  const objectBasis = await openHypothesisObject(tx, data, maySend, undefined, held);
  return objectBasis && { objectBasis, sources };
}

export async function assertionSupport(
  tx: ReadTransaction, fact: FactSnapshot, purpose: string, current: string | undefined, at: string,
  held?: ReadonlySet<string>,
): Promise<readonly GatewayWitness[] | undefined> {
  if (!isExtractedUnderstanding(fact.value)) {
    if (purpose !== 'teaching') return;
    const memory = trySync(() => memoryAssertion(fact.value));
    if (!memory) return;
    if (!matchesMemoryAssertionScope(memory, at, current, undefined)) return;
    const reviewed = await openReviewedMemory(tx, fact, memory, () => true, held);
    if (!reviewed) return;
    const basis = reviewed.originals.flatMap(o => [toWitness(o.fact, 'following'), ...o.basis]);
    for (const link of memory.links) {
      if (link.kind === 'source' && basis.some(w => w.id === link.id)) return basis;
      if (link.id !== current) continue;
      const source = await resolveSource(tx, link.id, {
        recipient: 'workspace', maySend: () => true, ...(held ? { held } : {}),
        track: f => basis.push(toWitness(f, 'following')),
      });
      if (source && (link.kind !== 'concept' || source.kind === 'concept') &&
          (link.kind !== 'family' || (Array.isArray(source.tags) && source.tags.includes('question-family')))) return basis;
    }
    return;
  }
  const data = trySync(() => extractedUnderstanding(fact.value));
  if (!data) return;
  if (data.scope.kind === 'object' && data.scope.object !== current) return;
  const refs = data.evidence_refs;
  if (!refs.length) return;
  if (data.belief) {
    const evidence = await openHypothesisEvidence(tx, data, purpose, () => true, held);
    return evidence && [...evidence.objectBasis, ...evidence.sources.map(c => toWitness(c.fact, 'following'))];
  }
  const citations = await openUnderstandingCitations(tx, refs, purpose, () => true, held);
  return citations.length === refs.length ? citations.flatMap(c => c.basis) : undefined;
}
