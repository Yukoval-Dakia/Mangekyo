import {
  canonicalJsonString, conceptIdentities, derivationId, listLiveFactRows, listSlotStates, parseManifest,
  readConceptCheckpoints,
  stableId, verifyManifestAuth, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import {
  workbookFormalAssessmentType, workbookRubricAssessmentType,
} from '@mangekyo/module-activity/views/workbook-values';
import { mistakeCrystalType } from '@mangekyo/module-companion/views/mistake-crystal-def';
import { rec, str } from '@mangekyo/module-learner/views/mastery';
import { misconceptionType } from '@mangekyo/module-learner/views/misconception';
import { misconceptionPatternType } from '@mangekyo/module-learner/views/misconception-pattern';
import {
  isMisconceptionStateValue, misconceptionStateDeriver, misconceptionStateType,
} from '@mangekyo/module-learner/views/misconception-state';

const roots = [misconceptionPatternType, misconceptionType];
const assessments = [
  'learner.workbookAppealGrade', 'activity.workbookFormalAssessment',
  'activity.workbookRubricAssessment', 'activity.workbookCorrection',
];
const compatibility = [mistakeCrystalType, 'companion.memoryAssertion'];
export const misconceptionRoots = [...roots, ...compatibility];

export async function readGradeSlots(tx: ReadTransaction) {
  const slots = await listSlotStates(tx, {
    slotTypes: [workbookRubricAssessmentType, workbookFormalAssessmentType],
  });
  return slots.filter(slot => slot.currentId || slot.lastId);
}

// Bind the complete ledger identity set to the selected derivation. A missing member, a
// truncated pointer list or a same-size substitution cannot certify a partial concept.
function conceptCoverage(
  rows: Awaited<ReturnType<typeof conceptIdentities>>, slots: Awaited<ReturnType<typeof readGradeSlots>>,
) {
  // Final grades may have no pointer. Bind the same selections used to discover those attempts on read.
  const grades = stableId(canonicalJsonString(slots.map(s =>
    [s.slotType, s.slotKey, s.currentId, s.lastId, s.changedTick, s.scopeKeys])));
  const groups = new Map<string, string[]>();
  for (const row of rows) {
    if (!roots.includes(row.type)) continue;
    const key = str(row.concept);
    const group = groups.get(key) ?? [];
    group.push(JSON.stringify([row.type, row.id, row.currentRev, row.accessEpoch]));
    groups.set(key, group);
  }
  return new Map([...groups].map(([key, members]) => [key, stableId(key, JSON.stringify(members.sort()), grades)]));
}

export const readConceptCoverage = async (tx: ReadTransaction, concepts: readonly string[]) =>
  conceptCoverage(await conceptIdentities(tx, roots, concepts), await readGradeSlots(tx));

export const checkpointId = (key: string, manifest: unknown, value: unknown, coverage: string) =>
  derivationId(stableId(
    misconceptionStateDeriver, key, canonicalJsonString(manifest), canonicalJsonString(value), coverage,
  ));

export async function readMisconceptionCheckpoint(tx: ReadTransaction, requested: readonly string[]) {
  const concepts = [...new Set(requested)];
  if (!concepts.length) return;
  const states = await readConceptCheckpoints(
    tx, misconceptionStateType, misconceptionStateDeriver, concepts, roots, assessments,
  );
  if (concepts.some(id => !states.some(s => s.concept === id))) return;
  // Supersession can cross concept and purpose boundaries. Keep compatibility inputs in
  // the original database order, including storage-only corrections to old assertions.
  const ids = new Set(states.flatMap(s => s.roots));
  for (const row of await conceptIdentities(tx, compatibility, concepts, true)) ids.add(row.id);
  const live = await listLiveFactRows(tx, { ids: [...ids], types: misconceptionRoots, order: 'changed_desc' });
  const slotsForGrades = await readGradeSlots(tx);
  const identities = live.map(row => ({ ...row, concept: str(rec(row.data).conceptId) }));
  const coverage = conceptCoverage(identities, slotsForGrades);
  const requests = [];
  for (const state of states) {
    const proof = coverage.get(state.concept);
    const value = rec(state.value).value;
    if (!proof || !isMisconceptionStateValue(value) || value.patternId !== state.slotKey ||
        value.conceptId !== state.concept || value.evidenceWatermark !== state.gatherTick ||
        checkpointId(state.slotKey, state.manifest, state.value, proof) !== state.id) return;
    const manifest = parseManifest(state.manifest);
    if (manifest.learner !== tx.learner || manifest.gatherTick !== state.gatherTick) return;
    requests.push({ manifest });
  }
  const barrier = await verifyManifestAuth(tx, requests);
  if (barrier.verdicts.some(v => v.kind !== 'valid' || v.freshness !== 'current')) return;
  return { live, states, slotsForGrades };
}
