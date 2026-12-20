import {
  factId, isFactNotFound, isFactReadDenied, manifestFactInputs, parseManifest, readAvailable,
  readEffectiveDerivation, revisionsOnlyChangeGrants, revalidateManifest,
  type FactId, type FactSnapshot, type Json, type ReadContext, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { readClassroomCarePause } from '@mangekyo/module-activity/views/classroom-care-pause';
import { classroomFact, classroomType } from '@mangekyo/module-activity/views/classroom-values';
import { materialType } from '@mangekyo/module-activity/views/library-values';
import {
  mountedArtifactType, shadowObservation, shadowObservationType,
} from '@mangekyo/module-activity/views/shadow-observation-values';
import { isSourceFactId } from '@mangekyo/module-activity/views/source-values';
import { isOwnWordsClaim, ownWordsClaimType } from '@mangekyo/module-activity/views/takeaway-values';
import { studyTurn, studyTurnType } from '@mangekyo/module-activity/views/turn-values';
import { catchUnavailable, optionalRecord, tryOr } from '@mangekyo/module-activity/views/validation';
import { sameWorkbookCorrectionAttempt } from '@mangekyo/module-activity/views/workbook-correction';
import { workbookCorrection, workbookCorrectionType } from '@mangekyo/module-activity/views/workbook-correction-values';
import { workbookAttemptType, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import {
  memorizeFactTypes, postureFactTypes, selfEvaluationFactTypes, standingDirectiveFactType,
} from '@mangekyo/module-activity/views/workspace';
import { readCarePause } from '@mangekyo/module-companion/views/care-pause';
import { claimType, claimValue } from '@mangekyo/module-companion/views/claim';
import { standingDirective } from '@mangekyo/module-companion/views/standing-directive';
import { artifactMount } from '@mangekyo/module-content/views/artifact';
import { textbookPageFrom, textbookPageType } from '@mangekyo/module-content/views/textbook-page';
import cognitiveRebuttalFact from '@mangekyo/module-learner/facts/cognitive-rebuttal';
import studyMarkFact from '@mangekyo/module-learner/facts/study-mark';
import vocabCueFact from '@mangekyo/module-learner/facts/vocab-cue';
import vocabEncounterFact from '@mangekyo/module-learner/facts/vocab-encounter';
import workbookSelfEvaluationFact from '@mangekyo/module-learner/facts/workbook-self-evaluation';
import { cognitiveRebuttalType } from '@mangekyo/module-learner/views/cognitive-rebuttal-values';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { studyMarkType } from '@mangekyo/module-learner/views/study-mark-values';
import { learnerPreferenceType, textbookDogEarActivity } from '@mangekyo/module-learner/views/understanding';
import { vocabCueType } from '@mangekyo/module-learner/views/vocab-cue-values';
import { vocabEncounterType } from '@mangekyo/module-learner/views/vocab-encounter';
import { workbookSelfEvaluationType } from '@mangekyo/module-learner/views/workbook-review-values';
import {
  purpose as teachingPurpose, slotType, stableId, storageRead, teachingRead,
} from '../core/identity.ts';
import { isMaterialIntakePair, relatedIntakeId } from '../core/reading.ts';
import { openPersonalTakeawayScope } from './claim-evidence.ts';

const extendedRootTypes = new Set<string>([
  classroomType,
  workbookCorrectionType,
  cognitiveRebuttalType,
  ...selfEvaluationFactTypes,
  ownWordsClaimType,
  ...memorizeFactTypes,
  ...postureFactTypes,
  standingDirectiveFactType,
]);

export function acceptsExtendedSourceRoot({ type, value }: FactSnapshot): boolean {
  if (extendedRootTypes.has(type)) return true;
  if (type === claimType) return isOwnWordsClaim(value);
  if (type === learnerPreferenceType) {
    const scope = optionalRecord(optionalRecord(value)?.scope);
    return scope?.activity === textbookDogEarActivity;
  }
  return false;
}

export type ExtendedDomainVisitor = Readonly<{
  tx: ReadTransaction;
  recipient: 'learner' | 'workspace';
  purpose: string;
  reader: Pick<ReadContext, 'fact'>;
  isHeld(id: string): Promise<boolean>;
  heldFacts(): Promise<ReadonlySet<string>>;
  visit(id: string, rev?: Revision, ownerBasis?: string): Promise<FactSnapshot | undefined>;
  visitConcept(conceptId: string): Promise<boolean>;
  checkExternal(fact: FactSnapshot): Promise<boolean>;
  verifyAttemptSources(attempt: FactSnapshot, itemId?: string): Promise<boolean>;
}>;

async function verifyMaterialPair(v: ExtendedDomainVisitor, materialId: string): Promise<boolean> {
  if (await v.isHeld(materialId)) return false;
  const mat = await v.visit(materialId);
  if (mat?.type !== materialType) return false;
  const intakeId = relatedIntakeId(mat.ref.id);
  if (await v.isHeld(intakeId)) return false;
  const intake = await catchUnavailable(() => v.reader.fact(intakeId, { mode: 'following' }), isFactNotFound);
  if (!intake) return true;
  if (!isMaterialIntakePair(mat.ref.id, intake)) return false;
  return Boolean(await v.visit(intakeId));
}

async function verifyManifestInputs(
  v: ExtendedDomainVisitor, reader: Pick<ReadContext, 'fact'>, rawInputs: Parameters<typeof manifestFactInputs>[1],
): Promise<boolean> {
  const inputs = await manifestFactInputs(v.tx, rawInputs);
  for (const input of inputs) {
    if (await v.isHeld(input.id)) return false;
    const opened = await readAvailable(() =>
      reader.fact(input.id, { mode: 'pinned', rev: input.rev as Revision }),
    );
    if (!opened || isCuriosityIsolated(opened) || opened.accessEpoch !== input.accessEpoch) return false;
    if (!(await v.checkExternal(opened))) return false;
  }
  return true;
}

async function verifyClassroom(v: ExtendedDomainVisitor, fact: FactSnapshot): Promise<boolean> {
  if (isCuriosityIsolated(fact) || await v.isHeld(fact.ref.id)) return false;
  const room = tryOr(() => classroomFact(fact.value));
  if (!room) return false;
  if (v.recipient === 'workspace') {
    const { rows: [pause] } = await readClassroomCarePause(v.tx, slotType, room.sessionId);
    if (pause?.any) return false;
  }
  const classroomReader = v.recipient === 'learner' ? teachingRead(v.tx) : v.reader;
  const ownerTeaching = v.recipient === 'learner' ? teachingPurpose : undefined;
  const visitTeaching = (id: string, rev?: Revision) => v.visit(id, rev, ownerTeaching);
  if (await v.isHeld(room.sessionId)) return false;
  const originFact = await visitTeaching(room.sessionId);
  if (originFact?.type !== studyTurnType) return false;
  const origin = tryOr(() => studyTurn(originFact.value));
  if (!origin || !origin.classroom || origin.turnOnly) return false;
  if (origin.currentObject) {
    if (await v.isHeld(origin.currentObject.id)) return false;
    const target = await visitTeaching(origin.currentObject.id, origin.currentObject.rev as Revision);
    if (!target) return false;
  }
  for (const plan of room.plans) {
    if (await v.isHeld(plan.turnId)) return false;
    const turnFact = await visitTeaching(plan.turnId);
    if (turnFact?.type !== studyTurnType) return false;
    const parsedTurn = tryOr(() => studyTurn(turnFact.value));
    if (!parsedTurn || parsedTurn.turnOnly) return false;
    const row = await readEffectiveDerivation(v.tx, { slotType, slotKey: plan.turnId, id: plan.derivationId });
    if (!row?.value) return false;
    const manifest = tryOr(() => parseManifest(row.manifest));
    if (!manifest || manifest.purpose !== teachingPurpose) return false;
    if ((await revalidateManifest(v.tx, manifest)).kind !== 'valid') return false;
    if (!(await verifyManifestInputs(v, classroomReader, manifest.inputs))) return false;
  }
  const verifyRef = async (id: string, rev?: Revision) => {
    if (await v.isHeld(id)) return undefined;
    const opts = rev === undefined ? ({ mode: 'following' } as const) : ({ mode: 'pinned', rev } as const);
    const opened = await readAvailable(() => classroomReader.fact(factId(id), opts));
    if (!opened || isCuriosityIsolated(opened) || !(await v.checkExternal(opened))) return undefined;
    return opened;
  };
  if (room.handout?.reading) {
    const { ref, rev } = room.handout.reading;
    if (!(await verifyRef(ref, rev as Revision))) return false;
  }
  for (const block of room.handout?.blocks ?? []) {
    if (block.kind === 'question') {
      if (block.questionRef.source !== 'inline') {
        if (!(await verifyRef(block.questionRef.id, block.questionRef.rev))) return false;
      }
      if (block.submissionRef) {
        if (!(await verifyRef(block.submissionRef.id, block.submissionRef.rev))) return false;
      }
    } else if (block.kind === 'artifact' && block.mountId) {
      if (await v.isHeld(block.mountId)) return false;
      if (isSourceFactId(block.mountId)) {
        const mount = await verifyRef(block.mountId);
        if (!mount) return false;
        if (mount.type === mountedArtifactType) {
          const data = tryOr(() => artifactMount(mount.value));
          if (!data || await v.isHeld(data.turnId) || await v.isHeld(data.sessionId)) return false;
          if (!(await verifyRef(data.turnId))) return false;
          const manifest = tryOr(() => parseManifest(data.manifest));
          if (!manifest || !(await verifyManifestInputs(v, classroomReader, manifest.inputs))) return false;
        }
      }
    }
  }
  return true;
}

async function verifyCorrection(v: ExtendedDomainVisitor, fact: FactSnapshot): Promise<boolean> {
  if (isCuriosityIsolated(fact) || await v.isHeld(fact.ref.id)) return false;
  const corr = tryOr(() => workbookCorrection(fact.value));
  if (!corr || await v.isHeld(corr.paperId) || await v.isHeld(corr.attempt.id)) return false;
  const attempt = await v.visit(corr.attempt.id);
  if (attempt?.type !== workbookAttemptType) return false;
  const exact = sameWorkbookCorrectionAttempt({ ...corr, id: fact.ref.id }, attempt);
  if (!exact) {
    if (attempt.ref.rev < corr.attempt.rev) return false;
    const widened = await revisionsOnlyChangeGrants(
      v.tx, attempt.ref.id, corr.attempt.rev as Revision, attempt.ref.rev,
    );
    if (!widened) return false;
  }
  return v.verifyAttemptSources(attempt, corr.itemId);
}

async function verifyRebuttal(v: ExtendedDomainVisitor, fact: FactSnapshot): Promise<boolean> {
  if (isCuriosityIsolated(fact) || await v.isHeld(fact.ref.id)) return false;
  const data = tryOr(() => cognitiveRebuttalFact.schema.parse(fact.value));
  if (!data || await v.isHeld(data.conceptId) || !await v.visitConcept(data.conceptId)) return false;
  if (data.targetSubmissionId) {
    if (await v.isHeld(data.targetSubmissionId)) return false;
    const target = await v.visit(data.targetSubmissionId);
    if (!target) return false;
    if (target.type === workbookAttemptType && !await v.verifyAttemptSources(target)) return false;
  }
  return true;
}

async function verifyWorkbookSelfEval(v: ExtendedDomainVisitor, fact: FactSnapshot): Promise<boolean> {
  if (isCuriosityIsolated(fact) || await v.isHeld(fact.ref.id)) return false;
  const data = tryOr(() => workbookSelfEvaluationFact.schema.parse(fact.value));
  if (!data || await v.isHeld(data.paperId) || await v.isHeld(data.attemptId)) return false;
  const attempt = await v.visit(data.attemptId);
  if (attempt?.type !== workbookAttemptType) return false;
  if (attempt.ref.rev !== data.attemptRef.rev) {
    if (attempt.ref.rev < data.attemptRef.rev) return false;
    const widened = await revisionsOnlyChangeGrants(
      v.tx, attempt.ref.id, data.attemptRef.rev as Revision, attempt.ref.rev,
    );
    if (!widened) return false;
  }
  return v.verifyAttemptSources(attempt, data.itemId);
}

async function verifyShadowSelfEval(v: ExtendedDomainVisitor, fact: FactSnapshot): Promise<boolean> {
  if (isCuriosityIsolated(fact) || await v.isHeld(fact.ref.id)) return false;
  if (v.recipient === 'workspace') {
    const pauseId = factId(stableId('care-pause', v.tx.learner));
    const paused = (await readCarePause(storageRead(v.tx), pauseId, Date.now())).active;
    if (paused) return false;
  }
  const obs = tryOr(() => shadowObservation(fact.value));
  if (!obs?.selfAssessment || await v.isHeld(obs.mountId)) return false;
  const mount = await v.visit(obs.mountId);
  if (mount?.type !== mountedArtifactType || mount.ref.rev !== 1) return false;
  const data = tryOr(() => artifactMount(mount.value));
  if (!data || await v.isHeld(data.turnId) || await v.isHeld(data.sessionId)) return false;
  const turn = await v.visit(data.turnId);
  if (turn?.type !== studyTurnType) return false;
  const parsedTurn = tryOr(() => studyTurn(turn.value));
  if (!parsedTurn || parsedTurn.turnOnly || parsedTurn.sessionId !== data.sessionId) return false;
  const manifest = tryOr(() => parseManifest(data.manifest));
  if (!manifest) return false;
  const inputs = await manifestFactInputs(v.tx, manifest.inputs);
  for (const input of inputs) {
    if (await v.isHeld(input.id)) return false;
    const opened = await readAvailable(() => v.reader.fact(input.id, { mode: 'pinned', rev: input.rev as Revision }));
    if (!opened || opened.accessEpoch !== input.accessEpoch) return false;
  }
  return true;
}

async function verifyDogEar(v: ExtendedDomainVisitor, fact: FactSnapshot): Promise<boolean> {
  if (isCuriosityIsolated(fact) || await v.isHeld(fact.ref.id)) return false;
  const scope = optionalRecord(optionalRecord(fact.value)?.scope);
  if (scope?.activity !== textbookDogEarActivity) return false;
  if (typeof scope.context !== 'string' || typeof scope.subject !== 'string') return false;
  if (await v.isHeld(scope.context)) return false;
  const page = await v.visit(scope.context);
  if (page?.type !== textbookPageType) return false;
  return Boolean(tryOr(() => textbookPageFrom(page).blocks.some(b => b.id === scope.subject)));
}

async function verifyTakeaway(v: ExtendedDomainVisitor, fact: FactSnapshot): Promise<boolean> {
  if (isCuriosityIsolated(fact) || await v.isHeld(fact.ref.id) || !isOwnWordsClaim(fact.value)) return false;
  const parsed = tryOr(() => claimValue(fact.value));
  if (!parsed) return false;
  const held = await v.heldFacts();
  const takeawayReader: Pick<ReadContext, 'fact'> = {
    async fact<Value = Json>(id: FactId, opts: Parameters<ReadContext['fact']>[1]) {
      try {
        return await v.reader.fact<Value>(id, opts);
      } catch (error) {
        if (opts.mode !== 'pinned' || !isFactReadDenied(error) || error.reason !== 'purpose') throw error;
        const current = await v.reader.fact<Value>(id, { mode: 'following' });
        if (current.ref.rev <= opts.rev) throw error;
        if (!(await revisionsOnlyChangeGrants(v.tx, id, opts.rev, current.ref.rev))) throw error;
        return storageRead(v.tx).fact<Value>(id, opts);
      }
    },
  };
  const checked = await openPersonalTakeawayScope(v.tx, parsed, {
    claimId: fact.ref.id, readStorage: takeawayReader, held,
  });
  if (!checked.matched || !checked.objects?.length) return false;
  const anchorItemId = parsed.version === 1 && parsed.scope.kind === 'object' && 'anchor' in parsed.scope
    ? parsed.scope.anchor.itemId : undefined;
  for (const obj of checked.objects) {
    if (await v.isHeld(obj.ref.id)) return false;
    if (!await v.visit(obj.ref.id)) return false;
    if (obj.type === workbookAttemptType && !await v.verifyAttemptSources(obj, anchorItemId)) return false;
  }
  return true;
}

async function verifyStudyMark(v: ExtendedDomainVisitor, fact: FactSnapshot): Promise<boolean> {
  if (isCuriosityIsolated(fact) || await v.isHeld(fact.ref.id)) return false;
  const mark = tryOr(() => studyMarkFact.schema.parse(fact.value));
  if (!mark || mark.withdrawn) return false;
  if (mark.kind === 'material') return verifyMaterialPair(v, mark.materialId);
  if (await v.isHeld(mark.paperId)) return false;
  const paper = await v.visit(mark.paperId);
  if (paper?.type !== workbookPaperType) return false;
  if (mark.attemptId) {
    if (await v.isHeld(mark.attemptId)) return false;
    const attempt = await v.visit(mark.attemptId);
    if (attempt?.type !== workbookAttemptType) return false;
    return v.verifyAttemptSources(attempt, mark.questionId);
  }
  return true;
}

async function verifyVocabEncounter(v: ExtendedDomainVisitor, fact: FactSnapshot): Promise<boolean> {
  if (isCuriosityIsolated(fact) || await v.isHeld(fact.ref.id)) return false;
  const enc = tryOr(() => vocabEncounterFact.schema.parse(fact.value));
  if (!enc) return false;
  if (enc.conceptId && isSourceFactId(enc.conceptId)) {
    if (await v.isHeld(enc.conceptId) || !await v.visitConcept(enc.conceptId)) return false;
  }
  return true;
}

async function verifyVocabCue(v: ExtendedDomainVisitor, fact: FactSnapshot): Promise<boolean> {
  if (isCuriosityIsolated(fact) || await v.isHeld(fact.ref.id)) return false;
  const cue = tryOr(() => vocabCueFact.schema.parse(fact.value));
  if (!cue || cue.state === 'cleared') return false;
  return verifyMaterialPair(v, cue.materialId);
}

export async function verifyExtendedSourceBasis(
  v: ExtendedDomainVisitor, fact: FactSnapshot,
): Promise<boolean | undefined> {
  if (fact.type === classroomType) return verifyClassroom(v, fact);
  if (fact.type === workbookCorrectionType) return verifyCorrection(v, fact);
  if (fact.type === cognitiveRebuttalType) return verifyRebuttal(v, fact);
  if (fact.type === workbookSelfEvaluationType) return verifyWorkbookSelfEval(v, fact);
  if (fact.type === shadowObservationType) return verifyShadowSelfEval(v, fact);
  if (fact.type === learnerPreferenceType) return verifyDogEar(v, fact);
  if (fact.type === ownWordsClaimType || (fact.type === claimType && isOwnWordsClaim(fact.value))) {
    return verifyTakeaway(v, fact);
  }
  if (fact.type === studyMarkType) return verifyStudyMark(v, fact);
  if (fact.type === vocabEncounterType) return verifyVocabEncounter(v, fact);
  if (fact.type === vocabCueType) return verifyVocabCue(v, fact);
  if (postureFactTypes.includes(fact.type)) return !isCuriosityIsolated(fact) && !(await v.isHeld(fact.ref.id));
  if (fact.type === standingDirectiveFactType) {
    if (isCuriosityIsolated(fact) || await v.isHeld(fact.ref.id)) return false;
    return Boolean(tryOr(() => standingDirective(fact.value)));
  }
  return undefined;
}
