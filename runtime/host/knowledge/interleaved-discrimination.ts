import {
  factId, listLiveFactRows, snapshotFactReaders, stableId, type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { studyRecordType } from '@mangekyo/module-activity/views/turn-values';
import {
  assetType, checkQuestionTeachingSources, publicQuestionBlocks, questionAsset, questionPrompt,
} from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeType, openKnowledgeEdgeRevision, type KnowledgeEdge } from '@mangekyo/module-content/views/knowledge-edge';
import { extractDiscipline } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { openQuestionMetaDraft, readQuestionState, validateQuestionMetaReferences } from '@mangekyo/module-content/views/question-state';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { recordFlowAttempts } from '@mangekyo/module-learner/views/record-flow';
import {
  buildInterleavedDiscriminationPack, interleavedQuiet, permitsInterleaving,
  type InterleavedConcept, type InterleavedContext, type InterleavedPack, type InterleavedQuestion,
} from '@mangekyo/module-plan/views/interleaved-discrimination';
import { parseMicroDrillStudyRecord } from '@mangekyo/module-plan/views/micro-drill';
import type { PlanCandidate } from '@mangekyo/module-plan/views/today';
import { matchesC5Refusal } from '@mangekyo/module-plan/views/today-c5-signals';
import { asRecord, trimmedStr } from '@mangekyo/module-plan/views/validation';
import { checkStudioExternalFact } from '../core/external-source-host.ts';
import { purpose } from '../core/identity.ts';
import { loadAuthorizedRecordFlowSnapshot } from '../core/record-flow.ts';

const eligibleFact = (fact: FactSnapshot) => {
  const data = asRecord(fact.value);
  const presets = [data.privacyPreset, data.purposePreset, data.d06Tier, data.privacy, data.purpose].flat().map(trimmedStr);
  return !isCuriosityIsolated(fact) && data.turnOnly !== true &&
    permitsInterleaving(fact.purpose) && permitsInterleaving([purpose, ...presets]);
};

function strategyReader(tx: ReadTransaction) {
  const reader = snapshotFactReaders(tx)(purpose, eligibleFact);
  return {
    async fact(...args: Parameters<typeof reader.fact>) {
      const fact = await reader.fact(...args);
      await checkStudioExternalFact(tx, fact, purpose, 'learner');
      return fact;
    },
  };
}

async function readQuestion(
  read: ReturnType<typeof strategyReader>, question: FactSnapshot, conceptId: string, chapterTitle: string,
): Promise<InterleavedQuestion | null> {
  const asset = questionAsset(question.value);
  if (asset.blocks.some(block => block.body.kind === 'sharedMaterial') ||
    publicQuestionBlocks(asset).some(block => block.id !== asset.promptBlockId)) return null;
  await checkQuestionTeachingSources(read, asset);
  const { state } = await readQuestionState(read, question.ref.id);
  if (state.arithmeticPractice || state.restrictions.length) return null;
  const { draft } = await openQuestionMetaDraft(read, question.ref);
  validateQuestionMetaReferences(draft);
  const meta = draft.append_metadata;
  const tag = meta?.tags.find(t => t.kind === 'discriminator' && t.contrast);
  if (!tag?.contrast || !meta) return null;
  const solution = meta.solutions.find(s => !s.method.includes('作答耗时校准'));
  const strategy = solution?.method && solution.method !== '参考解法' ? solution.method :
    meta.tags.find(t => t.kind === 'optional_method')?.term ?? meta.hint_ladder?.l1 ?? solution?.hints?.[0];
  if (!strategy || strategy.length > 160) return null;
  return {
    questionId: question.ref.id, conceptId, chapterTitle, strategy, prompt: questionPrompt(asset),
    discriminator: { term: tag.term, ...tag.contrast }, purpose: question.purpose,
  };
}

