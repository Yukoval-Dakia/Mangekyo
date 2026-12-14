import { disciplineLookup } from '@mangekyo/module-plan/views/exam-taper';
import type { FlowGraphSnapshot, GraphConceptFlowSource } from '@mangekyo/module-learner/views/record-flow';
import type { PlanRule } from '@mangekyo/module-plan/views/rules';

export function examDisciplines(snap: FlowGraphSnapshot, allowed?: (id: string) => boolean) {
  const { resolve, subject, subjects, sourceIds } = disciplineLookup(snap, allowed);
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
    // 返卷归因只接受明确学科或获准来源。记录流的展示字段也可能由主题填充。
    const { subject: fallback, ...rest } = source;
    const value = subject(source.id, allowed ? undefined : fallback);
    return value ? { ...rest, subject: value } : rest;
  }
  function refusalSubjects(source: GraphConceptFlowSource) {
    const names = subjects(source.id);
    if (source.subject) names.add(resolve(source.subject));
    return names;
  }
  return { rule, concept, refusalSubjects, refused: expandTopics, sourceIds };
}
