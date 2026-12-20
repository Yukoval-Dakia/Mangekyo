import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  createAuthorizedFactReader, factId, listLiveFactRows, readCommandsLog, readFactsWithRevs, readFactRevHistory,
  type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel';
import { readActiveTodos, readEdgeDirectory, type LiveFactRow, type TodoSpec } from '@mangekyo/kernel/host-api';
import { readActivitySubmissionBirth } from '@mangekyo/module-activity/views/learning-attempt-read';
import { artifactActionRecord } from '@mangekyo/module-activity/views/artifact-action-values';
import { organizerNote, organizerNoteType } from '@mangekyo/module-activity/views/organizer-note';
import { mountedArtifactType } from '@mangekyo/module-activity/views/shadow-observation-values';
import { sourceRefV1 } from '@mangekyo/module-activity/views/source-values';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { turnAllowsBackgroundUnderstanding } from '@mangekyo/module-activity/views/study-values';
import { optionalRecord, recordAt, tryOr } from '@mangekyo/module-activity/views/validation';
import { posttestSubmissionType, retentionPaperType } from '@mangekyo/module-activity/views/retention-posttest';
import {
  workbookAttempt, workbookAttemptType, workbookPaperType, type WorkbookQuestion,
} from '@mangekyo/module-activity/views/workbook-values';
import { intakeDocument, materialType } from '@mangekyo/module-capture/views/intake-document';
import {
  admittedActivityFragments, citeQuestion, hasLinkedAttempt, turnEvidenceType,
} from '@mangekyo/module-companion/views/activity-evidence';
import { researchPurpose, retentionReviewPermission } from '@mangekyo/module-companion/views/research';
import {
  extractionGoal, extractionKey, extractorProfile, opensCitation, type ActivityCitation,
} from '@mangekyo/module-companion/views/understanding';
import { textbookPageType } from '@mangekyo/module-content/views/textbook-page';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeType, parseKnowledgeEdge, workspaceEntryType } from '@mangekyo/module-content/views/knowledge-edge';
import { workspaceGrantChecker } from '../core/harness.ts';
import {
  confirmedTeachingMethod, learningToolsMethod, methodName, modelRecipientKey, purpose as teachingPurpose,
  slotType as teachingSlotType,
} from '../core/identity.ts';
import { textSlice } from '../core/reading.ts';
import { purposeAllows } from '../core/read-support.ts';
import { listCompletedCompanionTurns } from './companion-turn-reads.ts';
import { readCurrentLearningObject } from './current-learning-object.ts';
import { currentResearchSettings, whenAvailable } from './research-settings.ts';
import { openWorkbookQuestionSources, resolveSource, type WorkspaceSourceRecipient } from './source-read.ts';
import { undoTextbookCommand } from '../core/decisions.ts';

const companionTeachingMethods = [methodName, confirmedTeachingMethod, learningToolsMethod];

type WorkspaceWitness = { id: string; rev: number; epoch: string; type: string; mode: 'pinned' | 'following' };
const claimWitness = (fact: FactSnapshot) => ({ id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch });
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

const mayResearch: WorkspaceSourceRecipient = fact =>
  fact.type === turnEvidenceType ? turnAllowsBackgroundUnderstanding(fact) : purposeAllows(fact.purpose, researchPurpose);

async function learnerActivityOrigin(tx: ReadTransaction, id: string) {
  const [factRow] = await readFactsWithRevs(tx, { ids: [id], includeRetracted: true, includeTombstoned: true, limit: 1 });
  if (!factRow) return null;
  const textbook = factRow.type === textbookPageType;
  const revs = await readFactRevHistory(tx, { factIds: [id], ...(textbook ? {} : { rev: factRow.currentRev }) });
  const revByNum = new Map(revs.map(r => [r.rev, r]));
  let cur = revByNum.get(factRow.currentRev);
  if (!cur) return null;
  const cmdIds = [...new Set(revs.map(r => r.commandId))];
  const cmdById = new Map((await readCommandsLog(tx, { ids: cmdIds })).map(c => [c.id, c]));
  while (textbook) {
    const cmd = cmdById.get(cur.commandId);
    const cmdIn = typeof cmd?.input === 'string' ? JSON.parse(cmd.input) : cmd?.input;
    const prevRev = cmd?.type === undoTextbookCommand
      ? Number((cmdIn as { input?: { priorRev?: unknown } } | null)?.input?.priorRev)
      : cur.rev - 1;
    if (!Number.isInteger(prevRev) || prevRev >= cur.rev) break;
    const prev = revByNum.get(prevRev);
    if (!prev || prev.kind !== 'value' || !isDeepStrictEqual(prev.data, cur.data)) break;
    cur = prev;
  }
  if (cmdById.get(cur.commandId)?.type === undoTextbookCommand || cur.author !== 'learner') return null;
  return { author: cur.author, born: factRow.createdTick };
}

