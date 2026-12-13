import {
  factId, isFactReadDenied, parseManifest, readFactsWithRevs, readLearnerClock, readSlotDerivations, snapshotFactReaders,
  type Db, type FactId, type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { busWitnessOf, openFrozenPreSubmitPaper } from '@mangekyo/module-activity/views/pre-submit-revision';
import { isPracticeWorkbookTx } from '@mangekyo/module-activity/views/workbook-operations';
import {
  workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType, type WorkbookQuestion,
} from '@mangekyo/module-activity/views/workbook-values';
import { readCarePause } from '@mangekyo/module-companion/views/care-pause';
import { faultPatternCheck } from '@mangekyo/module-companion/views/fault-pattern';
import { readMistakeCrystals } from '@mangekyo/module-companion/views/mistake-crystal-read';
import { isModelCompetitionOutput, modelCompetitionDeriver, modelCompetitionType } from '@mangekyo/module-learner/views/model-competition';
import {
  advanceCompetitionLoad, competitionSignature, projectModelCompetitionView, projectPreSubmitInhibitionCue,
} from '@mangekyo/module-learner/views/model-competition-engine';
import { stableId, storageRead, studioHost } from '../core/identity.ts';
import { trySync } from '../core/read-support.ts';
import {
  competitionPassReader, competitionQuestionKey, expandChallengeSet, unspoiledVariantNeighbors, workbookCompetitionLoad,
} from '../knowledge/competition-evidence.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { studioWorkbookEvidence } from '../knowledge/posttest-reads.ts';
import { openKnowledgeEdge } from '../knowledge/source-read.ts';
import { openStrategicAlignment } from '../knowledge/strategic-alignment.ts';
import { manifestValidFor, openFact } from './shared.ts';

async function competitionFor(
  tx: ReadTransaction, conceptId: string, mayUse: (fact: FactSnapshot) => boolean,
  variantNeighbors: ReadonlyMap<string, readonly string[]>,
) {
  const read = snapshotFactReaders(tx)('teaching', mayUse);
  const concept = await openFact(read, factId(conceptId));
  if (!concept || !['content.asset', 'activity.workspaceEntry'].includes(concept.type)) return;
  const [slot] = await readSlotDerivations(tx, {
    slotTypes: [modelCompetitionType], slotKey: conceptId, derivers: [modelCompetitionDeriver],
    lifecycles: ['effective'], onlyLive: true, currentOnly: true, limit: 1,
  });
  if (!slot || !isModelCompetitionOutput(slot.value) || slot.value.state !== 'observed') return;
  const manifest = parseManifest(slot.manifest);
  if (!await manifestValidFor(tx, manifest, 'teaching', true)) return;
  const refs = manifest.inputs.filter(input => input.kind === 'fact');
  if (!refs.length || refs.length !== manifest.inputs.length) return;
  const view = projectModelCompetitionView(slot.value);
  if (!view.evidenceRefs.every(e => refs.some(ref => ref.id === e.id && ref.rev === e.rev))) return;
  await read.preloadFollowing(refs.map(ref => ref.id));
  for (const ref of refs) {
    const source = await openFact(read, ref.id);
    if (source?.type !== workbookAttemptType || source.ref.rev !== ref.rev || source.accessEpoch !== ref.accessEpoch) return;
  }
  const { crystals } = await readMistakeCrystals(tx, mayUse, [conceptId]);
  for (const { value } of crystals) {
    const signature = competitionSignature(value.patternKey);
    if (!view.competingModels.some(model => model.model_id === signature)) continue;
    const tenSecondCheck = faultPatternCheck(value.rule);
    if (!tenSecondCheck) continue;
    const challenges = new Set<string>();
    let valid = true;
    for (const ref of value.sourceRefs) {
      const source = await openFact(read, ref.id, { mode: 'pinned', rev: ref.rev });
      const attempt = source && trySync(() => workbookAttempt(source.value));
      const question = attempt?.paper.questions.find(q => q.id === ref.itemId);
      const grade = attempt?.feedback.find(f => f.questionId === ref.itemId);
      if (source?.type !== workbookAttemptType || source.accessEpoch !== ref.accessEpoch || !question ||
          !grade || (grade.result !== 'incorrect' && grade.result !== 'partial')) {
        valid = false;
        break;
      }
      const key = competitionQuestionKey(question);
      if (key && grade.result === 'incorrect' && view.evidenceRefs.some(e => e.id === ref.id && e.rev === ref.rev)) challenges.add(key);
    }
    if (valid && challenges.size) {
      return { view, tenSecondCheck, challenges: expandChallengeSet(challenges, variantNeighbors), gatherTick: slot.gatherTick };
    }
  }
  return undefined;
}

function overlapsAnswer(question: WorkbookQuestion, check: string) {
  const compact = (s: string) => s.normalize('NFKC').replace(/[\s\p{P}]/gu, '');
  const options = question.prompt.split(/[A-H][.、．)）:：]/u).slice(1);
  const answers = question.kind === 'exact' ? question.answers : [];
  return [...options, ...answers].some(value => compact(value) && compact(check).includes(compact(value)));
}

