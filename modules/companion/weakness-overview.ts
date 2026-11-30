import { factId, type FactId, type FactSnapshot, type ReadContext, type ReadTransaction, type Revision } from '@mangekyo/kernel';
import type { QuestionConceptLink, KnowledgeGraphNodeDraft } from '@mangekyo/module-content/facts/knowledge-graph-overview';
import type { ConceptMasteryView } from '@mangekyo/module-learner/facts/knowledge-mastery';
import { widenedRevOr } from '@mangekyo/module-learner/facts/widened-rev';
import { projectWeaknessAndErrorSummary, type ErrorStage, type WeaknessAndErrorSummaryView, type WeaknessConceptInput, type WeaknessErrorSample, type WeaknessEvidenceRef } from '@mangekyo/module-learner/facts/weakness-error-summary';
import type { AssessmentResult } from '@mangekyo/module-activity/facts/assessment-values';
import { workbookMistakes } from '@mangekyo/module-activity/facts/workbook-assessment-values';
import type { ConceptEvidenceRow } from '@mangekyo/module-activity/facts/concept-evidence';
import { allAssessments } from '@mangekyo/module-activity/facts/learning-attempt-read';
import { readWorkbookCorrections, sameWorkbookCorrectionAttempt, workbookCorrectionItems } from '@mangekyo/module-activity/facts/workbook-correction';
import { listWorkbookCorrectionIds } from '@mangekyo/module-activity/facts/workbook-operations';
import { posttestIssuanceType, retentionPaperType } from '@mangekyo/module-activity/facts/retention-posttest';
import { readWorkbookAttempts } from '@mangekyo/module-activity/facts/workbook-views';
import { workbookPaperType, type WorkbookPaper } from '@mangekyo/module-activity/facts/workbook-values';
const paperTypes = new Set<string>([workbookPaperType, retentionPaperType, posttestIssuanceType]);
export type WeaknessOverviewPorts = {
  readonly asOf: string; readonly read: ReadContext;
  readonly attemptEvidence: readonly ConceptEvidenceRow[]; readonly nodes: readonly KnowledgeGraphNodeDraft[];
  readonly links: readonly QuestionConceptLink[]; readonly mastery: ReadonlyMap<FactId, ConceptMasteryView>;
  readonly isUnavailable: (error: unknown) => boolean;
  readonly formalFor: (paper: WorkbookPaper, ref: { id: FactId; rev: Revision }) => Promise<AssessmentResult | undefined>;
};
/** Wave Next-E: assemble weakness view strictly from authorized evidence. `attemptEvidence` already
 * carries the S11 independent/exposed verdict; this attaches authorized errorStage and red-pen counts. */
