import type { RecallPacket, RecallWitness } from '@mangekyo/contracts/recall';
import { recallTextMatch } from '@mangekyo/executor-memory-engine/retrieve';
import { arr, rec, str } from '@mangekyo/module-learner/views/mastery';
import type { ContextCandidateItem } from '@mangekyo/module-companion/views/learner-context-assembler';
import type { FactSnapshot } from '@mangekyo/kernel/host-api';
import { permitsRecallFact } from './companion-recall.ts';
import type { WorkspaceSourceRecipient } from './source-read.ts';

export const teachingRecipient = (maySend: WorkspaceSourceRecipient): WorkspaceSourceRecipient =>
  Object.assign((fact: FactSnapshot) => maySend(fact) && permitsRecallFact(fact),
    maySend.recipientId ? { recipientId: maySend.recipientId } : {});

export type TeachingFocus = ReturnType<typeof teachingFocus>;

/** Ordering only. An index hit never authorizes a fact, a concept title or a dependent claim. */
export function teachingFocus(query: string, anchors: readonly string[], packet?: RecallPacket) {
  const direct = new Set(anchors);
  const links = new Map<string, readonly RecallWitness[]>();
  const points = (packet?.regions.keypoints ?? []).filter(point => !point.channels.includes('hard') && !point.stale && !point.expiresAt);
  const matches = recallTextMatch(query);
  const rank = new Map<string, number>();
  for (const [index, point] of points.entries()) {
    if (point.factRef) rank.set(point.factRef.id, index);
    for (const concept of point.concepts) {
      if (!links.has(concept) && point.witnesses.some(w => w.id === concept)) links.set(concept, point.witnesses);
    }
  }
  const scoped = Boolean(query.trim()) || Boolean(direct.size);
  const relevance = (id: string, text = '', concept = '', sources: readonly string[] = []) => {
    if (direct.has(id) || direct.has(concept)) return 0;
    if (sources.some(source => direct.has(source))) return 1;
    if (matches(text)) return 2;
    if (rank.has(id)) return 3 + rank.get(id)! / (points.length + 1);
    if (links.has(concept) || links.has(id)) return 4;
    return scoped ? undefined : 5;
  };
  // When a concept relation is the reason for selecting a different item, its supporting
  // facts remain dependencies even if the original keypoint loses the final budget contest.
  const supportFor = (ids: readonly string[]) => {
    if (ids.some(id => direct.has(id))) return [];
    for (const id of ids) {
      const path = links.get(id);
      if (path) return path;
    }
    return [];
  };
  return { direct, related: new Set(links.keys()), points, matches, rank, relevance, scoped, supportFor };
}

export function playbookTriggers(data: unknown) {
  return arr(rec(rec(data).scope).triggerConcepts).map(str).filter(Boolean);
}

export function relevantPlaybook(data: unknown, concepts: ReadonlySet<string>) {
  const triggers = playbookTriggers(data);
  return !triggers.length || triggers.some(id => concepts.has(id));
}

/** Let C5 handle assertions and wrong answers, with their full reopening and correction rules. */
export function recallCandidates(focus: TeachingFocus, existing: readonly ContextCandidateItem[]) {
  const covered = new Set(existing.map(item => item.factId));
  const result: ContextCandidateItem[] = [];
  for (const point of focus.points) {
    const root = point.witnesses.find(w => w.id === point.factRef?.id && w.rev === point.factRef.rev);
    if (!root || covered.has(root.id) || focus.direct.has(root.id)) continue;
    if (!['content.asset', 'activity.workspaceEntry', 'content.knowledgeName', 'learner.studyMark',
      'activity.interactiveCheck', 'activity.workbookAttempt', 'companion.claim'].includes(root.type)) continue;
    if (root.type === 'companion.claim' && (point.topic !== 'context' || point.state !== 'explicit')) continue;
    covered.add(root.id);
    result.push({
      blockId: 'B7', provenance: 'learner_declared',
      sourceLabel: root.type === 'companion.claim' ? '自留口诀' : point.topic === 'context' ? '关联材料' : '作答记录',
      factId: root.id, rev: root.rev, epoch: root.epoch, factType: root.type, mode: root.mode ?? 'following',
      text: point.text, priority: 33 + (focus.rank.get(root.id) ?? 0) / 10, basis: point.witnesses,
      ...(point.conclusionTier && { conclusionTier: point.conclusionTier }),
    });
  }
  return result;
}

export async function firstForPurpose<T>(purposes: readonly string[], read: (purpose: string) => Promise<T | undefined>) {
  for (const purpose of purposes) {
    const result = await read(purpose);
    if (result !== undefined) return result;
  }
  return undefined;
}
