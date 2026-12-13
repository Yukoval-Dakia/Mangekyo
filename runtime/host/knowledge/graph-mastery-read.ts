import type { PythonDeriverHost } from '@mangekyo/python-deriver';
import {
  factId, isFactUnavailable, listFactIds, readable, readLearnerClock, snapshotFactReaders,
  type BusWitness, type ExternalSourceCheck, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import {
  conceptForecastSignals, readPaperConceptQuestions, readConceptAttemptEvidence,
} from '@mangekyo/module-activity/views/concept-evidence';
import { projectGraphMastery, withCapturedPaperReview } from '@mangekyo/module-activity/views/graph-mastery-evidence';
import { interactiveCheck, interactiveCheckType, interactiveEvents } from '@mangekyo/module-activity/views/interactive-check';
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
import { listMemoryHolds } from './memory-holds.ts';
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
  const paperQuestionsByConcept = await readPaperConceptQuestions(tx, read, isFactUnavailable);
  const graph = {
    ...graphRaw,
    nodes: graphRaw.nodes.map(node => {
      const extra = paperQuestionsByConcept.get(node.id);
      if (!extra) return node;
      const byId = new Map(node.questions.map(item => [item.id, item]));
      for (const item of extra) if (!byId.has(item.id)) byId.set(item.id, item);
      return { ...node, questions: [...byId.values()], counts: { ...node.counts, questions: byId.size } };
    }),
  };
  const misconceptions = await readActiveMisconceptionConceptIds(tx, read, check);
  const { attempts, incompleteConceptIds, windowTruncated, unassistedRetries } = await readConceptAttemptEvidence(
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
  const auxiliaryRead = graphEvidenceReader(tx, readers, teachingPurpose, check);
  if (python) {
    const held = await listMemoryHolds(tx);
    const ids = await listFactIds(tx, { types: [interactiveCheckType], purpose: teachingPurpose, order: 'changed_desc', limit: 256 });
    for (const id of ids) {
      if (held.has(id)) continue;
      const fact = await readable(() => auxiliaryRead.fact(id, { mode: 'following' }));
      if (!fact) continue;
      const { turnId, sessionId } = interactiveCheck(fact.value);
      if (!turnId || held.has(turnId) || (sessionId && held.has(sessionId))) continue;
      const turn = await readable(() => auxiliaryRead.fact(factId(turnId), { mode: 'following' }));
      if (!turn || turn.type !== 'activity.studyTurn') continue;
      for (const event of interactiveEvents(fact)) {
        if (held.has(event.concept_ids[0]!) || !conceptSet.has(factId(event.concept_ids[0]!))) continue;
        auxiliaryEvidence.push({ event, witnesses: [busWitnessOf(fact, 'following'), busWitnessOf(turn, 'following')] });
      }
    }
  }
  const auxiliaryKeys = new Set(auxiliaryEvidence.flatMap(({ witnesses }) => witnesses.map(busWitnessKey)));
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
          const f = await (auxiliaryKeys.has(busWitnessKey(ref)) ? auxiliaryRead : read).reopen(ref).catch(() => undefined);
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
    readers, read, graph, attempts, incompleteConceptIds, unassistedRetries,
    attemptsWindowTruncated: windowTruncated, retention, shadowEvidence,
    ...(cognition ? { cognition: cognition.view } : {}),
    mastery: await withCapturedPaperReview(
      tx, { ...read, slot: readCurrentQuestionVerification(tx) }, use, graph.questionConceptLinks, mastery,
    ),
  };
}
