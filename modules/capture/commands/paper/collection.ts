import type { FactWrite, ReadContext } from '@mangekyo/kernel';
import {
  type collectPaperInput, type PaperIssuance, paperIssuanceType, paperRun, paperRunType, readPaperCollection, resolvePaperIssue,
} from '../../views/paper.ts';

export async function issuePaperWrites(read: ReadContext, data: PaperIssuance): Promise<readonly FactWrite[]> {
  const resolved = await resolvePaperIssue(read, data);
  if (resolved.existing) return [];
  return [{
    kind: 'create', id: resolved.printed.issuanceId, factType: paperIssuanceType, data: resolved.data, purpose: ['storage'],
  }];
}

export async function collectPaperWrites(read: ReadContext, input: ReturnType<typeof collectPaperInput>): Promise<readonly FactWrite[]> {
  const { id, entry, prior, collected, revision } = await readPaperCollection(read, input);
  if (collected) return [];
  if (!prior) {
    const data = paperRun({ issuanceId: input.issuanceId, pages: [entry] });
    return [{ kind: 'create', id, factType: paperRunType, data, purpose: ['storage'] }];
  }
  return [{ kind: 'correct', id, expectedRev: revision, data: paperRun({ ...prior, pages: [...prior.pages, entry] }) }];
}