export function workbookInhibition(db: Db) {
  const host = studioHost(db);
  const strategic = openStrategicAlignment(db);
  async function project(tx: ReadTransaction, paperId: FactId, rev: number, itemId?: string, submission?: FactId) {
    const held = await listMemoryHolds(tx);
    const mayUse = (fact: FactSnapshot) => !held.has(fact.ref.id) &&
      !fact.purpose.some(p => /^(?:turn[-_]only|save_only|ephemeral_24h)(?:$|:)/u.test(p));
    const read = snapshotFactReaders(tx)('teaching', mayUse);
    const paperFact = await openFact(read, paperId);
    if (paperFact?.type !== workbookPaperType || paperFact.ref.rev !== rev) return;
    const paper = workbookPaper(paperFact.value);
    const examMode = await isPracticeWorkbookTx(tx, paperId);
    const carePaused = (await readCarePause(storageRead(tx), factId(stableId('care-pause', tx.learner)))).active;
    if (examMode || carePaused) return;
    const observedThrough = await readLearnerClock(tx);
    const evidence = studioWorkbookEvidence('teaching', mayUse);
    const opened = await openFrozenPreSubmitPaper({
      tx, read, purpose: 'teaching', observedThrough, witness: busWitnessOf(paperFact, 'following'),
      isDenied: isFactReadDenied,
      readConceptLinks: source => evidence.readItemConceptLinks(tx, source, observedThrough, id =>
        openKnowledgeEdge(tx, id, { recipient: 'workspace', purpose: 'teaching', maySend: mayUse }),
      ),
    });
    if (!opened) return;
    // Only a newly committed submission may use its own grade for immediate feedback. Never reopen history this way.
    const fresh = submission && await openFact(storageRead(tx), submission);
    const attempt = fresh?.type === workbookAttemptType ? workbookAttempt(fresh.value) : undefined;
    if (submission && (attempt?.paperId !== paperId || attempt.paperRev !== rev)) return;
    const calmShieldActive = (await strategic.getAlignmentInTx(tx)).campaignArc.policy.calmShield;
    if (calmShieldActive) return;
    const pass = competitionPassReader(tx);
    const variantNeighbors = await unspoiledVariantNeighbors(tx, { purpose: 'teaching', maySend: mayUse });
    const byConcept = new Map<string, ReturnType<typeof competitionFor>>();
    for (const [index, question] of paper.questions.entries()) {
      if (itemId && itemId !== question.id) continue;
      if (attempt && !attempt.feedback.some(f => f.questionId === question.id && f.result === 'correct')) continue;
      const concepts = new Set([...(question.conceptIds ?? []), ...(opened.items[index]?.conceptIds ?? [])]);
      const isHighLoad = workbookCompetitionLoad(paper, question.id, concepts.size, Boolean(attempt?.pacing)) === 'high_load';
      if (submission && !isHighLoad) continue;
      for (const concept of concepts) {
        if (!byConcept.has(concept)) byConcept.set(concept, competitionFor(tx, concept, mayUse, variantNeighbors));
        const pattern = await byConcept.get(concept);
        if (!pattern || overlapsAnswer(question, pattern.tenSecondCheck)) continue;
        // During scheduler debounce, a newer submission can only veto a stale cue, never supply teaching copy.
        const pending = await readFactsWithRevs(tx, {
          types: [workbookAttemptType], purpose: 'storage', afterChangedTick: pattern.gatherTick, limit: 81,
        });
        if (pending.length > 80 || pending.some(row => {
          if (row.id === submission || BigInt(row.createdTick) <= BigInt(pattern.gatherTick)) return false;
          const latest = trySync(() => workbookAttempt(row.data));
          return !latest || latest.paper.questions.some(q => pattern.challenges.has(competitionQuestionKey(q) ?? ''));
        })) continue;
        const { view, tenSecondCheck } = pattern;
        const options = { tenSecondCheck, isHighLoad, examMode, carePaused, calmShieldActive };
        let cue = projectPreSubmitInhibitionCue(view, options);
        if (attempt && fresh) {
          const key = competitionQuestionKey(question);
          if (!key || !pattern.challenges.has(key) || !await pass(fresh.ref, attempt, question.id)) continue;
          const next = advanceCompetitionLoad(view, 'pass', isHighLoad);
          cue = projectPreSubmitInhibitionCue({ state: view.state, loadStatus: next.loadStatus }, {
            ...options, previous: view, independentPass: true,
          });
        }
        if (!cue || cue.justGraduated !== Boolean(submission)) continue;
        return { ...cue, itemId: question.id };
      }
    }
    return undefined;
  }
  return {
    before: (id: FactId, rev: number, itemId: string) =>
      host.snapshot(tx => project(tx, id, rev, itemId)).then(cue => cue ?? null).catch(() => null),
    feedback: (id: FactId, rev: number, attemptId: FactId) =>
      host.snapshot(tx => project(tx, id, rev, undefined, attemptId)).catch(() => undefined),
  };
}
