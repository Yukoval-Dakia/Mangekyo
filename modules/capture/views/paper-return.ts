import { factId, readFactCommandBirth, type ReadTransaction } from '@mangekyo/kernel';

export async function readPaperReturnAssignment(tx: ReadTransaction, sourceId: string, commandType: string) {
  const birth = await readFactCommandBirth(tx, factId(sourceId), { rev: 1, commandTypes: [commandType] });
  const inner = (birth?.commandInput as { input?: { paperReturn?: unknown } } | undefined)?.input;
  return { rows: birth ? [{ assignment: inner?.paperReturn ?? null }] : [] };
}