export async function openUnderstandingActivity(
  tx: ReadTransaction, id: string, activePurpose = researchPurpose, recipient?: WorkspaceSourceRecipient,
  item?: string, held?: ReadonlySet<string>,
) {
  const maySend = recipient ?? mayResearch;
  const restrict = (eligible: WorkspaceSourceRecipient) => Object.assign(
    (fact: FactSnapshot) => eligible(fact) && maySend(fact), maySend.recipientId ? { recipientId: maySend.recipientId } : {},
  );
  const allows = restrict(mayResearch);
  const fact = await whenAvailable(() => createAuthorizedFactReader(tx, activePurpose, allows).fact(factId(id), { mode: 'following' }));
  if (!fact) return null;
  const provenance = await learnerActivityOrigin(tx, id);
  if (!provenance) return null;
  const ref = claimWitness(fact);
  const basis: WorkspaceWitness[] = [{ id: ref.id, rev: ref.rev, epoch: ref.accessEpoch, type: fact.type, mode: 'following' }];
  const track = (source: FactSnapshot, mode: 'following' | 'pinned' = 'following') => {
    if (source.ref.id !== ref.id || source.ref.rev !== ref.rev) {
      basis.push({ id: source.ref.id, rev: source.ref.rev, epoch: source.accessEpoch, type: source.type, mode });
    }
  };
  const heldOpt = held ? { held } : {};
  const access = { recipient: 'workspace' as const, purpose: activePurpose, maySend: allows, track, ...heldOpt };
  if (fact.type === textbookPageType && !(await resolveSource(tx, id, access, 'following'))) return null;
  const explicit = restrict(dep => dep.purpose.includes(researchPurpose));
  const opened =
    item && recipient && fact.purpose.includes(researchPurpose) && fact.purpose.includes(activePurpose)
    && hasLinkedAttempt(fact)
      ? await openWorkbookQuestionSources(tx, fact, {
          purpose: researchPurpose, maySend: explicit, track, ...heldOpt,
        }, item)
      : undefined;
  if (item && !opened) return null;
  const dependencies = basis.slice(1);
  if (item && activePurpose !== researchPurpose) {
    basis.splice(1);
    if (!(await openWorkbookQuestionSources(tx, fact, {
      purpose: activePurpose, maySend, track, ...heldOpt,
    }, item))) return null;
  }
  if (dependencies.length) {
    const ids = new Set(dependencies.map(w => w.id));
    const types = [...new Set(dependencies.map(w => w.type))];
    const live = await listLiveFactRows(tx, { ids: [...ids], types, purpose: researchPurpose }, true);
    const allowed = live.filter(
      row => ids.has(row.id) && (!opened || (row.purpose.includes(researchPurpose) && row.purpose.includes(activePurpose))),
    );
    if (allowed.length !== ids.size) return null;
  }
  const basisDigest = dependencies.length ? sha256(JSON.stringify(dependencies)) : undefined;
  const activity = admittedActivityFragments(fact, item);
  if (!activity) return null;
  if (
    (fact.type === workbookAttemptType || fact.type === posttestSubmissionType) &&
    !(await readActivitySubmissionBirth(tx, fact.ref, fact.type))
  )
    return null;
  const fragments = activity.quoteOnly
    ? activity.fragments.map(f => ({ ...f, text: textSlice(f.text, 0, 1200).content }))
    : activity.fragments;
  return { ...activity, fact, ref, basis, basisDigest, fragments, paper: opened?.paper, ...provenance };
}

