import {
  commandId,
  createCommandReadContext,
  factId,
  isFactNotFound,
  listActiveFactsByTypes,
  stableId,
  type CommandId,
  type CommandReceipt,
  type FactId,
  type FactReadOptions,
  type FactSnapshot,
  type Json,
  type LearnerId,
  type ReadTransaction,
  type Revision,
} from '@mangekyo/kernel';
import { setStudyGoal } from './goal-values.ts';
import {
  buildOnboardingCompanionMemo,
  planRulePayloadsFromProposal,
  type OnboardingConcept,
  type OnboardingDiscipline,
  type OnboardingProposal,
} from './onboarding.ts';

export type OnboardingFactUse = { id: FactId; rev: Revision; accessEpoch: string };
export type OnboardingApplyResult = {
  goalId: string;
  ruleCount: number;
  disciplineCount: number;
  conceptCount: number;
  skippedExistingConcepts: number;
  edgeCount: number;
  questionCount: number;
  memoryUpdated: boolean;
};

export async function readOnboardingStatusCounts(tx: ReadTransaction, teachingPurpose: string) {
  const count = async (type: string, byPurpose = 'storage') =>
    (await listActiveFactsByTypes(tx, { types: [type], purpose: byPurpose, limit: 500 })).rows.length;
  const { rows } = await tx.query<{ kind: string; total: number }>(
    `SELECT r.data->>'kind' AS kind, count(*)::int AS total
     FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     WHERE f.learner_id=$1 AND f.type='content.asset' AND f.retracted_rev IS NULL AND r.kind='value'
       AND f.purpose && ARRAY['storage','all']::text[] AND r.data->>'kind' = ANY($2::text[]) GROUP BY 1`,
    [tx.learner, ['discipline', 'concept', 'question']],
  );
  const found = Object.fromEntries(rows.map(({ kind, total }) => [kind, total]));
  const { rows: [goal] } = await tx.query<{ text: string | null; total: number }>(
    `SELECT
      (SELECT r.data->>'text' FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
       WHERE f.learner_id=$1 AND f.type='activity.studyGoal' AND f.retracted_rev IS NULL AND r.kind='value'
         AND f.purpose && ARRAY['storage','all']::text[] ORDER BY r.tick DESC, f.id DESC LIMIT 1) AS text,
      (SELECT count(*)::int FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
       WHERE f.learner_id=$1 AND f.type='plan.rule' AND f.retracted_rev IS NULL AND r.kind='value'
         AND f.purpose && ARRAY['storage','all']::text[] AND r.data->>'kind'='exam') AS total`,
    [tx.learner],
  );
  return {
    goals: await count('activity.studyGoal'),
    memories: await count('companion.memory', teachingPurpose),
    disciplines: found.discipline ?? 0,
    concepts: found.concept ?? 0,
    questions: found.question ?? 0,
    goalText: goal?.text ?? '',
    upcomingExamCount: Number(goal?.total ?? 0),
  };
}

export function buildOnboardingStatusView(
  counts: Awaited<ReturnType<typeof readOnboardingStatusCounts>>,
  options: { hasModel: boolean; currentDate: string; timeZone: string },
) {
  return {
    needsOnboarding: !counts.goals && !counts.disciplines && !counts.concepts,
    completed: counts.goals > 0 || counts.disciplines > 0 || counts.concepts > 0,
    hasGoal: counts.goals > 0,
    hasDisciplines: counts.disciplines > 0,
    hasConcepts: counts.concepts > 0,
    hasQuestions: counts.questions > 0,
    hasMemory: counts.memories > 0,
    hasModel: options.hasModel,
    currentDate: options.currentDate,
    timeZone: options.timeZone,
    goalText: counts.goalText,
    disciplineCount: counts.disciplines,
    conceptCount: counts.concepts,
    questionCount: counts.questions,
    upcomingExamCount: counts.upcomingExamCount,
    counts,
  };
}

const makeId = (requestId: string, scope: string, key = '') => factId(stableId('onboarding', requestId, scope, key));
const makeUse = (receipt: CommandReceipt, fallback: FactId): OnboardingFactUse => ({
  id: fallback,
  rev: receipt.wrote.find(ref => ref.id === fallback)?.rev ?? (1 as Revision),
  accessEpoch: '0',
});
const readOrMissing = async <T>(load: () => Promise<T>): Promise<T | undefined> => {
  try {
    return await load();
  } catch (error) {
    if (isFactNotFound(error)) return undefined;
    throw error;
  }
};

