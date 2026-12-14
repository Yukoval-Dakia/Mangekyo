import { examScopeTitle } from '@mangekyo/contracts';
import { extractDiscipline } from '@mangekyo/module-content/views/knowledge-graph-overview';
import type { FlowGraphSnapshot, GraphConceptFlowSource } from '@mangekyo/module-learner/views/record-flow';
import type { PlanRule } from '@mangekyo/module-plan/views/rules';
import { asRecord, trimmedStr } from '@mangekyo/module-plan/views/validation';

/** 仅用本次获准的学科资产。旧建档的概念可能只有学科来源引用，没有 subject。 */
export function examDisciplines(snap: FlowGraphSnapshot, allowed?: (id: string) => boolean) {
  const titles = new Map<string, string>();
  const aliases = new Map<string, string | null>();
  for (const fact of snap.factsById.values()) {
    if (allowed && !allowed(fact.id)) continue;
    const data = asRecord(fact.data);
    if (data.kind !== 'discipline' || (fact.type !== 'content.asset' && fact.type !== 'activity.workspaceEntry')) continue;
    const title = examScopeTitle(trimmedStr(data.title));
    if (!title) continue;
    titles.set(fact.id, title);
    for (const value of [fact.id, data.key, data.slug, extractDiscipline(data)]) {
      const key = trimmedStr(value).toLowerCase();
      if (key) aliases.set(key, aliases.has(key) && aliases.get(key) !== title ? null : title);
    }
  }
  const resolve = (value: string) => aliases.get(value.trim().toLowerCase()) ?? examScopeTitle(value);
  const resolveTopic = (value: string) => {
    const trimmed = value.trim();
    const sep = trimmed.indexOf('·');
    if (sep > 0) {
      const head = resolve(trimmed.slice(0, sep));
      const tail = trimmed.slice(sep + 1).trim();
      return head && tail ? `${head} · ${tail}` : resolve(trimmed);
    }
    return resolve(trimmed);
  };
  function expandTopics(topics: readonly string[]): readonly string[] {
    if (!topics.length) return topics;
    const out = new Set<string>();
    for (const raw of topics) {
      out.add(raw);
      const direct = resolve(raw);
      if (direct) out.add(direct);
      const resolved = resolveTopic(raw);
      if (resolved) out.add(resolved);
    }
    return [...out];
  }
  function rule(input: PlanRule): PlanRule {
    if (input.kind === 'exam') {
      const scope = [...new Set(input.scope.map(resolve))];
      const weights = new Map<string, number>();
      for (const item of input.weights) {
        const topic = resolve(item.topic);
        weights.set(topic, (weights.get(topic) ?? 0) + item.weight);
      }
      return { ...input, scope, weights: [...weights].map(([topic, weight]) => ({ topic, weight })) };
    }
    if (input.kind === 'recipe' && input.recipe.inScopeTopics) {
      return { ...input, recipe: { ...input.recipe, inScopeTopics: expandTopics(input.recipe.inScopeTopics) } };
    }
    if (input.kind === 'progress' || input.kind === 'schoolwork') {
      return { ...input, topic: resolveTopic(input.topic) };
    }
    return input;
  }
  function concept(source: GraphConceptFlowSource): GraphConceptFlowSource {
    const direct = extractDiscipline(snap.factsById.get(source.id)?.data) ?? source.subject;
    if (direct) return { ...source, subject: resolve(direct) };
    const links = snap.upstreamById.get(source.id) ?? [];
    const subjects = new Set(links.flatMap(link => titles.get(link.targetId) ?? []));
    const [subject] = subjects;
    return subjects.size === 1 && subject ? { ...source, subject } : source;
  }
  return { rule, concept, refused: expandTopics };
}