type Activity = NonNullable<Awaited<ReturnType<typeof openUnderstandingActivity>>>;
type Targets = {
  ids: Set<string>; slots: Set<string>; subjects: Set<string>; activities: Set<string>; required: Map<string, string>;
};
const localPurposes = ['storage', teachingPurpose, researchPurpose];
const mayReadSubjects = (row: LiveFactRow) =>
  row.purpose.includes('storage') || purposeAllows(row.purpose, researchPurpose);

function addSubjects(subjects: Set<string>, value: unknown) {
  const data = optionalRecord(value);
  for (const label of [data?.subject, data?.discipline, recordAt(data, 'scope')?.subject,
    recordAt(data, 'extraction', 'drafts')?.subject]) {
    if (typeof label === 'string' && label.trim()) subjects.add(label.trim());
  }
}

async function activityContext(tx: ReadTransaction, source: Activity) {
  const { fact, kind } = source;
  const common = new Set<string>(source.basis.map(w => w.id));
  const activities = new Set<string>([kind]);
  const required = new Map<string, string>();
  const subjects = new Set<string>();
  addSubjects(subjects, fact.value);
  addSubjects(subjects, optionalRecord(fact.value)?.paper);
  let turn = kind === 'conversation' ? studyTurn(fact.value) : undefined;
  let attempt = kind === 'attempt' || kind === 'posttest' ? workbookAttempt(fact.value) : undefined;
  let attemptId = fact.ref.id;
  let note = fact.type === organizerNoteType ? organizerNote(fact.value) : undefined;
  if (kind === 'notes') activities.add('page');
  if (kind === 'feedback') {
    const permission = retentionReviewPermission(fact.value);
    common.add(permission.key);
    common.add(permission.resultId);
  }
  if (kind === 'intake') required.set(intakeDocument(fact.value).materialId, materialType);
  if (kind === 'artifact') {
    const action = artifactActionRecord(fact.value);
    const [parent] = await listLiveFactRows(tx, { ids: [action.turnId], types: [turnEvidenceType], purposes: localPurposes });
    if (!parent) return;
    turn = tryOr(() => studyTurn(parent.data));
    if (!turn || turn.turnOnly || turn.sessionId !== action.sessionId) return;
    common.add(parent.id);
    required.set(action.mountId, mountedArtifactType);
  }
  if (turn) {
    const owner = (dep: FactSnapshot) => dep.ref.learner === tx.learner;
    common.add(turn.sessionId);
    if (turn.attachment) required.set(turn.attachment.id, materialType);
    if (turn.textbookAsk) {
      const { pageId, rev, accessEpoch } = turn.textbookAsk;
      let epoch: string | undefined;
      const page = await resolveSource(tx, pageId, {
        recipient: 'workspace', purpose: teachingPurpose, maySend: owner, ownerExternalRead: true,
        rootType: textbookPageType,
        track(dep) {
          if (dep.ref.id === pageId) epoch = dep.accessEpoch;
          required.set(dep.ref.id, dep.type);
        },
      }, 'following');
      if (!page || page.rev !== rev || epoch !== accessEpoch) return;
      activities.add('page');
    }
    const selection = turn.currentObject;
    if (selection) {
      const current = await readCurrentLearningObject(tx, selection, owner, true) ??
        await readCurrentLearningObject(tx, selection, owner, true, researchPurpose);
      if (!current || current.basisDigest !== selection.basisDigest) return;
      activities.add(selection.kind);
      common.add(current.root.id);
      if (!selection.itemId) {
        for (const ref of current.basis) common.add(ref.id);
      }
      const [root] = await listLiveFactRows(tx, { ids: [selection.id], purposes: localPurposes });
      if (!root || root.currentRev !== selection.rev) return;
      if (mayReadSubjects(root)) {
        addSubjects(subjects, root.data);
        addSubjects(subjects, optionalRecord(root.data)?.paper);
      }
      if (selection.kind === 'attempt') {
        attemptId = root.id;
        attempt = workbookAttempt(root.data);
      } else if (root.type === organizerNoteType) note = organizerNote(root.data);
    }
    if (activities.has('page')) activities.add('notes');
  }
  if (note?.source) required.set(note.source.id, materialType);
  if (attempt) {
    activities.add('attempt');
    required.set(attempt.paperId, kind === 'posttest' ? retentionPaperType : workbookPaperType);
    if (attempt.paper.materialId) required.set(attempt.paper.materialId, materialType);
  }
  return { common, activities, subjects, required, attemptId, attempt, selection: turn?.currentObject };
}

