import {
  deletionState, readFactRevHistory, readFactsWithRevs, type ReadTransaction, type Tick,
} from '@mangekyo/kernel/host-api';
import { ownWordsClaimTypes } from '@mangekyo/module-activity/views/takeaway-values';
import { claimType } from '@mangekyo/module-companion/views/claim';
import { memoryAssertionType } from '@mangekyo/module-companion/views/memory-assertion';
import { learnerPreferenceType } from '@mangekyo/module-learner/views/understanding';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { claimAnchorOf } from '../knowledge/personal-takeaways.ts';
import { activityTargets, type eligibleExtraction } from '../knowledge/understanding-read.ts';

type Activity = NonNullable<Awaited<ReturnType<typeof eligibleExtraction>>>;
type Ref = { id: string };
type Boundary = {
  scope?: {
    object?: string; anchor?: { paperId: string; itemId: string };
    context?: string; subject?: string; activity?: string;
  };
  evidence_refs?: (Ref & { anchor?: string })[];
  evidence?: (Ref & { itemId?: string })[];
  links?: Ref[];
  source?: Ref;
  supersedes?: Ref;
  belief?: { turn?: string; supersedes?: Ref };
  category?: string;
  kind?: string;
  text?: string;
};

const knownActivities = new Set(['page', 'notes', 'attempt', 'posttest', 'conversation', 'intake', 'artifact', 'feedback']);

// Keep governance data local. Only admitted activity fragments can enter the model request.
export async function extractionGovernance(tx: ReadTransaction, source: Activity, publicationTick?: Tick) {
  const [held, rows, erased, targets] = await Promise.all([
    listMemoryHolds(tx),
    readFactsWithRevs(tx, {
      types: [...ownWordsClaimTypes, memoryAssertionType, learnerPreferenceType],
      includeRetracted: true, includeTombstoned: true,
    }),
    deletionState(tx),
    activityTargets(tx, source),
  ]);
  const blocked = new Set(held);
  const excluded = new Set<string>();
  const exclude = (id: string, anchor?: string) => {
    if (anchor) excluded.add(id + ':' + anchor);
    else blocked.add(id);
  };
  const preferences: NonNullable<Boundary['scope']>[] = [];
  const texts = new Set<string>();
  const since = BigInt(source.born);
  // Physically erased facts retain neither type nor scope. Only newer sources can rule out overlap.
  const retained = new Set<string>(rows.filter(row => row.tombstoned).map(row => row.id));
  const watermark = BigInt(erased.tombstones.find(row => !retained.has(row.id))?.generation ?? 0);
  let unresolved = false;
  // A retraction has no payload. Resolve its former scope without reopening it for model use.
  const retracted = rows.filter(row => row.retractedRev !== null).map(row => row.id);
  const history = retracted.length ? await readFactRevHistory(tx, { factIds: retracted, kind: 'value' }) : [];
  const former = new Map(history.map(row => [row.factId, row.data]));
  for (const row of rows) {
    const data = (row.data ?? former.get(row.id)) as Boundary | undefined;
    if (row.type === claimType) {
      if (data?.source) blocked.add(data.source.id);
      for (const ref of data?.evidence_refs ?? []) exclude(ref.id, ref.anchor);
    }
    const managed = row.author === 'learner' && BigInt(row.changedTick) > since;
    const inactive = held.has(row.id) || row.tombstoned || row.retractedRev !== null;
    const preference = row.type === learnerPreferenceType ||
      data?.category === 'preference' || data?.kind === 'preference';
    // The post-write check sees this transaction's new assertions. They cannot veto their own publication.
    const justPublished = row.type === memoryAssertionType && row.createdTick === publicationTick;
    if (preference && data && !justPublished) preferences.push(data.scope ?? {});
    if (row.type !== learnerPreferenceType && !managed && !inactive) continue;
    blocked.add(row.id);
    if (!data) {
      unresolved = true;
      continue;
    }
    for (const target of [data.supersedes?.id, data.belief?.supersedes?.id, data.belief?.turn]) {
      if (target) blocked.add(target);
    }
    const scope = data.scope;
    if (!preference && data.text && !scope?.object) texts.add(data.text);
    if (scope?.anchor) {
      const anchor = claimAnchorOf(data);
      if (!anchor) unresolved = true;
      else {
        exclude(anchor.attemptId, anchor.itemId);
        exclude(anchor.paperId, anchor.itemId);
        if (anchor.conceptId) blocked.add(anchor.conceptId);
      }
    } else if (scope?.object && (!preference || inactive)) blocked.add(scope.object);
    for (const ref of data.links ?? []) blocked.add(ref.id);
    if (row.type !== claimType) for (const ref of data.evidence_refs ?? []) exclude(ref.id, ref.anchor);
    for (const ref of data.evidence ?? []) exclude(ref.id, ref.itemId);
  }
  const allowsCitation = (activity: Activity, resolved: typeof targets, anchor: string) => {
    const target = resolved.get(anchor);
    if (!target || unresolved || watermark > BigInt(activity.born)) return false;
    for (const key of target.slots) if (excluded.has(key)) return false;
    for (const id of target.ids) if (blocked.has(id)) return false;
    return true;
  };
  const fragments = source.fragments.filter(f => allowsCitation(source, targets, f.anchor));
  return {
    fragments,
    blocked,
    async allowsCitations(activities: Activity[], refs: readonly { anchor: string }[]) {
      if (activities.length !== refs.length) return false;
      for (const [i, activity] of activities.entries()) {
        if (!allowsCitation(activity, await activityTargets(tx, activity), refs[i]!.anchor)) return false;
      }
      return true;
    },
    allows(text: string, preference: boolean, anchor?: string) {
      const candidates = fragments.filter(f => anchor === undefined || anchor === f.anchor);
      if (!candidates.length || texts.has(text)) return false;
      if (!preference) return true;
      return candidates.every(fragment => {
        const target = targets.get(fragment.anchor)!;
        return !preferences.some(scope =>
          (!scope.object || target.ids.has(scope.object)) && (!scope.context || target.ids.has(scope.context)) &&
          (!scope.subject || !target.subjects.size || target.subjects.has(scope.subject)) &&
          (!scope.activity || !knownActivities.has(scope.activity) || target.activities.has(scope.activity)));
      });
    },
  };
}
