import {
  isFactUnavailable, listLiveFactRows, listRevisionProvenance, readAvailable, readEdgeDirectory,
  revisionsOnlyChangeGrants, snapshotFactReaders,
  type ExternalSourceCheck, type FactId, type FactSnapshot, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { readActivitySubmissionBirth } from '@mangekyo/module-activity/views/evidence-read';
import { pulseDimensions } from '@mangekyo/module-activity/views/textbook-pulse-evidence';
import { studyTurn, studyTurnType } from '@mangekyo/module-activity/views/turn-values';
import { catchUnavailable, sameJsonValue, tryOr } from '@mangekyo/module-activity/views/validation';
import { workbookCorrection, workbookCorrectionType } from '@mangekyo/module-activity/views/workbook-correction-values';
import { readWorkbookCorrectionHistory } from '@mangekyo/module-activity/views/workbook-operations';
import { openWorkbookStudySource } from '@mangekyo/module-activity/views/workbook-study-source';
import {
  workbookAttempt, workbookAttemptType, WorkbookSourceMismatch, type WorkbookPaper,
} from '@mangekyo/module-activity/views/workbook-values';
import { knowledgeEdgeType, openKnowledgeWalkEdge, parseKnowledgeEdge } from '@mangekyo/module-content/views/knowledge-edge';
import { isKnowledgeUnavailable } from '@mangekyo/module-content/views/knowledge-reads';
import { chapterConceptPair } from '@mangekyo/module-content/views/textbook-mastery-pulse';
import { allowsPersonalSediments, readBlockAnnotations, resolveDerivationOrigin } from '@mangekyo/module-content/views/textbook-elastic';
import { projectReflectionPins, type LearnerReflection } from '@mangekyo/module-content/views/textbook-classroom-patch';
import { checkTextbookBasis, textbookPageFrom, textbookPageType } from '@mangekyo/module-content/views/textbook-page';
import { readCurrentTeachingFeedback } from '@mangekyo/module-companion/views/teaching-feedback';
import type { TeachingFeedback } from '@mangekyo/teaching/session-feedback';
import {
  selectWarmStartAnchor, type LongBreakReentryPlan, type TextbookAnchor,
} from '@mangekyo/module-plan/views/exam-pacing-and-reentry';
import { createExternalSourceReader } from '../core/external-source-host.ts';
import { workspaceGrantChecker } from '../core/harness.ts';
import { slotType } from '../core/identity.ts';
import { isAssessmentReadFailure, readWorkbookAssessment } from '../core/workbook-assessment-read.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { resolveTurnAuthority } from './session-history.ts';

const unavailable = (error: unknown) => isKnowledgeUnavailable({ isUnavailable: isFactUnavailable }, error);

function teachingReader(tx: ReadTransaction, check?: ExternalSourceCheck, held?: ReadonlySet<string>) {
  const base = snapshotFactReaders(tx)('teaching', fact =>
    !held?.has(fact.ref.id) && fact.ref.learner === tx.learner && allowsPersonalSediments(fact.purpose));
  return createExternalSourceReader(tx, { base, purpose: 'teaching', ...(check && { check }) });
}

function storageReader(tx: ReadTransaction) {
  return snapshotFactReaders(tx)('storage', fact => fact.ref.learner === tx.learner);
}

type Link = { pageId: FactId; conceptId: FactId; blockId?: string };

async function teachingLinks(
  tx: ReadTransaction, read: ReturnType<typeof teachingReader>, filter: { pageId?: string; conceptIds?: Set<string> },
) {
  const anchors = [...(filter.pageId ? [filter.pageId] : []), ...(filter.conceptIds ? [...filter.conceptIds] : [])];
  if (!anchors.length) return [];
  const edges = await readEdgeDirectory(tx, {
    anchors, direction: 'both', purpose: 'teaching', order: 'changed_desc',
  });
  const links: Link[] = [];
  for (const row of edges) {
    const edge = tryOr(() => parseKnowledgeEdge(row.data));
    if (!edge || !allowsPersonalSediments(row.purpose)) continue;
    const pageId = edge.from.kind === 'chapter' ? edge.from.sourceUse.id : edge.to.sourceUse.id;
    const pair = chapterConceptPair(edge, pageId);
    if (!pair || (filter.pageId && pageId !== filter.pageId) ||
        (filter.conceptIds && !filter.conceptIds.has(pair.concept.sourceUse.id))) continue;
    const opened = await catchUnavailable(() => openKnowledgeWalkEdge(
      { learner: tx.learner, read }, row.id, { mode: 'following', classifyMalformed: true },
    ), unavailable);
    const current = opened && chapterConceptPair(opened.projected, pageId);
    if (current) links.push({
      pageId, conceptId: current.concept.sourceUse.id, ...(current.chapter.blockId && { blockId: current.chapter.blockId }),
    });
  }
  return links;
}

function coreBlock(page: ReturnType<typeof textbookPageFrom>) {
  return page.blocks.find(block => resolveDerivationOrigin(block, []) === 'canonical_root') ??
    page.blocks.find(block => block.body.kind === 'text' && !/^#+\s/u.test(block.body.text)) ?? page.blocks[0];
}

export async function readReflectionPins(
  tx: ReadTransaction, fact: FactSnapshot, check?: ExternalSourceCheck, acceptedLinks?: Link[],
) {
  const page = textbookPageFrom(fact);
  const empty = { pending: [], pinned: [] };
  if (page.archived || !allowsPersonalSediments(fact.purpose)) return empty;
  const held = await listMemoryHolds(tx);
  if (held.has(fact.ref.id)) return empty;
  const read = teachingReader(tx, check, held);
  const storage = storageReader(tx);
  const formalResult = async (paper: WorkbookPaper, ref: { id: FactId; rev: Revision }) => {
    if (!paper.assessmentRelease) return;
    try {
      const view = await readWorkbookAssessment(tx, paper.assessmentRelease, ref);
      return 'result' in view ? view.result : undefined;
    } catch (error) {
      if (isAssessmentReadFailure(error) || unavailable(error)) return;
      throw error;
    }
  };
  const links = (acceptedLinks ?? await teachingLinks(tx, read, { pageId: fact.ref.id })).filter(l => !held.has(l.conceptId));
  if (!links.length) return empty;
  const valid = await catchUnavailable(async () => {
    await checkTextbookBasis(read, page.basis ?? []);
    return true;
  }, unavailable);
  if (!valid) return empty;
  const accepted = (page.reflectionDecisions ?? []).filter(item => item.decision === 'accept');
  const decisions = new Map(page.reflectionDecisions?.map(item => [item.sourceId, item]));
  const [pinned, turns, corrections] = await Promise.all([
    accepted.length ? listLiveFactRows(tx, { ids: accepted.map(item => item.sourceId), purpose: 'teaching' }) : [],
    acceptedLinks ? [] : listLiveFactRows(tx, {
      types: [studyTurnType], purpose: 'teaching', jsonField: ['textbookPageId', fact.ref.id], order: 'created_desc', limit: 128,
    }),
    acceptedLinks ? [] : listLiveFactRows(tx, { types: [workbookCorrectionType], purpose: 'teaching', order: 'created_desc', limit: 128 }),
  ]);
  const recent = [...turns, ...corrections].filter(row => !decisions.has(row.id))
    .sort((a, b) => Number(BigInt(b.createdTick) - BigInt(a.createdTick)));
  const rows = [...pinned, ...recent];
  const authors = await listRevisionProvenance(tx, rows.map(row => ({ id: row.id, rev: row.currentRev as Revision })));
  const own = new Set(authors.filter(row => row.author === 'learner').map(row => row.id));
  const sources: LearnerReflection[] = [];
  const fallback = coreBlock(page);
  const grants = workspaceGrantChecker(tx);
  for (const row of rows) {
    if (held.has(row.id) || !own.has(row.id) || !allowsPersonalSediments(row.purpose)) continue;
    const prior = decisions.get(row.id);
    const availableLinks = prior ? links.filter(item => item.conceptId === prior.conceptId &&
      (!item.blockId || item.blockId === prior.blockId)) : links;
    if (!availableLinks.length) continue;
    const sourceRev = row.currentRev as Revision;
    if (sourceRev > 1 && !await revisionsOnlyChangeGrants(tx, row.id, 1 as Revision, sourceRev)) continue;
    const source = {
      sourceId: row.id, sourceRev, accessEpoch: row.accessEpoch, purposes: row.purpose, tombstoned: false, author: 'learner',
    };
    if (row.type === studyTurnType) {
      const turn = tryOr(() => studyTurn(row.data));
      const ask = turn?.textbookAsk;
      if (!ask || !turn.answer || turn.turnOnly || turn.attachment || turn.caseId !== 'companion' ||
          ask.pageId !== fact.ref.id || ask.accessEpoch !== fact.accessEpoch || ask.rev > fact.ref.rev) continue;
      if (ask.rev !== fact.ref.rev) {
        const earlier = await catchUnavailable(() => read.fact(fact.ref.id, { mode: 'pinned', rev: ask.rev }), unavailable);
        const block = earlier && textbookPageFrom(earlier).blocks.find(b => b.id === ask.blockId);
        if (!block || !sameJsonValue(block, page.blocks.find(b => b.id === ask.blockId))) continue;
      }
      const link = availableLinks.find(item => item.blockId === ask.blockId) ?? availableLinks.find(item => !item.blockId);
      const question = ask.question ?? (ask.kind === 'ink_ask' ? turn.answer.trim() : undefined);
      if (!link || !question) continue;
      // The confirmed reference survives the page revision made by acceptance.
      // Before acceptance the original, still effective teaching reply is mandatory.
      let quoteRange = prior?.quoteRange;
      if (!prior) {
        const { rows: [reply] } = await readCurrentTeachingFeedback<TeachingFeedback>(tx, slotType, row.id);
        const offer = reply?.value?.reflection;
        if (!reply?.manifest || !offer?.quoteRange || offer.sourceId !== row.id || offer.sourceRev !== sourceRev ||
            offer.accessEpoch !== row.accessEpoch) continue;
        if (await resolveTurnAuthority(tx, row.id, turn, reply.manifest, true, grants, check) !== 'authorized') continue;
        quoteRange = offer.quoteRange;
      }
      sources.push({
        ...source, blockId: ask.blockId, conceptId: link.conceptId, origin: 'companion', answer: turn.answer, question, proposed: true,
        ...(quoteRange && { quoteRange }),
      });
    } else if (row.type === workbookCorrectionType) {
      const data = tryOr(() => workbookCorrection(row.data));
      if (!data?.note || (data.verdict !== 'correct' && (data.verdict !== undefined || data.correctedAnswer !== undefined))) continue;
      const submission = await readAvailable(() => storage.fact(data.attempt.id, { mode: 'following' }));
      if (submission?.type !== workbookAttemptType || submission.ref.rev !== data.attempt.rev ||
          submission.accessEpoch !== data.accessEpoch) continue;
      const attempt = workbookAttempt(submission.value);
      const index = attempt.paper.questions.findIndex(q => q.id === data.itemId);
      const question = attempt.paper.questions[index];
      if (!question) continue;
      const eligible = await catchUnavailable(
        () => readWorkbookCorrectionHistory(tx, { paperId: data.paperId, attempt: data.attempt, itemId: data.itemId }, formalResult),
        error => unavailable(error) || error instanceof WorkbookSourceMismatch,
      );
      if (!eligible) continue;
      let concepts = question.conceptIds;
      if (!concepts?.length && question.sourceQuestionRef) {
        const birth = await readActivitySubmissionBirth(tx, submission.ref, workbookAttemptType);
        if (!birth) continue;
        concepts = (await pulseDimensions(tx, read, question.sourceQuestionRef, birth.tick)).dimensions;
      }
      const matches = availableLinks.filter(item => concepts?.includes(item.conceptId));
      const link = matches.find(item => item.blockId) ?? matches[0];
      const blockId = prior?.blockId ?? link?.blockId ?? fallback?.id;
      if (!link || !blockId || !await openWorkbookStudySource(tx, storage, read, data.paperId, submission, data.itemId)) continue;
      sources.push({
        ...source, blockId, conceptId: link.conceptId, origin: 'workbook', corrected: true, note: data.note,
        questionLabel: `${attempt.paper.title} · 第 ${index + 1} 题`,
      });
    }
  }
  return projectReflectionPins(page, sources);
}

export async function readWarmStartAnchor(
  tx: ReadTransaction, check: ExternalSourceCheck, { buckets }: Pick<LongBreakReentryPlan, 'buckets'>,
) {
  const ranked = [...buckets.likelyFaded, ...buckets.uncertainNeedsProbe, ...buckets.likelyStillSolid];
  if (!ranked.length) return selectWarmStartAnchor(buckets, []);
  const read = teachingReader(tx, check, await listMemoryHolds(tx));
  const links = await teachingLinks(tx, read, { conceptIds: new Set(ranked.map(item => item.conceptId)) });
  const anchors: TextbookAnchor[] = [];
  for (const { conceptId } of ranked) {
    for (const link of links.filter(item => item.conceptId === conceptId)) {
      const { pageId } = link;
      const fact = await catchUnavailable(() => read.fact(pageId, { mode: 'following' }), unavailable);
      if (fact?.type !== textbookPageType) continue;
      const page = textbookPageFrom(fact);
      if (page.archived || !await catchUnavailable(async () => {
        await checkTextbookBasis(read, page.basis ?? []);
        return true;
      }, unavailable)) continue;
      const block = link.blockId ? page.blocks.find(item => item.id === link.blockId) : coreBlock(page);
      if (!block) continue;
      const manual = page.blocks.find(item => (!link.blockId || item.id === block.id || item.parentId === block.id) &&
        readBlockAnnotations(item).thoughtPin);
      const accepted = !manual && page.reflectionDecisions?.some(item => item.decision === 'accept' && item.conceptId === conceptId)
        ? (await readReflectionPins(tx, fact, check, links.filter(item => item.pageId === pageId))).pinned
          .find(item => item.conceptId === conceptId) : undefined;
      const pin = manual?.id ?? accepted?.blockId;
      anchors.push({ pageId, pageRev: fact.ref.rev, blockId: pin ?? block.id, conceptId, kind: pin ? 'thoughtPin' : 'core' });
      if (pin) break;
    }
    if (anchors.length) break;
  }
  return selectWarmStartAnchor(buckets, anchors);
}