async function questionTargets(tx: ReadTransaction, q: WorkbookQuestion, required: Map<string, string>) {
  for (const id of q.conceptIds ?? []) required.set(id, 'concept');
  for (const ref of (q.kind === 'bank' ? q.sourceBasis : q.intakeBasis) ?? []) required.set(ref.id, ref.type);
  for (const material of q.sharedMaterials ?? []) {
    // Frozen bank materials carry id/rev/type only. Inline materials also include the epoch.
    const ref = sourceRefV1({ v: 1, fact: material.source, anchor: { kind: 'whole' } });
    if (!ref) return false;
    required.set(ref.fact.id, ref.fact.type);
  }
  if (!q.sourceQuestionRef) return true;
  const question = q.sourceQuestionRef.id;
  required.set(question, 'question');
  const incident = await readEdgeDirectory(tx, { anchors: [question], direction: 'both' });
  for (const side of ['from', 'to'] as const) {
    const other = side === 'from' ? 'to' : 'from';
    const edges = incident.filter(edge => recordAt(edge.data, side, 'sourceUse')?.id === question);
    for (const edge of edges) {
      if (optionalRecord(edge.data)?.kind !== 'targets_concept' && recordAt(edge.data, other)?.kind !== 'concept') continue;
      const link = tryOr(() => parseKnowledgeEdge(edge.data));
      if (!link || link[side].kind !== 'question' || link[other].kind !== 'concept') return false;
      required.set(edge.id, knowledgeEdgeType);
      required.set(link[other].sourceUse.id, 'concept');
    }
  }
  return true;
}

function matchesTarget(row: LiveFactRow, expected: string) {
  if (expected !== 'concept' && expected !== 'question') return row.type === expected;
  const value = optionalRecord(row.data);
  return (row.type === assetType || row.type === workspaceEntryType || row.type === 'content.knowledgeEntity') &&
    value?.kind === expected && value.merged_into == null && value.mergedInto == null;
}

// Local vetoes only. Never extend the citation basis or model payload with storage-only metadata.
export async function activityTargets(tx: ReadTransaction, source: Activity) {
  const targets = new Map<string, Targets>();
  const context = await activityContext(tx, source);
  if (!context) return targets;
  const { common, activities, subjects, attemptId, attempt, selection } = context;
  const dependencies = new Set<string>();
  for (const { anchor } of source.fragments) {
    const required = new Map(context.required);
    const slots = new Set([source.ref.id + ':' + anchor]);
    if (attempt) {
      const itemId = selection ? selection.itemId : anchor;
      const questions = attempt.paper.questions.filter(q =>
        (!itemId || q.id === itemId) && (!attempt.focusIds || attempt.focusIds.includes(q.id)));
      if (!questions.length) continue;
      let resolved = true;
      for (const q of questions) {
        slots.add(attemptId + ':' + q.id);
        slots.add(attempt.paperId + ':' + q.id);
        if (!(await questionTargets(tx, q, required))) {
          resolved = false;
          break;
        }
      }
      if (!resolved) continue;
    }
    for (const id of required.keys()) dependencies.add(id);
    targets.set(anchor, { ids: new Set([...common, ...required.keys()]), slots, activities, subjects: new Set(subjects), required });
  }
  const live = dependencies.size ? await listLiveFactRows(tx, {
    ids: [...dependencies], purposes: localPurposes,
  }) : [];
  const byId = new Map<string, LiveFactRow>(live.map(row => [row.id, row]));
  for (const [anchor, target] of targets) {
    for (const [id, expected] of target.required) {
      const row = byId.get(id);
      if (!row || !matchesTarget(row, expected)) {
        targets.delete(anchor);
        break;
      }
      if (mayReadSubjects(row)) addSubjects(target.subjects, row.data);
    }
  }
  return targets;
}

