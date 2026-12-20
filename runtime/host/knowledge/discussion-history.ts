import {
  factId, iterateObjectCatalog, readFactOrigin, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { studyTurn, studyTurnType } from '@mangekyo/module-activity/views/turn-values';
import { optionalRecord } from '@mangekyo/module-activity/views/validation';
import type { RecallItem } from '@mangekyo/module-companion/views/recall-packet';
import type { GatewayWitness } from '@mangekyo/module-companion/views/study-context';
import { isFactUnavailable, readAvailable } from '@mangekyo/kernel';
import { openModelRead } from '../core/outbound-read.ts';
import { purpose, toWitness } from '../core/identity.ts';
import { trySync } from '../core/read-support.ts';
import { createRecallTimeHorizon, isRecallCarePaused, recallDate, studyRecollection } from './companion-recall.ts';
import { completedCompanionTurn, verifiedCompanionTurnInputs } from './companion-turn-reads.ts';
import { teachingRecipient } from './context-focus.ts';
import { readCurrentLearningObject } from './current-learning-object.ts';
import type { WorkspaceSourceRecipient } from './source-read.ts';

type DiscussionObject = NonNullable<ReturnType<typeof studyTurn>['currentObject']>;

export type DiscussionCursorPoint = Readonly<{ tick: string; id: string }>;
export type PriorDiscussionOptions = Readonly<{
  limit?: number;
  maxBytes?: number;
  maxScan?: number;
  includePriorVersions?: boolean;
  after?: DiscussionCursorPoint;
}>;
export type PriorDiscussionPage = Readonly<{
  items: RecallItem<GatewayWitness>[];
  truncated: boolean;
  incomplete: boolean;
  nextAfter?: DiscussionCursorPoint;
  objectRef?: Readonly<{ id: string; rev: number; accessEpoch: string }>;
}>;

const defaultDiscussionLimit = 6;
const maxDiscussionLimit = 12;
const defaultDiscussionBytes = 8 * 1024;
const defaultDiscussionMaxScan = 256;

export async function reopenDiscussionObject(
  tx: ReadTransaction, object: DiscussionObject, held: ReadonlySet<string>, maySend: WorkspaceSourceRecipient,
) {
  if (held.has(object.id)) return;
  const opened = await readCurrentLearningObject(tx, object, teachingRecipient(maySend));
  if (!opened || opened.basisDigest !== object.basisDigest || opened.basis.some(w => held.has(w.id))) return;
  return opened;
}

function isBeforePoint(tick: string, id: string, after: DiscussionCursorPoint): boolean {
  const cmp = BigInt(tick) - BigInt(after.tick);
  return cmp < 0n || (cmp === 0n && id < after.id);
}

async function verifyCompletedTurnSlot(
  tx: ReadTransaction,
  read: Awaited<ReturnType<typeof openModelRead>>['read'],
  turnId: string,
  derivationId: string,
  held: ReadonlySet<string>,
): Promise<boolean> {
  const inputs = await verifiedCompanionTurnInputs(tx, turnId, derivationId, held);
  if (!inputs) return false;
  for (const input of inputs) {
    try {
      const opened = await read.fact(input.id, { mode: 'pinned', rev: input.rev });
      if (opened.accessEpoch !== input.accessEpoch) return false;
    } catch (error) {
      if (isFactUnavailable(error)) return false;
      throw error;
    }
  }
  return true;
}

// History can only follow the object the learner has already brought into this
// turn. Cross-version history on the same object must re-verify the historical
// revision and its full basis, and explicitly mark itself as non-current.
export async function priorDiscussionPage(
  tx: ReadTransaction, turnId: string, contextId: string, held: ReadonlySet<string>, maySend: WorkspaceSourceRecipient,
  matches?: (text: string) => boolean,
  options?: PriorDiscussionOptions,
): Promise<PriorDiscussionPage> {
  const empty: PriorDiscussionPage = { items: [], truncated: false, incomplete: false };
  if (held.has(turnId) || held.has(contextId) || await isRecallCarePaused(tx)) return empty;
  const { read } = await openModelRead(tx, purpose, teachingRecipient(maySend), held);
  const current = await readAvailable(() => read.fact(factId(turnId), { mode: 'following' }));
  if (current?.type !== studyTurnType) return empty;
  const followup = trySync(() => studyTurn(current.value));
  const selection = followup?.currentObject;
  if (
    !followup || !selection || selection.id !== contextId ||
    followup.turnOnly || followup.caseId !== 'companion'
  ) return empty;
  const origin = await readFactOrigin(tx, current.ref.id, current.ref.rev);
  if (!origin) return empty;
  const source = await reopenDiscussionObject(tx, selection, held, maySend);
  if (!source) return empty;
  const limit = Math.max(1, Math.min(maxDiscussionLimit, Math.floor(options?.limit ?? defaultDiscussionLimit)));
  const maxBytes = Math.max(1024, Math.min(12 * 1024, Math.floor(options?.maxBytes ?? defaultDiscussionBytes)));
  const maxScan = Math.max(limit + 1, Math.min(512, Math.floor(options?.maxScan ?? defaultDiscussionMaxScan)));
  const includePriorVersions = options?.includePriorVersions !== false;
  const priorCache = new Map<string, Awaited<ReturnType<typeof reopenDiscussionObject>>>();
  const reopenPrior = async (prior: DiscussionObject) => {
    const key = `${prior.kind}:${prior.id}:${prior.rev}:${prior.basisDigest}`;
    if (!priorCache.has(key)) priorCache.set(key, await reopenDiscussionObject(tx, prior, held, maySend));
    return priorCache.get(key);
  };
  const result: RecallItem<GatewayWitness>[] = [];
  const horizon = createRecallTimeHorizon(Date.now(), Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai');
  const seenIds = new Set<string>();
  let usedBytes = 0;
  let scannedTurns = 0;
  let truncated = false;
  let lastPoint: DiscussionCursorPoint | undefined;
  for await (const row of iterateObjectCatalog(tx, {
    types: [studyTurnType], purpose, order: 'created_desc_id_desc', pageSize: 32,
  })) {
    if (options?.after && !isBeforePoint(row.createdTick, row.id, options.after)) continue;
    const objId = optionalRecord(optionalRecord(row.data)?.currentObject)?.id;
    if (objId !== contextId) continue;
    scannedTurns += 1;
    if (scannedTurns > maxScan) {
      truncated = true;
      break;
    }
    const id = row.id;
    if (seenIds.has(id) || held.has(id)) continue;
    seenIds.add(id);
    const fact = await readAvailable(() => read.fact(id, { mode: 'following' }));
    if (fact?.type !== studyTurnType) continue;
    const from = await readFactOrigin(tx, id, fact.ref.rev);
    if (from?.author !== 'learner' || BigInt(from.tick) >= BigInt(origin.tick)) continue;
    const quote = studyRecollection(fact.value);
    const prior = quote?.object;
    if (!quote || !prior || quote.sessionId === followup.sessionId) continue;
    if (prior.kind !== selection.kind || prior.id !== selection.id) continue;
    const isCurrent = prior.rev === selection.rev && prior.basisDigest === source.basisDigest;
    if (!isCurrent && !includePriorVersions) continue;
    const priorSource = isCurrent ? source : await reopenPrior(prior);
    if (!priorSource) continue;
    const done = await completedCompanionTurn(tx, id);
    if (!done || BigInt(done.effectiveTick) >= BigInt(origin.tick)) continue;
    if (!(await verifyCompletedTurnSlot(tx, read, id, done.derivationId, held))) continue;
    const text = horizon(quote.text);
    if (!text || (matches && !matches(text) && !matches(priorSource.view.title))) continue;
    const at = recallDate(fact.value);
    const chars = Array.from(text);
    const itemValue = {
      kind: 'prior_question', id, rev: fact.ref.rev, sameObject: true,
      objectId: prior.id, objectRev: prior.rev, currentObjectRev: selection.rev,
      historicalVersion: !isCurrent,
      ...(!isCurrent && {
        versionNote: `历史版本 v${prior.rev} 讨论（现版 v${selection.rev}），历史引文不冒充现版`,
      }),
      ...(at !== undefined && { recorded: horizon.occurred(at) }),
      visibleText: chars.slice(0, 320).join(''), truncated: chars.length > 320,
    };
    const itemBytes = Buffer.byteLength(JSON.stringify(itemValue)) + 2;
    if (result.length >= limit || (result.length > 0 && usedBytes + itemBytes > maxBytes)) {
      truncated = true;
      break;
    }
    const basis = isCurrent ? [...source.basis] : [...source.basis, ...priorSource.basis];
    result.push({ value: itemValue, sent: [toWitness(fact, 'following')], basis });
    usedBytes += itemBytes;
    lastPoint = { tick: row.createdTick, id: row.id };
  }
  return {
    items: result,
    truncated,
    incomplete: truncated,
    ...(truncated && lastPoint ? { nextAfter: lastPoint } : {}),
    objectRef: { id: source.root.id, rev: source.root.rev, accessEpoch: source.root.epoch },
  };
}

export async function priorDiscussion(
  tx: ReadTransaction, turnId: string, contextId: string, held: ReadonlySet<string>, maySend: WorkspaceSourceRecipient,
  matches?: (text: string) => boolean,
): Promise<RecallItem<GatewayWitness>[]> {
  return (await priorDiscussionPage(tx, turnId, contextId, held, maySend, matches, {
    limit: 3, includePriorVersions: true,
  })).items;
}
