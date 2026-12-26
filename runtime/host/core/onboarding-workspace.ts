import { examScopeTitle } from '@mangekyo/contracts';
import { randomUUID } from 'node:crypto';
import {
  canonicalJsonString, commandId, factId, listFactsStatus, readFactRevHistory, readFactsWithRevs, stableId,
  type FactId, type Json, type LoadedModule, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { assetType, freezeQuestionAssessment, questionAsset } from '@mangekyo/module-content/views/asset-contract';
import { assertPrerequisiteDag, type PrerequisiteDagEdgeInput } from '@mangekyo/module-content/views/knowledge-edge';
import { knowledgeNameId } from '@mangekyo/module-content/views/knowledge-entity';
import {
  configureResearch, researchPurpose, researchSettingsType, restoreResearchSettingsCommand,
} from '@mangekyo/module-companion/views/research';
import { declarePreferenceCommand, learnerPreferenceType } from '@mangekyo/module-learner/views/understanding';
import goal from '@mangekyo/module-plan/facts/goal';
import rule from '@mangekyo/module-plan/facts/rule';
import { resolveOnboardingDiscipline, type OnboardingExam, type OnboardingPlan } from '@mangekyo/teaching/skills/onboarding-skill';
import { loadedCommandSchema, purpose, researchSettingsId } from './identity.ts';
import type { HostCommandInput, LearnerHost } from './learner-host.ts';

export type OnboardingModules = {
  plan: LoadedModule; content: LoadedModule; companion: LoadedModule; learner?: LoadedModule;
};
export type ManifestEntry = { factId: FactId; type: string; priorRev: number; priorRetracted?: boolean };
type WorkspaceCommand = { command: HostCommandInput & { input: Json & { id: FactId } }; factType: string };

function examRule(exam: OnboardingExam, disciplines: OnboardingPlan['disciplines']) {
  const subjects = exam.subjects.filter(Boolean).map(subject =>
    resolveOnboardingDiscipline(disciplines, subject, { allowSingleFallback: false })?.title ?? subject);
  const scope = [...new Set(subjects.map(examScopeTitle))];
  const base = scope.length ? Math.floor(100 / scope.length) : 0;
  const weights = scope.map((topic, i) => ({ topic, weight: i === scope.length - 1 ? 100 - base * i : base }));
  return { kind: 'exam', date: exam.date, title: exam.title, scope, weights };
}

export function disciplineInput(id: FactId, d: OnboardingPlan['disciplines'][number]) {
  const { learningScope, mastery, assessment, boundaries } = d;
  return {
    id, purpose: ['storage', 'teaching'], title: d.title,
    discipline_context: {
      learningScope, mastery,
      ...(d.calculatorAllowed === undefined ? {} : { calculatorAllowed: d.calculatorAllowed }),
      assessment: assessment.length ? assessment : [`用一道${d.title}短练习或一次口头讲解，检验自己掌握了多少。`],
      boundaries: boundaries.length ? boundaries : [`先围绕${d.title}的当前学习目标，暂时跳过还没学到的内容。`],
    },
  };
}

const newSource = (id: FactId) => ({ id, rev: 1 as Revision, accessEpoch: '0' });
type SourceUse = ReturnType<typeof newSource>;

function starterQuestion(q: OnboardingPlan['starterQuestions'][number], concepts: ReadonlyMap<string, SourceUse>) {
  const boundIds = [...new Set(q.conceptKeys.map(ck => concepts.get(ck)?.id).filter((v): v is FactId => Boolean(v)))];
  const base = boundIds.length ? Math.floor(1000 / boundIds.length) / 1000 : 0;
  const kcLinks = boundIds.map((kcId, idx) => ({
    kcId, role: 'target' as const, source: 'authored' as const,
    weight: Number((idx === boundIds.length - 1 ? 1 - base * idx : base).toFixed(4)),
  }));
  return {
    kind: 'question',
    title: q.title,
    promptBlockId: 'prompt',
    blocks: [
      { id: 'prompt', parentId: null, body: { kind: 'text', text: q.prompt } },
      { id: 'answer', parentId: null, body: { kind: 'text', text: `参考答案：${q.answer}\n评分要点：${q.rubric}` } },
    ],
    response_schema: [{ slotId: 'answer', schemaVersion: '1', fields: [{ kind: 'text', path: '' }] }],
    assessment_contract: [
      {
        criterionId: 'rubric',
        inputs: [{ slotId: 'answer', path: '' }],
        maximum: 1,
        missingEvidence: 'insufficient-evidence',
        evaluator: { id: 'workbook-text-rubric', version: '1' },
        parameters: { rubric: q.rubric, referenceAnswer: q.answer },
        ...(kcLinks.length ? { kcLinks } : {}),
      },
    ],
  };
}

async function lookupConcept(host: LearnerHost, tx: ReadTransaction, nameId: FactId) {
  const [name] = await readFactsWithRevs(tx, { ids: [nameId], includeRetracted: true });
  const entityId = (name?.data as { entityId?: unknown } | null)?.entityId;
  if (!name || name.retractedRev !== null || typeof entityId !== 'string') return { name, source: undefined };
  const asset = await host.readOrNull(tx, purpose, factId(entityId), { mode: 'following' });
  return { name, source: asset ? { id: asset.ref.id, rev: asset.ref.rev, accessEpoch: asset.accessEpoch } : undefined };
}

/** Resolve persisted references and validate every command before sending the first one. */
export async function prepareWorkspace(
  host: LearnerHost, tx: ReadTransaction, modules: OnboardingModules, requestId: string, plan: OnboardingPlan,
  { automatic, currentDate, explicitCampaign }: {
    automatic: boolean; currentDate: string; explicitCampaign: OnboardingPlan['campaign'] | undefined;
  },
) {
  if (!plan.disciplines.length || !plan.concepts.length) throw new Error('Empty onboarding curriculum');
  const commands: WorkspaceCommand[] = [];
  const prior = new Map<FactId, ManifestEntry>();
  const ids = new Set<FactId>();
  const mkId = (kind: string, key = '') => factId(stableId('onboarding', requestId, kind, key));
  const add = (
    module: LoadedModule, type: string, key: string, input: Json & { id: FactId }, factType: string,
    cmdPurpose = purpose, commandIdOverride?: ReturnType<typeof commandId>,
  ) => {
    if (ids.has(input.id)) throw new Error('Duplicate onboarding fact ID');
    const id = commandIdOverride ?? commandId(stableId('ob-cmd', requestId, type, key));
    canonicalJsonString(input);
    loadedCommandSchema(module, type).schema.parse(input);
    ids.add(input.id);
    commands.push({ command: { purpose: cmdPurpose, type, id, input }, factType });
    return newSource(input.id);
  };

  const goalId = mkId('goal');
  add(modules.plan, 'activity.setStudyGoal', 'goal', {
    id: goalId, data: { text: plan.goalText, status: 'active' },
  }, goal.type, 'storage');
  const addRule = (key: string, data: Json, suffix = key) => {
    add(modules.plan, 'plan.saveRule', key, {
      id: mkId('rule', suffix), expectedRev: null, data: rule.schema.parse(data),
    }, rule.type, 'storage');
  };
  // 有未过期的考期时，由日程驱动节奏。模型建议不能代替学习者手动切档。
  const hasUpcomingExam = plan.exams?.some(exam => exam.date >= currentDate);
  const campaign = explicitCampaign ?? (hasUpcomingExam ? undefined : plan.campaign);
  if (campaign && campaign !== 'steady') addRule('r0', { kind: 'campaign', campaign }, '0');
  addRule('r1', { kind: 'daily_budget', minutes: plan.dailyMinutes }, '1');
  for (const [i, exam] of (plan.exams ?? []).entries()) addRule(`exam:${i}`, examRule(exam, plan.disciplines));
  for (const weekday of plan.restWeekdays ?? []) addRule(`rest:${weekday}`, { kind: 'rest_weekday', weekday });

  const disciplines = plan.disciplines.map((d, i) => {
    const source = add(modules.content, 'content.saveDisciplineContext', `d:${i}`,
      disciplineInput(mkId('disc', d.key || String(i)), d), 'content.disciplineContext');
    return { key: d.key, title: d.title, source };
  });

  const concepts = new Map<string, SourceUse>();
  const names = new Map<FactId, SourceUse>();
  for (const [i, c] of plan.concepts.entries()) {
    if (concepts.has(c.key)) throw new Error('Duplicate onboarding concept key');
    const discipline = resolveOnboardingDiscipline(disciplines, c.subject);
    if (!discipline) throw new Error('无法唯一确定知识点所属的学科。');
    const nameId = await knowledgeNameId('concept', c.title);
    let source = names.get(nameId);
    if (!source) {
      const current = await lookupConcept(host, tx, nameId);
      source = current.source;
      if (!source) {
        const id = mkId('concept', c.key || String(i));
        const restoring = current.name != null && current.name.retractedRev !== null;
        const [existing] = restoring ? await listFactsStatus(tx, [id]) : [];
        const restoreId = restoring ? commandId(stableId('ob-cmd', requestId, 'content.restoreKnowledgeEntity', `c:${i}`)) : undefined;
        source = add(modules.content, 'content.createKnowledgeEntity', `c:${i}`, {
          id, purpose, summary: (c.summary || discipline.title).trim(),
          entity: { kind: 'concept', canonicalName: c.title, aliases: [], merged_into: null },
          resolution: {
            decision: 'no-match', reason: restoring ? '冷启动恢复' : '冷启动初始化', candidates: [], sourceUses: [discipline.source],
          },
          ...(restoring && { restore: true, assetExists: Boolean(existing), nameSticky: current.name!.sticky }),
        }, 'content.knowledgeEntity', purpose, restoreId);
        if (existing) source = { id, rev: existing.currentRev as Revision, accessEpoch: existing.accessEpoch };
        if (restoring) {
          prior.set(nameId, {
            factId: nameId, type: 'content.knowledgeName', priorRev: current.name!.currentRev, priorRetracted: true,
          });
        }
      }
      names.set(nameId, source);
    }
    concepts.set(c.key, source);
  }

  const addEdge = (
    key: string, id: FactId, kind: string, scope: string, fromKind: 'concept' | 'question', from: SourceUse, to: SourceUse,
  ) => add(modules.content, 'content.createKnowledgeEdge', key, {
    id, purpose, edge: {
      kind, scope, from: { kind: fromKind, sourceUse: from }, to: { kind: 'concept', sourceUse: to }, sourceUses: [from, to],
    },
  }, 'content.knowledgeEdge');

  const prerequisiteEdges: PrerequisiteDagEdgeInput[] = [];
  for (const [i, e] of plan.edges.entries()) {
    const from = concepts.get(e.fromKey);
    const to = concepts.get(e.toKey);
    if (!from || !to) throw new Error('Unresolved onboarding edge');
    addEdge(`e:${i}`, mkId('edge', String(i)), e.kind, e.rationale, 'concept', from, to);
    prerequisiteEdges.push({ kind: e.kind, fromId: from.id, toId: to.id });
  }
  assertPrerequisiteDag(prerequisiteEdges);
  for (const [i, q] of plan.starterQuestions.entries()) {
    const id = mkId('q', q.key || String(i));
    const asset = starterQuestion(q, concepts);
    const question = add(modules.content, 'content.saveQuestion', `q:${i}`, { id, purpose, asset }, assetType);
    freezeQuestionAssessment(questionAsset(asset), question);
    for (const key of new Set(q.conceptKeys)) {
      const concept = concepts.get(key);
      if (concept) {
        addEdge(
          `t:${i}:${key}`, mkId('tgt', `${i}:${key}`), 'targets_concept', `冷启动摸底：${q.difficulty}`,
          'question', question, concept,
        );
      }
    }
  }

  const memo = plan.companionMemo.trim();
  if (modules.learner && memo) {
    add(modules.learner, declarePreferenceCommand, 'pref:memo', {
      id: mkId('pref', 'memo'), data: { text: memo, tags: ['onboarding', `onboarding-day:${currentDate}`], scope: {} },
      teach: false, research: false,
    }, learnerPreferenceType, 'storage');
  }
  // 一句话目标只授权教学。旧入口沿用原有研究授权与撤回语义。
  if (!automatic) {
    const [status] = await listFactsStatus(tx, [researchSettingsId]);
    if (!status) {
      add(modules.companion, configureResearch, 'research', {
        id: researchSettingsId, revision: 0, enabled: true,
      }, researchSettingsType, researchPurpose);
    } else if (status.retractedRev !== null) {
      const [revision] = await readFactRevHistory(tx, { factIds: [researchSettingsId], kind: 'value', order: 'rev_desc', limit: 1 });
      const value = revision?.data;
      const data = value && typeof value === 'object' && !Array.isArray(value)
        ? { ...value, enabled: true }
        : { enabled: true, coordinatorRef: randomUUID() };
      add(modules.companion, restoreResearchSettingsCommand, 'research', { id: researchSettingsId, data },
        researchSettingsType, researchPurpose, commandId(stableId('ob-restore-research', requestId)));
      prior.set(researchSettingsId, {
        factId: researchSettingsId, type: researchSettingsType, priorRev: status.currentRev, priorRetracted: true,
      });
    }
  }
  return { commands, prior, goalId, conceptCount: concepts.size };
}
