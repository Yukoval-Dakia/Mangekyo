import { examScopeTitle } from '@mangekyo/contracts';
import { extractDiscipline } from '@mangekyo/module-content/views/knowledge-graph-overview';
import type { FlowGraphSnapshot, GraphConceptFlowSource } from '@mangekyo/module-learner/views/record-flow';
import type { PlanRule } from '@mangekyo/module-plan/views/rules';
import { asRecord, trimmedStr } from '@mangekyo/module-plan/views/validation';

/** 仅用本次获准的学科资产。旧建档的概念可能只有学科来源引用，没有 subject。 */
export function examDisciplines(snap: FlowGraphSnapshot) {
  const titles = new Map<string, string>();
  const aliases = new Map<string, string | null>();
  for (const fact of snap.factsById.values()) {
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
  function rule(input: PlanRule): PlanRule {
    if (input.kind !== 'exam') return input;
    const scope = [...new Set(input.scope.map(resolve))];
    const weights = new Map<string, number>();
    for (const item of input.weights) {
      const topic = resolve(item.topic);
      weights.set(topic, (weights.get(topic) ?? 0) + item.weight);
    }
    return { ...input, scope, weights: [...weights].map(([topic, weight]) => ({ topic, weight })) };
  }
  function concept(source: GraphConceptFlowSource): GraphConceptFlowSource {
    const direct = extractDiscipline(snap.factsById.get(source.id)?.data) ?? source.subject;
    if (direct) return { ...source, subject: resolve(direct) };
    const links = snap.upstreamById.get(source.id) ?? [];
    const subjects = new Set(links.flatMap(link => titles.get(link.targetId) ?? []));
    const [subject] = subjects;
    return subjects.size === 1 && subject ? { ...source, subject } : source;
  }
  function refused(topics: readonly string[]): readonly string[] {
    if (!topics.length) return topics;
    const out = new Set<string>();
    for (const raw of topics) {
      out.add(raw);
      const direct = resolve(raw);
      if (direct) out.add(direct);
      const sep = raw.indexOf('·');
      if (sep > 0) {
        const head = resolve(raw.slice(0, sep));
        if (head) out.add(`${head} · ${raw.slice(sep + 1).trim()}`);
      }
    }
    return [...out];
  }
  return { rule, concept, refused };
}