export async function projectInterleavedDiscriminationCandidate(
  tx: ReadTransaction, context: InterleavedContext, refusedTopics: readonly string[], continuing?: string,
) {
  if (interleavedQuiet(context)) return null;
  const possible = await listLiveFactRows(tx, { types: [knowledgeEdgeType], purpose, jsonField: ['kind', 'confusable'], limit: 1 });
  if (!possible.length) return null;
  const { snapshots, snap } = await loadAuthorizedRecordFlowSnapshot(tx, {
    purpose, include: async (_, fact) => eligibleFact(fact),
  });
  const read = strategyReader(tx);
  const links: FactSnapshot[] = [];
  for (const fact of snapshots.values()) {
    if (fact.type === studyRecordType) {
      const record = parseMicroDrillStudyRecord(trimmedStr(asRecord(fact.value).text));
      if (record?.kind !== 'strategy_selection' || !record.recordedAt) continue;
      if (record.taskId === continuing || fact.ref.id !== strategyEvidenceId(record.taskId.slice('strategy:'.length), 0)) continue;
      if (interleavedQuiet({ ...context, lastInterleavedAt: record.recordedAt })) return null;
    }
    if (fact.type !== knowledgeEdgeType ||
      !['confusable', 'targets_concept', 'maps_to_chapter'].includes(trimmedStr(asRecord(fact.value).kind))) continue;
    links.push(fact);
  }
  const relations: KnowledgeEdge[] = [];
  for (const link of links) {
    const opened = await openKnowledgeEdgeRevision({ learner: tx.learner, read }, link.ref.id, { mode: 'following' })
      .catch(() => null);
    if (!opened) continue;
    const { edge } = opened;
    if ([edge.from, edge.to].every(e => snapshots.get(e.sourceUse.id)?.ref.rev === e.sourceUse.rev)) relations.push(edge);
  }
  const edges = relations.filter(e => e.kind === 'confusable' && e.from.kind === 'concept' && e.to.kind === 'concept')
    .map(e => ({ kind: e.kind, from: e.from.sourceUse.id, to: e.to.sourceUse.id, scope: e.scope, purpose: [purpose] }));
  const concepts: InterleavedConcept[] = [];
  const questions: InterleavedQuestion[] = [];
  const chapters = new Map<string, string>();
  for (const edge of relations) {
    if (edge.kind !== 'maps_to_chapter') continue;
    const chapter = asRecord(snapshots.get(edge.to.sourceUse.id)?.value);
    if (!chapter.archived && trimmedStr(chapter.title)) chapters.set(edge.from.sourceUse.id, trimmedStr(chapter.title));
  }
  for (const id of new Set(edges.flatMap(e => [e.from, e.to]))) {
    const concept = snapshots.get(id);
    const mastery = snap.masteryByConcept?.get(id);
    const subject = extractDiscipline(concept?.value);
    if (!concept || !subject || mastery?.beliefState !== 'observed') continue;
    if (matchesC5Refusal({ title: trimmedStr(asRecord(concept.value).title), topic: subject }, refusedTopics)) continue;
    concepts.push({
      id, subject, purpose: concept.purpose, beliefState: mastery.beliefState, stabilityDays: mastery.stabilityDays ?? null,
      lastAttemptAt: recordFlowAttempts(id, snap).find(a => a.verdict !== 'unanswered')?.occurredAt ?? null,
    });
    for (const link of relations) {
      if (link.kind !== 'targets_concept' || link.to.sourceUse.id !== id) continue;
      const question = snapshots.get(link.from.sourceUse.id);
      const chapter = chapters.get(link.from.sourceUse.id) ?? chapters.get(id);
      if (question?.type !== assetType || !chapter) continue;
      const item = await readQuestion(read, question, id, chapter).catch(() => null);
      if (item) questions.push(item);
    }
  }
  const pack = buildInterleavedDiscriminationPack({ context, concepts, edges, questions });
  if (!pack) return null;
  const id = stableId('blind-strategy', context.day, JSON.stringify(pack));
  const candidate: PlanCandidate = {
    id: 'strategy:' + id, focus: pack.focus, kind: 'probe', topic: pack.subject, minutes: pack.minutes,
    title: '盲选起手式 · ' + pack.subject, input: 'tap', open: { kind: 'activity', id, rev: 1 },
    reason: '试着分清两道易混的旧题，只选第一步。', evidence: pack.items.map(item => item.questionId),
    durationBasis: '两道题，只辨起手式。', delayImpact: '可以留到下次再辨析。',
  };
  return { candidate, pack };
}

export function strategyPrompt(pack: InterleavedPack, index: 0 | 1) {
  const item = pack.items[index];
  return { prompt: item.prompt, choices: pack.items.map(q => q.strategy).sort(), index, total: pack.items.length };
}

export function strategyEvidenceId(id: string, index: number) {
  return factId(stableId('strategy-answer', id, String(index)));
}

export function strategyAnswer(pack: InterleavedPack, index: 0 | 1, choice: number, taskId: string, day: string, recordedAt: string) {
  const item = pack.items[index];
  const neighbor = pack.items[index === 0 ? 1 : 0];
  const selected = strategyPrompt(pack, index).choices[choice];
  const correct = selected === item.strategy;
  const outcome = correct ? 'correct' : 'incorrect';
  const record = { kind: pack.focus, taskId, day, recordedAt, outcome, conceptId: item.conceptId };
  const data = {
    title: '盲选起手式',
    text: `第 ${index + 1} 题 · ${correct ? '选对了' : '再辨一辨'}\n[micro-drill:v1] ${JSON.stringify(record)}`,
  };
  const contrast = (q: typeof item) => ({ strategy: q.strategy, term: q.discriminator.term, change: q.discriminator.change });
  const { term, before, change, after } = item.discriminator;
  const feedback = correct ? {
    correct, chapterTitle: item.chapterTitle,
    reason: `「${term}」说明${before}，「${neighbor.strategy}」所需的「${neighbor.discriminator.term}」在这里没有保证。` +
      `若${change}，两种判断会分开（${after.join(' / ')}）。`,
  } : { correct, similarity: pack.scope, current: contrast(item), neighbor: contrast(neighbor) };
  return { data, feedback };
}
