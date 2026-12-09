import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { readFactCollection } from '../../../kernel/src/commands/fact-collection.ts';
import * as k from '../../../kernel/src/host-api.ts';
import { workbookAttempt, workbookAttemptType, workbookPaperType } from '../../../modules/activity/views/workbook-values.ts';
import { planRule, planRuleType, revokedDripIdsFromRules, type PlanRule } from '../../../modules/plan/views/rules.ts';
import { externalSourceReadScope, openStudioEndpointHost, RequestError, storageRead, studioLearner, ulidExact } from '../core/index.ts';

export type FactReader = { fact(id: k.FactId, options: k.FactReadOptions): Promise<k.FactSnapshot> };
export type FactWitness = Extract<k.ManifestInput, { kind: 'fact' }>;
export const grantsPurpose = (purposes: readonly string[], use: string) => purposes.includes(use) || purposes.includes('all');
export const asRecord = (input: unknown): Record<string, unknown> =>
  input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
export const isPositiveInt = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
export const factReader = (tx: k.ReadTransaction, use: string, maySend?: (fact: k.FactSnapshot) => boolean): FactReader =>
  maySend ? k.createAuthorizedFactReader(tx, use, maySend) : k.createCommandReadContext(tx, use);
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
export const parseUlid = (value: unknown, message: string): k.FactId => {
  if (typeof value === 'string' && ulidExact.test(value)) return k.factId(value);
  throw new RequestError(400, message);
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
export async function manifestValidFor(tx: k.ReadTransaction, manifest: k.Manifest, targetPurpose: string, requireCurrent = false) {
  const ok = (verdict: Awaited<ReturnType<typeof k.revalidateManifest>>) =>
    verdict.kind === 'valid' && (!requireCurrent || verdict.freshness === 'current');
  if (!ok(await k.revalidateManifest(tx, manifest))) return false;
  return manifest.purpose === targetPurpose || ok(await k.revalidateManifest(tx, manifest, targetPurpose));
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
    return { attempt, submitted, attemptRef: { id: submitted.ref.id, rev: submitted.ref.rev } };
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
  for await (const fact of readFactCollection(tx, storageRead(tx), [planRuleType])) {
    try {
      planRules.push(planRule(fact.value));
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
export async function listCurrentFactsByRevDesc(tx: k.ReadTransaction, type: string, limit?: number) {
  const ids = await k.listFactIds(tx, { types: [type] });
  if (!ids.length) return [];
  const [statuses, values] = await Promise.all([k.listFactsStatus(tx, ids, type), k.readCurrentFactValues(tx, ids)]);
  const revById = new Map(statuses.map(status => [status.id, status.currentRev]));
  const rows = values.map(entry => ({ id: entry.id, rev: revById.get(entry.id) ?? 0, value: entry.value })).sort((a, b) => b.rev - a.rev);
  return limit === undefined ? rows : rows.slice(0, limit);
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
