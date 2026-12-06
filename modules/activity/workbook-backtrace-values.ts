import {
  factId, type BusWitness, type FactId, type FactRef, type FactSnapshot, type ReadContext, type Revision, type Tick,
} from '@mangekyo/kernel';
import { readActivitySubmissionBirth, type ActivityEvidenceReadScope } from './evidence-read.ts';
import { reopenControlledHelpBasis } from './help-exposure-values.ts';
import { recordedWorkbookForecast } from './retention-history.ts';
import { posttestIssuanceType, posttestSubmissionType, type posttestIssuance, type RetentionWindow } from './views/retention-posttest.ts';
import { busWitnessOf, pushToMap } from './validation.ts';
import { sameWorkbookJson, workbookAttempt, workbookAttemptType, type WorkbookPaper } from './views/workbook-values.ts';

type Attempt = { submission: FactRef; item: { paper: FactRef; itemId: string }; occurredAt: string; admittedAt: Tick };
type FollowupInput = {
  window: RetentionWindow; target: { condition: string; paper: Pick<FactRef, 'id' | 'rev'>; itemId: string };
  observedThrough: Tick;
  observations: readonly { submission: Pick<FactRef, 'id' | 'rev'>; exposure: { kind: string }; result: string }[];
};
type Reader = Pick<ReadContext, 'fact'>;
type ConceptLink = { conceptId: string; opened: readonly (readonly [FactSnapshot, ('pinned' | 'following' | undefined)?])[] };
export type WorkbookTraceQuestionRef = { id: string; rev: number };
export type WorkbookTraceProof = { text: string; content: { id: FactId; rev: Revision }; witnesses: readonly BusWitness[] };
export class WorkbookTraceReadError extends Error {}

export function isFrozenWorkbookFollowup(
  input: FollowupInput, release: ReturnType<typeof posttestIssuance>, earlier: Attempt, later: Attempt,
) {
  const { scheduledAt, through, requestedAt } = input.window;
  return Boolean(
    scheduledAt && scheduledAt > requestedAt && scheduledAt > earlier.occurredAt &&
    scheduledAt <= release.startedAt && through === release.through &&
    BigInt(earlier.admittedAt) <= BigInt(input.observedThrough) && BigInt(later.admittedAt) > BigInt(release.effectiveTick) &&
    input.target.condition === 'same-item' && input.target.paper.id === later.item.paper.id &&
    input.target.paper.rev === later.item.paper.rev && input.target.itemId === later.item.itemId &&
    input.observations.some(o => o.submission.id === earlier.submission.id && o.submission.rev === earlier.submission.rev &&
      o.exposure.kind === 'independent' && o.result === 'correct'),
  );
}

export function workbookTraceOtherQuestion(
  from: WorkbookTraceQuestionRef, to: WorkbookTraceQuestionRef, question: WorkbookTraceQuestionRef,
) {
  const same = (ref: WorkbookTraceQuestionRef) => ref.id === question.id && ref.rev === question.rev;
  const other = same(from) ? to : same(to) ? from : undefined;
  return other?.id === question.id ? undefined : other;
}

export function workbookWitnessReader(
  read: Reader, tx: Pick<ActivityEvidenceReadScope, 'learner'>, basis: readonly BusWitness[] = [],
) {
  const witnesses = new Map(basis.map(w => [JSON.stringify(w), w]));
  const traced: ReadContext = {
    async fact<Value>(id: Parameters<Reader['fact']>[0], options: Parameters<Reader['fact']>[1]) {
      const fact = await read.fact<Value>(id, options);
      if (fact.ref.learner !== tx.learner) throw new WorkbookTraceReadError();
      const witness = busWitnessOf(fact, options.mode);
      witnesses.set(JSON.stringify(witness), witness);
      return fact;
    },
    async slot() { throw new WorkbookTraceReadError(); },
    async range() { throw new WorkbookTraceReadError(); },
  };
  return { read: traced, witnesses: () => [...witnesses.values()] };
}

export async function selectWorkbookTrace(
  proofs: readonly WorkbookTraceProof[], read: Reader,
  isRemote: (fact: FactSnapshot) => boolean,
  choose: (proofs: readonly (readonly FactSnapshot[])[]) => Promise<number | undefined>,
  requested?: (proof: WorkbookTraceProof) => boolean,
) {
  const wanted = requested && proofs.find(requested);
  if (requested && !wanted) return;
  const groups = new Map<string, WorkbookTraceProof[]>();
  const identity = ({ content }: WorkbookTraceProof) => `${content.id}:${content.rev}`;
  for (const proof of proofs) {
    const key = identity(proof);
    if (!wanted || key !== identity(wanted) || proof === wanted) pushToMap(groups, key, proof);
  }
  const matches = await Promise.all([...groups.values()].map(async options => {
    const ranked = await Promise.all(options.map(async proof => {
      const facts = await Promise.all(proof.witnesses.filter(w => w.type === 'capture.source').map(w =>
        read.fact(w.id, w.mode === 'following' ? { mode: w.mode } : { mode: w.mode, rev: w.rev })));
      return { proof, pages: facts.filter(isRemote), key: JSON.stringify(proof.witnesses) };
    }));
    ranked.sort((a, b) => a.pages.length - b.pages.length || a.key.localeCompare(b.key));
    const selected = await choose(ranked.map(option => option.pages));
    return selected === undefined ? undefined : ranked[selected]!.proof;
  }));
  const valid = matches.filter(proof => proof !== undefined);
  return valid.length === 1 && (!wanted || valid[0] === wanted) ? valid[0] : undefined;
}

