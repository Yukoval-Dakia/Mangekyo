import type { Json, JsonObject } from '@mangekyo/kernel';
import type { AssetBasis } from '../../views/asset-contract.ts';
import { compact, jsonDeepEqual } from '../../views/parse.ts';
import { parseQuestionMetadata } from '../../views/question-authoring.ts';
import { questionSolutionKey, questionTagKey, type QuestionMetaDraft } from '../../views/question-state.ts';

export const gardeningStep = { stepKey: 'garden', label: 'question-meta-gardening' } as const;

type BoundSource = { readonly ref: string; readonly basis: AssetBasis };
export type GardeningPlan = {
  readonly methodVersion: string; readonly question: AssetBasis;
  readonly metadata: AssetBasis; readonly sources: readonly BoundSource[];
};
export type PlanData = { readonly draft: QuestionMetaDraft; readonly gardening?: GardeningPlan; readonly reason?: string };
type GardeningStatus = { readonly status: 'skipped' | 'needs-review'; readonly reason: string } | { readonly status: 'suggestions'; readonly invocationId: string };
type Suggested<Value> = Value & { readonly verification: 'unverified'; readonly basis: readonly AssetBasis[] };

export function suggestions(result: Json, sources: readonly BoundSource[]) {
  const metadata = parseQuestionMetadata(result, true);
  const sourceByRef = new Map(sources.map(entry => [entry.ref, entry.basis]));
  function annotate<Entry extends { readonly source_ref?: string }>(items: readonly Entry[], key: (value: Entry) => string) {
    if (new Set(items.map(key)).size !== items.length) throw new Error('园艺候选重复。');
    return items.map(entry => {
      const evidence = entry.source_ref && sourceByRef.get(entry.source_ref);
      if (!evidence) throw new Error('园艺候选没有已打开的来源锚点。');
      return { ...entry, verification: 'unverified' as const, basis: [evidence] };
    });
  }
  const [ladder] = metadata.hint_ladder ? annotate([metadata.hint_ladder], item => item.source_ref) : [];
  return {
    tags: annotate(metadata.tags, questionTagKey),
    solutions: annotate(metadata.solutions, questionSolutionKey),
    ...compact({ hint_ladder: ladder }),
  };
}

function merge<Field extends JsonObject>(
  approved: readonly Field[], suggested: readonly Suggested<Field>[], key: (value: Field) => string,
) {
  const approvedByKey = new Map(approved.map(value => [key(value), value]));
  const additions: Suggested<Field>[] = [];
  const proposals: Suggested<Field>[] = [];
  for (const suggestion of suggested) {
    const previous = approvedByKey.get(key(suggestion));
    if (previous === undefined) additions.push(suggestion);
    else {
      const { basis: _, verification: __, ...payload } = suggestion;
      if (!jsonDeepEqual(previous, payload)) proposals.push(suggestion);
    }
  }
  return { additions, proposals };
}

export function project(
  draft: QuestionMetaDraft, gardening: GardeningStatus, suggested: ReturnType<typeof suggestions> = { tags: [], solutions: [] },
) {
  const confirmed = draft.append_metadata ?? { tags: [], solutions: [] };
  const tags = merge(confirmed.tags, suggested.tags, questionTagKey);
  const solutions = merge(confirmed.solutions, suggested.solutions, questionSolutionKey);
  const verification = draft.sticky ? 'learner-reviewed' : 'unverified';
  const ladder = draft.append_metadata?.hint_ladder;
  return {
    kind: 'value' as const,
    value: {
      sticky: draft.sticky, basis: draft.basis, gardening,
      tags: [...confirmed.tags.map(tag => ({ ...tag, verification })), ...tags.additions],
      solutions: [...confirmed.solutions.map(solution => ({ ...solution, verification })), ...solutions.additions],
      ...compact({ hint_ladder: ladder && draft.sticky ? { ...ladder, verification } : undefined }),
      proposals: { tags: tags.proposals, solutions: solutions.proposals, ...compact({ hint_ladder: suggested.hint_ladder }) },
    },
  };
}

export const skipped = (draft: QuestionMetaDraft, reason?: string) =>
  project(draft, { status: 'skipped', reason: reason ?? '本次没有园艺请求。' });