export async function openUnderstandingCitations(
  tx: ReadTransaction,
  refs: readonly ActivityCitation[],
  activePurpose?: string,
  maySend?: WorkspaceSourceRecipient,
  held?: ReadonlySet<string>,
) {
  const recipient = maySend ?? (activePurpose === 'storage' ? () => true : undefined);
  const sources = await Promise.all(
    refs.map(ref => openUnderstandingActivity(
      tx, ref.id, activePurpose, recipient, ref.question_evidence ? ref.anchor : undefined, held,
    )),
  );
  return sources.flatMap((source, i) => {
    const ref = refs[i]!;
    if (
      source &&
      JSON.stringify(citeQuestion(source, ref.anchor, ref.question_evidence?.recipient ?? '')) !== JSON.stringify(ref.question_evidence)
    ) {
      return [];
    }
    return source && source.basisDigest === ref.basis_digest && opensCitation(source, ref) ? [source] : [];
  });
}

export async function eligibleExtraction(
  tx: ReadTransaction,
  spec: TodoSpec,
  recipient?: WorkspaceSourceRecipient,
  budgetCap = 0,
  callerPurpose = researchPurpose,
) {
  const { id, revision, accessEpoch, anchor: item } = spec.sourceFactRev;
  if (
    spec.workerProfile !== extractorProfile ||
    spec.goal !== extractionGoal ||
    spec.budgetCap !== budgetCap ||
    spec.autonomyTier !== 2 ||
    spec.expiresAtMs <= Date.now()
  )
    return null;
  const source = await openUnderstandingActivity(tx, id, callerPurpose, recipient, item);
  if (
    !source ||
    source.ref.rev !== revision ||
    source.ref.accessEpoch !== accessEpoch ||
    spec.dedupKey !== extractionKey(id, source.quoteOnly ? 1 : revision, item)
  )
    return null;
  if (
    source.kind === 'conversation' &&
    (!source.quoteOnly || !(await listCompletedCompanionTurns(tx, teachingSlotType, companionTeachingMethods, id)).length)
  )
    return null;
  return source;
}

export async function readRadarTodo(tx: ReadTransaction, maySend: WorkspaceSourceRecipient, id?: string) {
  const recipient = maySend.recipientId;
  if (!recipient) return;
  const settings = await currentResearchSettings(tx);
  if (!settings?.enabled) return;
  const grantCurrent = workspaceGrantChecker();
  const teachingRecipient: WorkspaceSourceRecipient = fact => {
    if (fact.type !== turnEvidenceType || !fact.purpose.includes(teachingPurpose) || !maySend(fact)) return false;
    const turn = studyTurn(fact.value);
    return Boolean(
      turn.accountRevision &&
        turn.providerId &&
        turn.protocol &&
        turn.workspaceRevision &&
        modelRecipientKey(turn.providerId, turn.baseUrl, turn.protocol, turn.model, turn.workspaceRevision) === recipient,
    );
  };
  for await (const { spec, ...work } of readActiveTodos(tx, extractorProfile, id)) {
    const source = spec.sourceFactRev;
    if (
      spec.settingsRevision !== settings.revision ||
      spec.trigger.kind !== 'immediate' ||
      spec.refs.length ||
      source.anchor ||
      spec.parentTodoId
    ) {
      continue;
    }
    const eligible = await eligibleExtraction(tx, spec, teachingRecipient, 0, teachingPurpose);
    if (eligible?.kind !== 'conversation' || !(await grantCurrent(studyTurn(eligible.fact.value)))) continue;
    return {
      fact: eligible.fact,
      basis: { ...work, source, settingsRev: settings.revision, settingsEpoch: settings.accessEpoch, recipient, id: source.id },
      view: { state: 'available', item: { kind: extractorProfile, state: work.state } },
    };
  }
  return undefined;
}
