import { readFactRevHistory, readFactsWithRevs, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { claimType } from '@mangekyo/module-companion/views/claim';
import { memoryAssertionType } from '@mangekyo/module-companion/views/memory-assertion';
import { learnerPreferenceType } from '@mangekyo/module-learner/views/understanding';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import type { eligibleExtraction } from '../knowledge/understanding-read.ts';

type Activity = NonNullable<Awaited<ReturnType<typeof eligibleExtraction>>>;
type Ref = { id: string };
type Boundary = {
  scope?: {
    object?: string; basis?: Ref[]; anchor?: { itemId: string };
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

function activityTargets(source: Activity, anchor?: string) {
  const item = source.fact.value as {
    sessionId?: string; currentObject?: Ref; paperId?: string; subject?: string;
    paper?: { materialId?: string; questions: { id: string; conceptIds?: string[]; sourceQuestionRef?: Ref }[] };
  };
  const question = item.paper?.questions.find(q => q.id === anchor);
  const ids = new Set(source.basis.map(ref => ref.id));
  for (const id of [
    item.sessionId, item.currentObject?.id, item.paperId, item.paper?.materialId,
    question?.sourceQuestionRef?.id, ...question?.conceptIds ?? [],
  ]) {
    if (id) ids.add(id);
  }
  return { ids, subject: item.subject };
}

// Keep governance data local. Only admitted activity fragments can enter the model request.
export async function extractionGovernance(tx: ReadTransaction, source: Activity) {
  const [held, rows] = await Promise.all([
    listMemoryHolds(tx),
    readFactsWithRevs(tx, {
      types: [claimType, memoryAssertionType, learnerPreferenceType],
      includeRetracted: true, includeTombstoned: true,
    }),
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
    if (!managed && !held.has(row.id) && !row.tombstoned && row.retractedRev === null) continue;
    blocked.add(row.id);
    if (!data) continue;
    for (const target of [data.supersedes?.id, data.belief?.supersedes?.id, data.belief?.turn]) {
      if (target) blocked.add(target);
    }
    const scope = data.scope;
    if (row.type === learnerPreferenceType || data.category === 'preference' || data.kind === 'preference') {
      preferences.push(scope ?? {});
    } else if (data.text && !scope?.object) texts.add(data.text);
    if (scope?.object) {
      if (scope.anchor) {
        const attempt = scope.basis?.at(-1);
        if (attempt) exclude(attempt.id, scope.anchor.itemId);
        if (scope.object !== attempt?.id) blocked.add(scope.object);
      } else blocked.add(scope.object);
    }
    for (const ref of data.links ?? []) blocked.add(ref.id);
    if (row.type !== claimType) for (const ref of data.evidence_refs ?? []) exclude(ref.id, ref.anchor);
    for (const ref of data.evidence ?? []) exclude(ref.id, ref.itemId);
  }
  const allowsCitation = (activity: Activity, anchor: string) => {
    if (excluded.has(activity.ref.id + ':' + anchor)) return false;
    for (const id of activityTargets(activity, anchor).ids) if (blocked.has(id)) return false;
    return true;
  };
  return {
    fragments: source.fragments.filter(f => allowsCitation(source, f.anchor)),
    blocked,
    allowsCitation,
    allows(text: string, preference: boolean, anchor?: string) {
      if (texts.has(text)) return false;
      if (!preference) return true;
      const { ids, subject } = activityTargets(source, anchor);
      return !preferences.some(scope =>
        (!scope.object || ids.has(scope.object)) && (!scope.context || ids.has(scope.context)) &&
        (!scope.subject || scope.subject === subject) && (!scope.activity || scope.activity === source.kind));
    },
  };
}