export async function applyOnboardingProposalHost(options: {
  readonly requestId: string;
  readonly proposal: OnboardingProposal;
  readonly learner: LearnerId;
  readonly teachingPurpose: string;
  readonly researchPurpose: string;
  readonly configureResearchCommand: string;
  readonly memoryId: FactId;
  readonly researchSettingsId: FactId;
  readonly send: (command: { purpose: string; type: string; id: CommandId; input: Json }) => Promise<CommandReceipt>;
  readonly snapshot: <T>(run: (tx: ReadTransaction) => Promise<T>) => Promise<T>;
  readonly openConceptByName: (
    read: { fact: (id: FactId, opts: FactReadOptions) => Promise<FactSnapshot> },
    title: string,
  ) => Promise<{ snapshot: FactSnapshot } | undefined>;
  readonly buildSubQuestionAsset: (input: {
    learner: LearnerId;
    parent: OnboardingFactUse;
    title: string;
    prompt: string;
    answer: string;
    rubric: string;
  }) => Json;
  readonly authorizeModel: () => Promise<void>;
}) {
  const { requestId, proposal, teachingPurpose: purpose, send, snapshot } = options;
  const goalId = makeId(requestId, 'goal');
  const run = (type: string, key: string | number, input: Json, commandPurpose = purpose) =>
    send({ purpose: commandPurpose, type, id: commandId(stableId('onboarding-command', requestId, type, String(key))), input });
  const readFact = (tx: ReadTransaction, fact: FactId, opts: FactReadOptions, asPurpose = purpose) =>
    createCommandReadContext(tx, asPurpose).fact(fact, opts);
  const disciplines = new Map<string, OnboardingFactUse>();
  const concepts = new Map<string, OnboardingFactUse>();
  const applied: OnboardingApplyResult = {
    goalId,
    ruleCount: 0,
    disciplineCount: 0,
    conceptCount: 0,
    skippedExistingConcepts: 0,
    edgeCount: 0,
    questionCount: 0,
    memoryUpdated: true,
  };

  await run(setStudyGoal, 'goal', { id: goalId, data: { text: proposal.studyPlan.goalText, status: 'active' } }, 'storage');
  for (const [index, rule] of planRulePayloadsFromProposal(proposal).entries()) {
    const receipt = await run('plan.saveRule', `rule:${index}`, { id: makeId(requestId, 'rule', String(index)), expectedRev: null, data: rule }, 'storage');
    if (receipt.wrote.length) applied.ruleCount += 1;
  }

  const saveDiscipline = async (input: OnboardingDiscipline, index: number) => {
    const fact = makeId(requestId, 'discipline', input.key || String(index));
    const receipt = await run('content.saveDisciplineContext', `discipline:${input.key || index}`, {
      id: fact,
      purpose: ['storage', 'teaching'],
      title: input.title,
      discipline_context: {
        learningScope: input.learningScope,
        mastery: input.mastery,
        assessment: input.assessment,
        boundaries: input.boundaries,
      },
    });
    if (receipt.wrote.length) applied.disciplineCount += 1;
    const opened = makeUse(receipt, fact);
    disciplines.set(input.title, opened);
    disciplines.set(input.key, opened);
    return opened;
  };

  for (const [index, item] of proposal.disciplines.entries()) {
    await saveDiscipline(item, index);
  }
  if (!disciplines.size && proposal.knowledgeGraph.concepts.some(item => item.selected !== false)) {
    await saveDiscipline({
      key: 'general',
      title: '初始学习语境',
      learningScope: '冷启动初始化学习范围',
      mastery: '按当前目标持续校准',
      assessment: ['学习者确认与后续作答表现'],
      boundaries: ['冷启动阶段不推断未提供的考试或教材范围'],
    }, 0);
    applied.disciplineCount = Math.max(0, applied.disciplineCount - 1);
  }

  const sourceFor = (concept: OnboardingConcept) => disciplines.get(concept.subject) ?? disciplines.values().next().value!;
  for (const [index, concept] of proposal.knowledgeGraph.concepts.entries()) {
    if (concept.selected === false) continue;
    const entityId = makeId(requestId, 'concept', concept.key || String(index));
    const source = sourceFor(concept);
    try {
      const summary = concept.summary || [concept.subject, concept.semesterTag].filter(Boolean).join(' · ');
      const receipt = await run('content.createKnowledgeEntity', `concept:${concept.key || index}`, {
        id: entityId,
        purpose,
        ...(summary ? { summary } : {}),
        entity: { kind: 'concept', canonicalName: concept.title, aliases: [], merged_into: null },
        resolution: { decision: 'no-match', reason: `冷启动：${summary || concept.subject}`, candidates: [], sourceUses: [source] },
      });
      if (receipt.wrote.length) applied.conceptCount += 1;
      concepts.set(concept.key, makeUse(receipt, entityId));
    } catch (error) {
      const existing = await snapshot(tx =>
        options.openConceptByName({ fact: (eid, opts) => readFact(tx, eid, opts) }, concept.title),
      ).catch(() => undefined);
      if (!existing) throw error;
      applied.skippedExistingConcepts += 1;
      concepts.set(concept.key, {
        id: existing.snapshot.ref.id,
        rev: existing.snapshot.ref.rev,
        accessEpoch: existing.snapshot.accessEpoch,
      });
    }
  }

  for (const [index, edge] of proposal.knowledgeGraph.edges.entries()) {
    const from = concepts.get(edge.fromKey);
    const to = concepts.get(edge.toKey);
    if (!from || !to) continue;
    const receipt = await run('content.createKnowledgeEdge', `edge:${index}`, {
      id: makeId(requestId, 'edge', `${edge.fromKey}:${edge.toKey}:${edge.kind}`),
      purpose,
      edge: {
        kind: edge.kind,
        scope: edge.rationale || '冷启动知识关系',
        from: { kind: 'concept', sourceUse: from },
        to: { kind: 'concept', sourceUse: to },
        sourceUses: [from, to],
      },
    });
    if (receipt.wrote.length) applied.edgeCount += 1;
  }

  const linkTargets = async (scopeKey: string, qUse: OnboardingFactUse, keys: readonly string[], difficulty: string) => {
    for (const [key, concept] of keys.map(k => [k, concepts.get(k)] as const).filter((entry): entry is readonly [string, OnboardingFactUse] => Boolean(entry[1]))) {
      await run('content.createKnowledgeEdge', `targets:${scopeKey}:${key}`, {
        id: makeId(requestId, 'targets', `${scopeKey}:${key}`),
        purpose,
        edge: {
          kind: 'targets_concept',
          scope: `冷启动摸底：${difficulty}`,
          from: { kind: 'question', sourceUse: qUse },
          to: { kind: 'concept', sourceUse: concept },
          sourceUses: [qUse, concept],
        },
      });
    }
  };

  for (const [index, question] of proposal.starterQuestions.entries()) {
    if (question.selected === false) continue;
    const qKey = question.key || String(index);
    const questionId = makeId(requestId, 'question', qKey);
    const hasParts = Boolean(question.parts && question.parts.length >= 2);
    const answerBlock = !hasParts || question.answer || question.rubric
      ? [{ id: 'answer', parentId: null, body: { kind: 'text', text: `参考答案：${question.answer}\n评分要点：${question.rubric}` } }]
      : [];
    const receipt = await run('content.saveQuestion', `question:${qKey}`, {
      id: questionId,
      purpose,
      asset: {
        kind: 'question',
        title: question.title,
        promptBlockId: 'prompt',
        blocks: [{ id: 'prompt', parentId: null, body: { kind: 'text', text: question.prompt } }, ...answerBlock],
      },
    });
    if (!receipt.wrote.length) continue;
    const parentUse = makeUse(receipt, questionId);
    if (!hasParts) {
      applied.questionCount += 1;
      await linkTargets(question.key, parentUse, question.conceptKeys, question.difficulty);
      continue;
    }
    for (const part of question.parts!) {
      const partScope = `${qKey}:${part.key}`;
      const subId = makeId(requestId, 'question', partScope);
      const subReceipt = await run('content.saveQuestion', `question:${partScope}`, {
        id: subId,
        purpose,
        asset: options.buildSubQuestionAsset({
          learner: options.learner,
          parent: parentUse,
          title: `${question.title} ${part.label}`,
          prompt: `${part.label} ${part.prompt}`.trim(),
          answer: part.answer,
          rubric: part.rubric,
        }),
      });
      if (!subReceipt.wrote.length) continue;
      applied.questionCount += 1;
      const subUse = makeUse(subReceipt, subId);
      const edgeRec = await run('content.createKnowledgeEdge', `part_of:${partScope}`, {
        id: makeId(requestId, 'part_of', partScope),
        purpose,
        edge: {
          kind: 'part_of',
          scope: `大题 ${part.label} 小问`,
          from: { kind: 'question', sourceUse: subUse },
          to: { kind: 'question', sourceUse: parentUse },
          sourceUses: [subUse, parentUse],
        },
      });
      if (edgeRec.wrote.length) applied.edgeCount += 1;
      await linkTargets(partScope, subUse, part.conceptKeys.length ? part.conceptKeys : question.conceptKeys, question.difficulty);
    }
  }

  const memo = buildOnboardingCompanionMemo(proposal);
  const currentMem = await snapshot(tx =>
    readOrMissing(() => readFact(tx, options.memoryId, { mode: 'following' })).then(fact =>
      fact
        ? { rev: fact.ref.rev, text: typeof (fact.value as { text?: unknown })?.text === 'string' ? (fact.value as { text: string }).text : '' }
        : { rev: 0, text: '' },
    ),
  );
  if (currentMem.text !== memo) {
    await run('companion.saveMemory', `memory:${currentMem.rev}`, {
      id: options.memoryId,
      revision: currentMem.rev,
      data: { text: memo, endpoint: 'onboarding', providerId: 'onboarding', protocol: 'openai' },
    });
  }
  const researchRev = await snapshot(tx =>
    readOrMissing(() => readFact(tx, options.researchSettingsId, { mode: 'following' }, options.researchPurpose)).then(f => f?.ref.rev ?? 0),
  );
  if (researchRev === 0) {
    await run(options.configureResearchCommand, 'research', { id: options.researchSettingsId, revision: 0, enabled: true }, options.researchPurpose).catch(() => {});
  }
  await options.authorizeModel().catch(() => {});
  return {
    ok: true as const,
    applied,
    links: { today: '/today', graph: '/materials?tab=graph', bank: '/materials?tab=bank', companion: '/companion', me: '/me' },
  };
}
