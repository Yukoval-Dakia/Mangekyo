import type { JsonObject } from '@mangekyo/kernel';
import type { AssetBasis } from './asset-contract.ts';
import { compact } from './parse.ts';
import { sameEffectInput } from './question-effects.ts';
import { questionSolutionKey, questionTagKey, type QuestionMetaDraft } from './question-state.ts';

type GardeningStatus = { readonly status: 'skipped' | 'needs-review'; readonly reason: string } | { readonly status: 'suggestions'; readonly invocationId: string };
type ConfirmedMetadata = NonNullable<QuestionMetaDraft['append_metadata']>;
type Suggested<Value> = Value & { readonly verification: 'unverified'; readonly basis: readonly AssetBasis[] };
export type SuggestedMetadata = {
  readonly tags: readonly Suggested<ConfirmedMetadata['tags'][number]>[];
  readonly solutions: readonly Suggested<ConfirmedMetadata['solutions'][number]>[];
  readonly hint_ladder?: Suggested<NonNullable<ConfirmedMetadata['hint_ladder']>>;
};

function merge<Field extends JsonObject>(approved: readonly Field[], suggested: readonly Suggested<Field>[], key: (value: Field) => string) {
  const approvedByKey = new Map(approved.map(value => [key(value), value]));
  const additions: Suggested<Field>[] = [];
  const proposals: Suggested<Field>[] = [];
  for (const suggestion of suggested) {
    const previous = approvedByKey.get(key(suggestion));
    if (previous === undefined) additions.push(suggestion);
    else {
      const { basis: _, verification: __, ...payload } = suggestion;
      if (!sameEffectInput(previous, payload)) proposals.push(suggestion);
    }
  }
  return { additions, proposals };
}

export function projectQuestionMeta(
  draft: QuestionMetaDraft, gardening: GardeningStatus, suggested: SuggestedMetadata = { tags: [], solutions: [] },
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