export function sharedWorkbookTraceConcepts(current: readonly ConceptLink[], prior: readonly ConceptLink[]) {
  const group = (links: readonly ConceptLink[]) => {
    const byId = new Map<string, ConceptLink[]>();
    links.forEach(link => pushToMap(byId, link.conceptId, link));
    return byId;
  };
  const left = group(current);
  const right = group(prior);
  return [...left.keys()].filter(id => right.has(id)).sort().map(id => ({ id, current: left.get(id)!, prior: right.get(id)! }));
}

export async function workbookTraceConceptProofs(
  tx: ActivityEvidenceReadScope, read: Reader,
  shared: ReturnType<typeof sharedWorkbookTraceConcepts>, unavailable: (error: unknown) => boolean,
) {
  const allowed = async (links: readonly ConceptLink[]) => {
    const proofs: (readonly BusWitness[])[] = [];
    for (const { opened } of links) {
      const witnesses = opened.map(([fact, mode]) => busWitnessOf(fact, mode ?? 'pinned'));
      try { if (await reopenControlledHelpBasis(read, tx.learner, witnesses)) proofs.push(witnesses); }
      catch (error) { if (!unavailable(error)) throw error; }
    }
    return proofs;
  };
  const proofs: BusWitness[][] = [];
  for (const { current, prior } of shared) {
    const [left, right] = await Promise.all([allowed(current), allowed(prior)]);
    proofs.push(...left.flatMap(a => right.map(b => [...a, ...b])));
  }
  return proofs;
}

export async function workbookTraceCutoff(
  tx: ActivityEvidenceReadScope, root: { target: { paper: WorkbookTraceQuestionRef }; paper: WorkbookPaper },
  ref: WorkbookTraceQuestionRef | undefined, read: Reader,
) {
  if (!ref) {
    const { rows: [row] } = await tx.query<{ tick: Tick }>(
      `SELECT born.tick::text FROM fact_revs born JOIN fact_revs frozen
         ON (frozen.learner_id,frozen.fact_id,frozen.rev)=(born.learner_id,born.fact_id,$3)
       WHERE born.learner_id=$1 AND born.fact_id=$2 AND born.rev=1 AND born.kind='value' AND born.data=frozen.data`,
      [tx.learner, root.target.paper.id, root.target.paper.rev],
    );
    return row && { observedThrough: row.tick, asOfAt: root.paper.savedAt };
  }
  const fact = await read.fact(factId(ref.id), { mode: 'pinned', rev: ref.rev as Revision });
  if (fact.type !== workbookAttemptType) return;
  const attempt = workbookAttempt(fact.value);
  const birth = await readActivitySubmissionBirth(tx, fact.ref, fact.type);
  if (attempt.paperId !== root.target.paper.id || !sameWorkbookJson(attempt.paper, root.paper) ||
      !birth?.unchanged || birth.submittedAt !== attempt.submittedAt) return;
  return { observedThrough: birth.tick, asOfAt: attempt.submittedAt, submissionId: fact.ref.id };
}

export async function earlierWorkbookTraceAttempts(
  tx: ActivityEvidenceReadScope, oldQuestion: WorkbookTraceQuestionRef, through: Tick,
) {
  return (await tx.query<{ paper: string; item: string; attempts: string[] }>(
    `SELECT i.data#>>'{paper,id}' AS paper,i.data->>'itemId' AS item,
       (array_agg(r.fact_id ORDER BY r.tick DESC,r.fact_id))[1:2] AS attempts
     FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,1)
     JOIN fact_revs i ON (i.learner_id,i.fact_id,i.rev)=(r.learner_id,r.data->>'paperId',1)
     JOIN facts issued ON (issued.learner_id,issued.id)=(i.learner_id,i.fact_id)
     WHERE f.learner_id=$1 AND f.type=$2 AND issued.type=$3 AND r.tick<$4
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.data#>'{paper,questions}') q
         WHERE q->>'id'=i.data->>'itemId' AND q->'sourceQuestionRef' @> $5::jsonb)
     GROUP BY 1,2 HAVING count(*)>=2 ORDER BY max(r.tick) DESC LIMIT 12`,
    [tx.learner, posttestSubmissionType, posttestIssuanceType, through, JSON.stringify({ id: oldQuestion.id, rev: oldQuestion.rev })],
  )).rows;
}

export async function readWorkbookFollowupForecast<Input, Method>(
  tx: ActivityEvidenceReadScope, issuance: ReturnType<typeof posttestIssuance>, slotType: string,
) {
  const row = await recordedWorkbookForecast(tx, slotType, issuance.forecastId);
  if (!row || row.slot_key !== issuance.forecastKey || row.effective_tick !== issuance.effectiveTick ||
      row.lifecycle !== 'effective' || row.invalidated_tick !== null || !row.scope_keys || !('sourceReconciliationKey' in row.scope_keys)) return;
  return { input: row.forecast.input as unknown as Input, method: row.forecast.method as unknown as Method, manifest: row.manifest };
}
