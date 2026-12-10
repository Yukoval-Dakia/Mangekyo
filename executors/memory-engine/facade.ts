/**
 * memory.recall@1 single entry (ADR-0024 D1). R0 is a thin shell: it delegates to the existing lane stack
 * (lanes stay in retrieve.ts and are not inlined here) and only canonicalizes the packet plus the degraded
 * ledger. request.budget/recipient are validated and carried, but enforced only when R1/R2 switch callers.
 */
import { createHash } from 'node:crypto';
import { parseRecallRequest, type RecallPacket, type RecallRequest, toRecallPacket } from '@mangekyo/contracts/recall';
import { type RetrievalPorts, recallStudyCandidates } from './retrieve.ts';
import type { RetrievalTransaction } from './types.ts';

export async function recall(tx: RetrievalTransaction, request: RecallRequest, ports: RetrievalPorts): Promise<RecallPacket> {
  const input = parseRecallRequest(request);
  const { items } = await recallStudyCandidates(tx, { query: input.query, anchors: input.anchors }, ports);
  const embedding = ports.embedding ? { model: ports.embedding.model, dimensions: ports.embedding.vector.length } : undefined;
  return toRecallPacket(input, items, embedding, text => createHash('sha256').update(text).digest('hex'));
}
