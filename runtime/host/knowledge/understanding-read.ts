import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  createAuthorizedFactReader, factId, listLiveFactRows, readCommandsLog, readFactsWithRevs, readFactRevHistory,
  type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel';
import { readActiveTodos } from '../../../kernel/src/work/todo-reads.ts';
import type { TodoSpec } from '../../../kernel/src/work/todos.ts';
import { readActivitySubmissionBirth } from '@mangekyo/module-activity/views/learning-attempt-read';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { turnAllowsBackgroundUnderstanding } from '@mangekyo/module-activity/views/study-values';
import { posttestSubmissionType } from '@mangekyo/module-activity/views/retention-posttest';
import { workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import {
  admittedActivityFragments, citeQuestion, hasLinkedAttempt, turnEvidenceType,
} from '@mangekyo/module-companion/views/activity-evidence';
import { researchPurpose } from '@mangekyo/module-companion/views/research';
import {
  extractionGoal, extractionKey, extractorProfile, opensCitation, type ActivityCitation,
} from '@mangekyo/module-companion/views/understanding';
import { textbookPageType } from '@mangekyo/module-content/views/textbook-page';
import { workspaceGrantChecker } from '../core/harness.ts';
import {
  confirmedTeachingMethod, learningToolsMethod, methodName, modelRecipientKey, purpose as teachingPurpose,
  slotType as teachingSlotType,
} from '../core/identity.ts';
import { textSlice } from '../core/reading.ts';
import { purposeAllows } from '../core/read-support.ts';
import { listCompletedCompanionTurns } from './companion-turn-reads.ts';
import { currentResearchSettings, whenAvailable } from './research-settings.ts';
import { openWorkbookQuestionSources, resolveSource, type WorkspaceSourceRecipient } from './source-read.ts';
import { undoTextbookCommand } from './textbook.ts';

const companionTeachingMethods = [methodName, confirmedTeachingMethod, learningToolsMethod];

const WINDOW_MS = 86_400_000;
type WorkspaceWitness = { id: string; rev: number; epoch: string; type: string; mode: 'pinned' | 'following' };
const claimWitness = (fact: FactSnapshot) => ({ id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch });
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

const mayResearch: WorkspaceSourceRecipient = fact =>
  fact.type === turnEvidenceType ? turnAllowsBackgroundUnderstanding(fact) : purposeAllows(fact.purpose, researchPurpose);

export async function openUnderstandingActivity(
  tx: ReadTransaction,
  id: string,
  activePurpose = researchPurpose,
  recipient?: WorkspaceSourceRecipient,
  item?: string,
) {
  const maySend = recipient ?? mayResearch;
  const allows: WorkspaceSourceRecipient = Object.assign((fact: FactSnapshot) => mayResearch(fact) && maySend(fact), {
    ...(maySend.recipientId ? { recipientId: maySend.recipientId } : {}),
  });
  const fact = await whenAvailable(() => createAuthorizedFactReader(tx, activePurpose, allows).fact(factId(id), { mode: 'following' }));
  if (!fact) return null;
  const [factRow] = await readFactsWithRevs(tx, { ids: [id], includeRetracted: true, includeTombstoned: true, limit: 1 });
  if (!factRow) return null;
  const revs = await readFactRevHistory(tx, {
    factIds: [id],
    ...(factRow.type === textbookPageType ? {} : { rev: factRow.currentRev }),
  });
  const revByNum = new Map(revs.map(r => [r.rev, r]));
  let cur = revByNum.get(factRow.currentRev);
  if (!cur) return null;
  const cmdIds = [...new Set(revs.map(r => r.commandId))];
  const cmdById = new Map((cmdIds.length ? await readCommandsLog(tx, { ids: cmdIds }) : []).map(c => [c.id, c]));
  if (factRow.type === textbookPageType) {
    while (true) {
      const cmd = cmdById.get(cur.commandId);
      const cmdIn = cmd && (typeof cmd.input === 'string' ? JSON.parse(cmd.input) : cmd.input);
      const prevRev =
        cmd?.type === undoTextbookCommand
          ? Number((cmdIn as { input?: { priorRev?: unknown } } | null)?.input?.priorRev)
          : cur.rev - 1;
      if (!Number.isInteger(prevRev) || prevRev >= cur.rev) break;
      const prev = revByNum.get(prevRev);
      if (!prev || prev.kind !== 'value' || !isDeepStrictEqual(prev.data, cur.data)) break;
      cur = prev;
    }
  }
  const origin = cmdById.get(cur.commandId);
  const provenance = { author: origin?.type === undoTextbookCommand ? null : cur.author, born: factRow.createdTick };
  if (provenance.author !== 'learner') return null;
  const ref = claimWitness(fact);
  const basis: WorkspaceWitness[] = [{ id: ref.id, rev: ref.rev, epoch: ref.accessEpoch, type: fact.type, mode: 'following' }];
  const track = (source: FactSnapshot, mode: 'following' | 'pinned' = 'following') => {
    if (source.ref.id !== ref.id || source.ref.rev !== ref.rev) {
      basis.push({ id: source.ref.id, rev: source.ref.rev, epoch: source.accessEpoch, type: source.type, mode });
    }
  };
  if (
    fact.type === textbookPageType &&
    !(await resolveSource(tx, id, { recipient: 'workspace', purpose: activePurpose, maySend: allows, track }, 'following'))
  ) {
    return null;
  }
  const explicit: WorkspaceSourceRecipient = Object.assign((dep: FactSnapshot) => dep.purpose.includes(researchPurpose) && maySend(dep), {
    ...(maySend.recipientId ? { recipientId: maySend.recipientId } : {}),
  });
  const opened =
    item && recipient && fact.purpose.includes(researchPurpose) && fact.purpose.includes(activePurpose) && hasLinkedAttempt(fact)
      ? await openWorkbookQuestionSources(tx, fact, { purpose: researchPurpose, maySend: explicit, track }, item)
      : undefined;
  if (item && !opened) return null;
  const dependencies = basis.slice(1);
  if (opened && activePurpose !== researchPurpose) {
    basis.splice(1);
    if (!(await openWorkbookQuestionSources(tx, fact, { purpose: activePurpose, maySend, track }, item!))) return null;
  }
  if (dependencies.length) {
    const ids = new Set(dependencies.map(w => w.id));
    const types = [...new Set(dependencies.map(w => w.type))];
    const live = await listLiveFactRows(tx, { types, purpose: researchPurpose });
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

export async function openUnderstandingCitations(
  tx: ReadTransaction,
  refs: readonly ActivityCitation[],
  activePurpose?: string,
  maySend?: WorkspaceSourceRecipient,
) {
  const recipient = maySend ?? (activePurpose === 'storage' ? () => true : undefined);
  const sources = await Promise.all(
    refs.map(ref => openUnderstandingActivity(tx, ref.id, activePurpose, recipient, ref.question_evidence ? ref.anchor : undefined)),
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
