import {
  createAuthorizedFactReader, createCommandReadContext, factId, isFactUnavailable,
  type FactId, type FactSnapshot, type ReadContext, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel';
import type { readAuthorizedKnowledgeGraph, QuestionConceptLink } from '@mangekyo/module-content/facts/knowledge-graph-overview';
import { intakeFactType } from '@mangekyo/module-capture/facts/intake-document';
import {
  extractProbabilisticForecastInputs, filterValidDiagnosisSignals, indexLinksByQuestionRev,
  projectDiagnosisConceptHistory, projectDiagnosisMastery, projectDiagnosisRetention,
} from '@mangekyo/module-learner/facts/diagnosis-slice';
import { extractConceptForecastSignals, projectBatchConceptMastery } from '@mangekyo/module-learner/facts/knowledge-mastery';
import { widenedRevOr } from '@mangekyo/module-learner/facts/widened-rev';
import { mapConceptForecastInputs, readConceptAttemptEvidence, type ConceptEvidenceRow } from '@mangekyo/module-activity/facts/concept-evidence';
import { sourceRefV1 } from '@mangekyo/module-activity/facts/source-values';
import type { StudioDiagnosisAccess, StudioDiagnosisDeps } from '@mangekyo/module-activity/facts/diagnosis-contracts';
import type { WorkbookAttempt } from '@mangekyo/module-activity/facts/workbook-values';
import type { WorkbookDiagnosisContext } from '@mangekyo/module-activity/facts/workbook-views';
import { intakeTextOf } from '@mangekyo/module-activity/facts/workspace-source-projection';

type ForecastFacts = Parameters<typeof mapConceptForecastInputs>[0][number]['facts'];

type DiagnosisPorts = Pick<StudioDiagnosisDeps, 'purpose' | 'resolveSource'> & {
  readonly readGraph: (tx: ReadTransaction, read: ReadContext, purpose: string) => ReturnType<typeof readAuthorizedKnowledgeGraph>;
  readonly readForecasts: (tx: ReadTransaction, purpose: string, access: StudioDiagnosisAccess) => Promise<Parameters<typeof extractProbabilisticForecastInputs<ForecastFacts, Tick, FactId>>[0]>;
  readonly now: () => string;
};

function trackingReader(tx: ReadTransaction, access: StudioDiagnosisAccess, purpose: string): ReadContext {
  const reader = createAuthorizedFactReader(tx, purpose, access.maySend);
  return {
    ...createCommandReadContext(tx, purpose),
    fact: async <Value>(...args: Parameters<ReadContext['fact']>) => {
      const [id, options] = args;
      const opened = await reader.fact(id, options);
      access.track(opened, options.mode ?? 'following');
      return opened as FactSnapshot<Value>;
    },
  };
}

async function verifyEvidence(reader: ReadContext, refs: ConceptEvidenceRow['basisRefs']) {
  try {
    for (const ref of refs) await reader.fact(factId(ref.id), { mode: 'pinned', rev: ref.rev as Revision });
    return true;
  } catch (error) {
    if (!isFactUnavailable(error)) throw error;
    return false;
  }
}

const noImage = { state: 'unavailable', reason: 'no-source-image' } as const;
const noLinks = { state: 'unknown', reason: 'no-linked-concepts' } as const;

async function imageCrop(tx: ReadTransaction, attempt: WorkbookAttempt, access: StudioDiagnosisAccess, ports: DiagnosisPorts): Promise<WorkbookDiagnosisContext['imageCrop']> {
  if (attempt.paper.materialId === null) return noImage;
  const source = await ports.resolveSource(tx, attempt.paper.materialId, { ...access, recipient: 'workspace' });
  const document = sourceRefV1(source?.sourceRef)?.textFact;
  if (!source || !document || document.type !== intakeFactType) return noImage;
  const read = trackingReader(tx, access, access.purpose ?? ports.purpose);
  const fact = await read.fact(factId(document.id), { mode: 'pinned', rev: document.rev as Revision });
  const mediaType = intakeTextOf(fact).original.mediaType;
  if (mediaType !== 'image/png' && mediaType !== 'image/jpeg') return noImage;
  return {
    state: 'available', sourceRef: source.sourceRef, mediaType,
    next: { tool: 'open_learning', args: { refs: [JSON.stringify(source.sourceRef)], part: 'image_crop' } },
  };
}

export function createWorkbookDiagnosisContext(ports: DiagnosisPorts): StudioDiagnosisDeps['diagnosisContext'] {
  return async (tx, { attempt, access }) => {
    let image: WorkbookDiagnosisContext['imageCrop'] = noImage;
    try {
      image = await imageCrop(tx, attempt, access, ports);
    } catch (error) {
      if (!isFactUnavailable(error)) throw error;
    }
    const unknown = { imageCrop: image, conceptHistory: noLinks, mastery: noLinks, retention: noLinks };
    try {
      const purpose = access.purpose ?? ports.purpose;
      const reader = trackingReader(tx, access, purpose);
      const graph = await ports.readGraph(tx, reader, purpose);
      const byQuestion = indexLinksByQuestionRev(graph.questionConceptLinks);
      const links: QuestionConceptLink[] = [];
      for (const { sourceQuestionRef } of attempt.paper.questions) {
        const revisions = sourceQuestionRef && byQuestion.get(sourceQuestionRef.id);
        if (!sourceQuestionRef || !revisions) continue;
        const matched = revisions.get(sourceQuestionRef.rev) ?? [];
        if (matched.length) {
          links.push(...matched);
        } else {
          for (const [revision, candidates] of revisions) {
            if (revision > sourceQuestionRef.rev && await widenedRevOr(reader, factId(sourceQuestionRef.id), sourceQuestionRef.rev, revision, isFactUnavailable)) {
              links.push(...candidates);
            }
          }
        }
      }
      const concepts = new Map<FactId, string>();
      for (const link of links) {
        const node = graph.nodes.find(item => item.id === link.conceptId);
        if (node) concepts.set(link.conceptId, node.title);
      }
      const conceptIds = [...concepts.keys()].sort();
      if (!conceptIds.length) return unknown;
      const evidence = await readConceptAttemptEvidence(tx, reader, links, isFactUnavailable);
      const attempts: ConceptEvidenceRow[] = [];
      for (const row of evidence.attempts) {
        if (await verifyEvidence(reader, [row.submission, ...row.basisRefs])) attempts.push(row);
      }
      const conceptHistory = projectDiagnosisConceptHistory(conceptIds, concepts, attempts);
      const forecasts = await ports.readForecasts(tx, purpose, access);
      const mapped = mapConceptForecastInputs(extractProbabilisticForecastInputs(forecasts), graph.questionConceptLinks);
      const signals = filterValidDiagnosisSignals(extractConceptForecastSignals(mapped.rows, new Set(conceptIds), mapped.conceptsByQuestion), concepts);
      const retention = projectDiagnosisRetention(conceptIds, concepts, signals);
      const masteryValues = projectBatchConceptMastery({ asOf: ports.now(), conceptIds, attempts, forecasts: signals, incompleteConceptIds: evidence.incompleteConceptIds });
      const masteryConcepts = [];
      for (const id of conceptIds) {
        const value = masteryValues.get(id)!;
        const identity = { conceptId: id, title: concepts.get(id) };
        masteryConcepts.push(await verifyEvidence(reader, value.basisRefs)
          ? { ...identity, status: value.status, retrievability: value.retrievability, independentCount: value.independentCount }
          : { ...identity, status: 'unknown' as const, retrievability: null, independentCount: 0 });
      }
      return { imageCrop: image, conceptHistory, mastery: projectDiagnosisMastery(conceptIds, masteryConcepts), retention };
    } catch (error) {
      if (!isFactUnavailable(error)) throw error;
      return unknown;
    }
  };
}