export async function gatherWeaknessOverview(tx: ReadTransaction, ports: WeaknessOverviewPorts): Promise<WeaknessAndErrorSummaryView> {
  const attemptFacts = await readWorkbookAttempts(tx, ports.read, ports.isUnavailable);
  const grades = await allAssessments(tx);
  const stageByKey = new Map<string, { readonly errorStage: ErrorStage; readonly itemId: string }>();
  const uncorrectedByConcept = new Map<FactId, number>();
  const uncorrectedRefsByConcept = new Map<FactId, WeaknessEvidenceRef[]>();
  const paperBySubmission = new Map<string, FactId>();
  const seen = new Set<string>();
  const conceptByQuestion = new Map<FactId, Map<Revision, FactId[]>>();
  for (const { questionId, questionRev, conceptId } of ports.links) {
    const byRev = conceptByQuestion.get(questionId) ?? conceptByQuestion.set(questionId, new Map()).get(questionId)!;
    (byRev.get(questionRev) ?? byRev.set(questionRev, []).get(questionRev)!).push(conceptId);
  }
  for (const { id, rev, attempt, fact, appeals } of attemptFacts) {
    paperBySubmission.set(id, factId(attempt.paperId));
    const formal = attempt.paper.assessmentRelease ? await ports.formalFor(attempt.paper, { id, rev }).catch(error => {
      if (ports.isUnavailable(error)) return undefined; throw error;
    }) : undefined;
    const byItem = new Map(attempt.paper.questions.map(q => [q.id, q.sourceQuestionRef] as const));
    for (const entry of workbookMistakes(attempt, grades.get(id) ?? [], seen, formal, appeals)) {
      const source = byItem.get(entry.questionId);
      if (source && entry.errorStage) stageByKey.set(`${id}:${source.id}`, { errorStage: entry.errorStage, itemId: entry.questionId });
    }
    const eligible = workbookCorrectionItems(attempt, grades.get(id) ?? [], formal, appeals).filter(itemId => byItem.get(itemId));
    if (!eligible.length) continue;
    const correctionIds = await listWorkbookCorrectionIds(tx, factId(attempt.paperId), id);
    const corrected = new Set((correctionIds.length ? (await readWorkbookCorrections(correctionIds, ports.read, ports.isUnavailable)).get(id) ?? [] : []).filter(saved => sameWorkbookCorrectionAttempt(saved, fact as FactSnapshot)).map(saved => saved.itemId));
    const counted = new Set<FactId>();
    for (const itemId of eligible) if (!corrected.has(itemId)) {
      const source = byItem.get(itemId)!;
      const byRev = conceptByQuestion.get(factId(source.id));
      let conceptIds = byRev?.get(source.rev) ?? [];
      for (const rev of byRev?.keys() ?? []) if (!conceptIds.length && rev > source.rev &&
          await widenedRevOr(ports.read, factId(source.id), source.rev, rev, ports.isUnavailable)) conceptIds = byRev!.get(rev)!;
      for (const conceptId of conceptIds) {
        if (!counted.has(conceptId)) { counted.add(conceptId); uncorrectedByConcept.set(conceptId, (uncorrectedByConcept.get(conceptId) ?? 0) + 1); }
        if (!corrected.has(itemId)) uncorrectedRefsByConcept.set(conceptId, [
          ...(uncorrectedRefsByConcept.get(conceptId) ?? []),
          { id, rev, itemId, href: `/papers/${attempt.paperId}` },
        ]);
      }
    }
  }
  for (const row of ports.attemptEvidence) {
    const paper = row.basisRefs.find(ref => paperTypes.has(ref.type));
    if (paper) paperBySubmission.set(row.submission.id, paper.id);
  }
  const errorSamples: WeaknessErrorSample[] = ports.attemptEvidence.map(row => {
    const staged = stageByKey.get(`${row.submission.id}:${row.questionId}`);
    const paperId = row.basisRefs.find(ref => paperTypes.has(ref.type))?.id ?? paperBySubmission.get(row.submission.id);
    const evidenceRef: WeaknessEvidenceRef = { id: row.submission.id, rev: row.submission.rev,
      ...(staged?.itemId === undefined ? {} : { itemId: staged.itemId }), href: `/papers/${paperId ?? row.submission.id}` };
    return { evidenceRef, occurredAt: row.occurredAt, outcome: row.outcome, conceptId: row.conceptId,
      helpLevel: row.exposure === 'independent' ? 'independent' : row.exposure === 'exposed' ? 'hinted' : 'unknown', ...(staged?.errorStage === undefined ? {} : { errorStage: staged.errorStage }) };
  });
  const concepts: WeaknessConceptInput[] = ports.nodes.map(node => {
    const mastery = ports.mastery.get(node.id);
    const masteryRefs = (mastery?.basisRefs ?? []).map(ref => {
      const paperId = paperTypes.has(ref.type) ? ref.id : paperBySubmission.get(ref.id);
      return { id: ref.id, rev: ref.rev, ...(paperId ? { href: `/papers/${paperId}` } : {}) };
    });
    return { conceptId: node.id, title: node.title, status: mastery?.status ?? 'unknown', retrievability: mastery?.retrievability ?? null, hasPracticeQuestions: node.counts.questions > 0,
      independentAttempts: mastery?.independentCount ?? 0, uncorrectedErrorCount: uncorrectedByConcept.get(node.id) ?? 0,
      evidenceRefs: [...uncorrectedRefsByConcept.get(node.id) ?? [], ...masteryRefs] };
  });
  return projectWeaknessAndErrorSummary({ asOf: ports.asOf, errorSamples, concepts });
}
