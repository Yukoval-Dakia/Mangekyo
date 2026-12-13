import type { PythonDeriverHost } from '@mangekyo/python-deriver';
import {
  isFactUnavailable, readable, readLearnerClock, snapshotFactReaders,
  type BusWitness, type ExternalSourceCheck, type FactId, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import {
  conceptForecastSignals, countPaperConceptQuestions, readConceptAttemptEvidence,
} from '@mangekyo/module-activity/views/concept-evidence';
import { projectGraphMastery, withCapturedPaperReview } from '@mangekyo/module-activity/views/graph-mastery-evidence';
import { shadowCognitionEvent } from '@mangekyo/module-activity/views/shadow-observation-evidence';
import { busWitnessOf } from '@mangekyo/module-activity/views/validation';
import { readAuthorizedKnowledgeGraph } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { projectBatchConceptMastery } from '@mangekyo/module-learner/views/knowledge-mastery';
import { busWitnessKey } from '@mangekyo/module-learner/views/memory-evidence';
import { createExternalSourceReader, verifyExternalSourceFact } from '../core/external-source-host.ts';
import { purpose as teachingPurpose } from '../core/identity.ts';
import { readCurrentQuestionVerification } from './iqdb.ts';
import { readAuthorizedRetention } from './learner-radar.ts';
import { masteryEvaluator } from './mastery-evaluator.ts';
import { readActiveMisconceptionConceptIds } from './misconception-read.ts';
import { readShadowEvidence } from './shadow-observations.ts';
import { createKnowledgeGraphAccess } from './source-read.ts';

export const graphEvidenceReader = (
  tx: ReadTransaction, readers: ReturnType<typeof snapshotFactReaders>, use: string, check: ExternalSourceCheck,
) => createExternalSourceReader(tx, { purpose: use, check, remoteOnly: true, base: readers(use, () => true) });

export async function readMasterySnapshot(
  tx: ReadTransaction, use: string, check: ExternalSourceCheck, asOf: string,
  retentionUse = teachingPurpose, python?: Pick<PythonDeriverHost, 'derive'>,
) {
  const readers = snapshotFactReaders(tx);
  const read = graphEvidenceReader(tx, readers, use, check);
  const graphRaw = await readAuthorizedKnowledgeGraph(tx, createKnowledgeGraphAccess(tx, read, use, check, read.preloadFollowing));
  const paperQuestionsByConcept = await countPaperConceptQuestions(tx, read, isFactUnavailable);
  const linkedQByConcept = new Map<FactId, Set<string>>();
  for (const link of graphRaw.questionConceptLinks) {
    const set = linkedQByConcept.get(link.conceptId) ?? linkedQByConcept.set(link.conceptId, new Set()).get(link.conceptId)!;
    set.add(link.questionId);
  }
  const graph = {
    ...graphRaw,
    nodes: graphRaw.nodes.map(node => {
      const extra = paperQuestionsByConcept.get(node.id);
      if (!extra?.size) return node;
      const linked = linkedQByConcept.get(node.id);
      const added = [...extra].filter(k => !linked?.has(k)).length;
      return added ? { ...node, counts: { ...node.counts, questions: node.counts.questions + added } } : node;
    }),
  };
  const misconceptions = await readActiveMisconceptionConceptIds(tx, read, check);
  const { attempts, incompleteConceptIds, windowTruncated } = await readConceptAttemptEvidence(
    tx, read, graph.questionConceptLinks, isFactUnavailable,
  );
  const retention = await readAuthorizedRetention(tx, { callerPurpose: retentionUse, maySend: () => true }, async fact =>
    Boolean(await readable(() => verifyExternalSourceFact(tx, fact, retentionUse, check, true))),
  );
  const conceptIds = graph.nodes.map(n => n.id);
  const shadowEvidence = await readShadowEvidence(tx, asOf, { check, forCognition: Boolean(python) });
  const conceptSet = new Set(conceptIds);
  const auxiliaryEvidence = shadowEvidence.flatMap(({ evidence, fact, mount, concept }) =>
    concept && conceptSet.has(concept.ref.id) ? [{
      event: shadowCognitionEvent(evidence, concept.ref.id),
      witnesses: [busWitnessOf(fact, 'following'), busWitnessOf(mount.source, 'following'),
        busWitnessOf(mount.turn, 'following'), busWitnessOf(concept, 'pinned')],
    }] : [],
  );
  const shadowKeys = new Set(auxiliaryEvidence.flatMap(({ witnesses }) => witnesses.map(busWitnessKey)));
  const shadowRead = graphEvidenceReader(tx, readers, teachingPurpose, check);
  const cognition = python
    ? await projectGraphMastery({
        tx, links: graph.questionConceptLinks, read, isUnavailable: isFactUnavailable,
        evidence: { attempts, incompleteConceptIds, ...(windowTruncated ? { windowTruncated } : {}) },
        auxiliaryEvidence,
        scope: { learner: tx.learner, purpose: use, recipientId: tx.learner, asOf, clockWatermark: await readLearnerClock(tx) },
        concepts: conceptIds, activeMisconceptionConceptIds: misconceptions,
      }, masteryEvaluator('graph', python, async refs => {
        const opened: BusWitness[] = [];
        for (const ref of refs) {
          const f = await (shadowKeys.has(busWitnessKey(ref)) ? shadowRead : read).reopen(ref).catch(() => undefined);
          if (f && f.ref.id === ref.id && f.ref.rev === ref.rev &&
              f.accessEpoch === ref.accessEpoch && (!ref.type || f.type === ref.type)) {
            opened.push(ref);
          }
        }
        return opened;
      }))
    : undefined;
  const mastery = cognition?.mastery ?? projectBatchConceptMastery({
    asOf, conceptIds, attempts,
    forecasts: conceptForecastSignals(retention.forecasts, graph.questionConceptLinks, conceptIds),
    incompleteConceptIds, activeMisconceptionConceptIds: misconceptions,
  });
  return {
    readers, read, graph, attempts, incompleteConceptIds, attemptsWindowTruncated: windowTruncated, retention, shadowEvidence,
    ...(cognition ? { cognition: cognition.view } : {}),
    mastery: await withCapturedPaperReview(
      tx, { ...read, slot: readCurrentQuestionVerification(tx) }, use, graph.questionConceptLinks, mastery,
    ),
  };
}
