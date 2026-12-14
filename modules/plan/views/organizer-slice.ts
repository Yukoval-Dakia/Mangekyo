import { examScopeTitle } from '@mangekyo/contracts';
import type { OfflineReviewTopic } from './offline-deliverables.ts';
import { packCandidates } from './offline-pack.ts';
import type { PlanRule } from './rules.ts';
import { matchesC5Refusal } from './today-c5-signals.ts';
import { reviewTopicLabels, type SteadyStateConcept } from './transfer-bridge.ts';

export function mergePackCandidatesWithCompletion(completed: ReadonlySet<string | null>, day: string) {
  return packCandidates().map(c => completed.has(`${c.id}@${c.open?.rev}`) ? { ...c, state: 'completed' as const, date: day } : c);
}

export function mergeStableTopics(
  assets: readonly string[], topics: readonly string[], pocketTopics: readonly string[], concepts: readonly SteadyStateConcept[] = [],
) {
  const label = reviewTopicLabels(concepts);
  const excluded = new Set(pocketTopics.map(label));
  for (const concept of concepts) {
    if (concept.state !== 'observed' || concept.condition !== 'steady') excluded.add(label(concept));
  }
  const titles = [...assets, ...topics].map(label);
  return [...new Set(titles)].filter(title => title && !excluded.has(title)).slice(0, 3);
}

export const hasAnxiousSession = (rules: readonly PlanRule[], day: string, at: string) =>
  rules.some(r => r.kind === 'session' && r.condition === 'anxious' && r.date === day && r.expiresAt > at);

/** Rank only classified evidence. A personal reminder carries no mastery claim. */
export function projectOfflineTopics(
  concepts: readonly SteadyStateConcept[], refusedTopics: readonly string[], ownWords: Readonly<Record<string, string>>,
  pocketTopics: readonly string[] = [],
): OfflineReviewTopic[] {
  const refusals = [...refusedTopics, ...refusedTopics.map(examScopeTitle)];
  const visible = concepts.filter(c => !matchesC5Refusal({ title: c.title, topic: examScopeTitle(c.subject ?? '') }, refusals));
  const label = reviewTopicLabels(visible);
  const alerts = new Set(pocketTopics.map(label));
  const weak: OfflineReviewTopic[] = [], stable: OfflineReviewTopic[] = [], reminders: OfflineReviewTopic[] = [];
  for (const c of visible) {
    const id = c.conceptId, title = label(c);
    if (!title) continue;
    if (c.state === 'observed' && c.condition === 'shaky') weak.push({ id, title, tag: '薄弱概念' });
    else if (c.state === 'observed' && c.condition === 'steady' && !alerts.has(title))
      stable.push({ id, title, tag: '已稳要点' });
    else if (ownWords[id]?.trim()) reminders.push({ id, title, tag: '自留口诀' });
  }
  // Keep room on the three-item fold for each available group.
  const first = 3 - Number(stable.length > 0) - Number(reminders.length > 0);
  return [...weak.slice(0, first), ...stable.slice(0, 1), ...reminders.slice(0, 1),
    ...weak.slice(first), ...stable.slice(1), ...reminders.slice(1)];
}
