import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import * as k from '@mangekyo/kernel/host-api';
import { workbookAttempt, workbookAttemptType, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import rule from '@mangekyo/module-plan/facts/rule';
import { revokedDripIdsFromRules, type PlanRule } from '@mangekyo/module-plan/views/rules';
import {
  externalSourceReadScope, factReader, fieldError, grantsPurpose, manifestValidFor, openStudioEndpointHost, RequestError,
  storageRead, studioLearner,
  ulidExact, type FactReader,
} from '../core/index.ts';

export type FactWitness = Extract<k.ManifestInput, { kind: 'fact' }>;
export { factReader, grantsPurpose, manifestValidFor, type FactReader };
export const asRecord = (input: unknown): Record<string, unknown> =>
  input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
export const isPositiveInt = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
export const verdictFromScore = (score: { readonly earned: number; readonly maximum: number }): 'correct' | 'partial' | 'incorrect' =>
  score.earned === score.maximum ? 'correct' : score.earned > 0 ? 'partial' : 'incorrect';
export const sha256Canonical = (data: unknown, options?: k.CanonicalJsonOptions) =>
  createHash('sha256').update(k.canonicalJsonString(data, options)).digest('hex');
export const externalScope = (db: k.Db, options?: { readonly readOnly?: boolean; readonly signal?: AbortSignal }) =>
  externalSourceReadScope(db, studioLearner, options);
export const manifestValid = async (tx: k.ReadTransaction, manifest: k.Manifest, use?: string) =>
  (await k.revalidateManifest(tx, manifest, use)).kind === 'valid';
export const parseRev = (value: unknown, message = '版本无效。'): k.Revision => {
  if (!isPositiveInt(value)) throw new Error(message);
  return value as k.Revision;
};
export const parseUlid = (value: unknown, message: string, field: string): k.FactId => {
  if (typeof value === 'string' && ulidExact.test(value)) return k.factId(value);
  throw fieldError(field, message, value);
};
export const assertDone = (receipt: k.CommandReceipt, message: string): void => {
  if (receipt.state !== 'done') throw new RequestError(409, message);
};
export const openFact = (read: FactReader, id: k.FactId, options: k.FactReadOptions = { mode: 'following' }) =>
  k.readAvailable(() => read.fact(id, options));
export const optionalFact = (
  read: FactReader,
  id: k.FactId,
  options: k.FactReadOptions = { mode: 'following' },
): Promise<k.FactSnapshot | null> => read.fact(id, options).catch(error => (k.isFactNotFound(error) ? null : Promise.reject(error)));
export async function* scanTypedFacts(tx: k.ReadTransaction, read: FactReader, type: string, query: Omit<k.FactIdsQuery, 'types'> = {}) {
  for (const id of await k.listFactIds(tx, { types: [type], ...query })) {
    const fact = await openFact(read, id);
    if (fact?.type === type) yield fact;
  }
}
export async function matchesFactVersion(
  read: FactReader,
  id: k.FactId,
  rev: k.Revision,
  accessEpoch: string,
  mode: 'pinned' | 'following',
) {
  const fact = await read.fact(id, mode === 'following' ? { mode: 'following' } : { mode: 'pinned', rev });
  return fact.ref.rev === rev && fact.accessEpoch === accessEpoch ? fact : undefined;
}
const purposeAllows = (purposes: readonly string[], use: string) => purposes.includes(use) || purposes.includes('all');
const continuationStepLimit = 16;
export async function equivalentGrantRevision(
  tx: k.ReadTransaction, id: k.FactId, pinnedRev: k.Revision, current: k.FactSnapshot,
) {
  if (current.ref.id !== id || current.ref.learner !== tx.learner) return false;
  if (current.ref.rev <= pinnedRev) return false;
  const steps = current.ref.rev - pinnedRev;
  if (steps > continuationStepLimit || BigInt(current.accessEpoch) < BigInt(steps)) return false;
  if (!await k.revisionsOnlyChangeGrants(tx, id, pinnedRev, current.ref.rev)) return false;
  const storage = storageRead(tx);
  try {
    let previous = (await storage.fact(id, { mode: 'pinned', rev: pinnedRev })).purpose;
    for (let rev = pinnedRev + 1; rev <= current.ref.rev; rev++) {
      const next = rev === current.ref.rev
        ? current.purpose : (await storage.fact(id, { mode: 'pinned', rev: rev as k.Revision })).purpose;
      if (
        !previous.every(use => purposeAllows(next, use)) ||
        !next.some(use => !purposeAllows(previous, use))
      ) return false;
      previous = next;
    }
    return true;
  } catch {
    return false;
  }
}
export async function readPinnedWithGrants(
  tx: k.ReadTransaction, read: FactReader, id: k.FactId, options: Extract<k.FactReadOptions, { mode: 'pinned' }>,
) {
  try {
    return await read.fact(id, options);
  } catch (error) {
    if (!k.isFactReadDenied(error) || error.reason !== 'purpose') throw error;
    const current = await read.fact(id, {
      mode: 'following', ...(options.requirePurpose === undefined ? {} : { requirePurpose: options.requirePurpose }),
    });
    if (!await equivalentGrantRevision(tx, id, options.rev, current)) throw error;
    return current;
  }
}
export async function loadWorkbookAttempt(
  read: FactReader,
  paperId: k.FactId,
  attemptId: k.FactId,
  unavailableMessage: string,
  checkPaperRev = false,
) {
  try {
    const [paper, submitted] = await Promise.all([read.fact(paperId, { mode: 'following' }), read.fact(attemptId, { mode: 'following' })]);
    if (paper.type !== workbookPaperType || submitted.type !== workbookAttemptType) throw new RequestError(404, unavailableMessage);
    const attempt = workbookAttempt(submitted.value);
    if (attempt.paperId !== paperId) throw new RequestError(404, unavailableMessage);
    if (checkPaperRev && attempt.paperRev !== undefined) await read.fact(paperId, { mode: 'pinned', rev: attempt.paperRev });
    return { paper, attempt, submitted, attemptRef: { id: submitted.ref.id, rev: submitted.ref.rev } };
  } catch (error) {
    if (k.isFactUnavailable(error)) throw new RequestError(404, unavailableMessage);
    throw error;
  }
}
export const openUnconfirmedHost = (db: k.Db) =>
  openStudioEndpointHost(db, error =>
    k.isExternalSourceUnconfirmed(error) ? { status: 503, message: '暂时无法核对外部来源，请稍后重试。' } : undefined,
  );
export async function readRevokedDripIds(tx: k.ReadTransaction): Promise<ReadonlySet<string>> {
  const planRules: PlanRule[] = [];
  for await (const fact of k.readFactCollection(tx, storageRead(tx), [rule.type])) {
    try {
      planRules.push(rule.schema.parse(fact.value));
    } catch {}
  }
  return revokedDripIdsFromRules(planRules);
}
export function sendPrivateBinary(
  res: Pick<ServerResponse, 'writeHead' | 'end'>,
  mediaType: string,
  bytes: Buffer | Uint8Array,
  extra?: Record<string, string | number>,
): void {
  res.writeHead(200, { 'Content-Type': mediaType, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', ...extra });
  res.end(bytes);
}
export function createWitnessTracker(
  tx: k.ReadTransaction,
  host: ReturnType<typeof openStudioEndpointHost>,
  use: string,
  maySend: (fact: k.FactSnapshot) => boolean = () => true,
) {
  const facts = new Map<string, k.FactSnapshot>();
  const inputs = new Map<string, FactWitness>();
  const read = host.trackingReader(tx, use, maySend, (fact, mode) => {
    const key = JSON.stringify([fact.ref.id, fact.ref.rev, mode]);
    facts.set(key, fact);
    inputs.set(key, {
      kind: 'fact',
      id: fact.ref.id,
      rev: fact.ref.rev,
      accessEpoch: fact.accessEpoch,
      mode: mode === 'pinned' ? 'pinned' : 'following',
    });
  });
  return {
    read,
    facts,
    inputs,
    buildManifest: async (): Promise<k.Manifest> =>
      k.parseManifest({ version: 1, learner: tx.learner, purpose: use, gatherTick: await host.clock(tx), inputs: [...inputs.values()] }),
  };
}
