import { teachingSkillBody } from '../skill-content.ts';
import { passesRigorCheck, questionPromptWithMaterials, rigorSelfCheck } from './question-rigor.ts';
import { cleanText, isRecord, stringList, whitelistedIds } from '@mangekyo/executor-agent-platform';
import {
  mapAgentErrorToTeachingError,
  resolveBackgroundProvider,
  runBackgroundSkill,
  type AuthoringUsage,
  type BackgroundSkill,
  type BackgroundSkillOptions,
} from '../authoring-shared.ts';

export type KnowledgeMaintenanceConcept = Readonly<{
  id: string; title: string; summary?: string | null; masteryLevel?: string;
  attemptCount?: number; errorStages?: readonly string[]; linkedQuestionCount?: number;
}>;
export type KnowledgeMaintenanceEdge = Readonly<{ fromId: string; toId: string; kind: string }>;
export type KnowledgeMaintenanceSignal = Readonly<{ id: string; kind: string; title: string; excerpt: string }>;
export type KnowledgeMaintenanceContext = Readonly<{
  concepts: readonly KnowledgeMaintenanceConcept[]; edges: readonly KnowledgeMaintenanceEdge[];
  recentSignals: readonly KnowledgeMaintenanceSignal[]; currentDate: string;
  textbookTarget?: { title: string; conceptIds: readonly string[]; sourceIds: readonly string[]; reason: string; pageId?: string };
  textbookPages?: readonly Readonly<{ id: string; title: string; excerpt?: string; conceptIds?: readonly string[]; updatedTick?: string }>[];
}>;
export type KnowledgeMaintenanceEdgeSuggestion = Readonly<{ fromId: string; toId: string; kind: 'prereq_of' | 'related_to'; rationale: string }>;
export type KnowledgeMaintenanceSummaryUpdate = Readonly<{ conceptId: string; summary: string; rationale: string }>;
export type KnowledgeMaintenancePrepNote = Readonly<{ title: string; focusConceptIds: string[]; summary: string; actionSteps: string[] }>;
export type KnowledgeMaintenanceTextbookUpdate = Readonly<{
  pageId: string; conceptIds?: readonly string[]; changeSummary: string; rationale: string; suggestedAddition?: string;
}>;
export type KnowledgeMaintenanceQuestionSuggestion = Readonly<{
  conceptId: string; prompt: string; answer: string; explanation: string;
  pythonCheck?: string;
  difficulty?: 'foundation' | 'standard' | 'challenge'; errorStage?: string; rationale: string;
}>;
export type KnowledgeMaintenanceProposal = Readonly<{
  shouldAct: boolean; rationale: string; suggestedEdges: KnowledgeMaintenanceEdgeSuggestion[];
  suggestedSummaryUpdates: KnowledgeMaintenanceSummaryUpdate[]; suggestedPrepNote?: KnowledgeMaintenancePrepNote;
  suggestedTextbookUpdates?: KnowledgeMaintenanceTextbookUpdate[];
  suggestedTextbookPages?: { mode: 'full' | 'cheatsheet'; title: string; conceptIds: string[]; basis: string; sourceIds: string[] }[];
  suggestedQuestions?: KnowledgeMaintenanceQuestionSuggestion[];
}>;
export type KnowledgeMaintenanceOptions = BackgroundSkillOptions;
export type KnowledgeMaintenanceResult = Readonly<{ proposal: KnowledgeMaintenanceProposal; usage: AuthoringUsage }>;
const noopProposal = (rationale: string): KnowledgeMaintenanceProposal => ({
  shouldAct: false, rationale, suggestedEdges: [], suggestedSummaryUpdates: [],
});

const sysPrompt = [teachingSkillBody('maintenance-skill'), rigorSelfCheck].join('\n');

function buildUserPrompt(context: KnowledgeMaintenanceContext): string {
  const target = context.textbookTarget,
    update = target?.pageId ? target : undefined;
  return `请根据以下学习者知识库快照（日期 ${context.currentDate}）判断是否需要执行高信号维护，并输出 JSON：\n${JSON.stringify({
    currentDate: context.currentDate,
    ...(target
      ? {
          textbookTarget: {
            title: target.title,
            conceptIds: target.conceptIds,
            sourceIds: target.sourceIds,
            reason: target.reason,
            pageId: target.pageId,
          },
        }
      : {}),
    concepts: context.concepts
      .filter(c => !update || update.conceptIds.includes(c.id))
      .slice(0, 80)
      .map(c => ({
        id: c.id,
        title: c.title,
        summary: c.summary ?? null,
        ...(c.masteryLevel ? { masteryLevel: c.masteryLevel } : {}),
        ...(c.attemptCount !== undefined ? { attemptCount: c.attemptCount } : {}),
        ...(c.errorStages?.length ? { errorStages: c.errorStages.slice(0, 6) } : {}),
        ...(c.linkedQuestionCount !== undefined ? { linkedQuestionCount: c.linkedQuestionCount } : {}),
      })),
    edges: update ? [] : context.edges.slice(0, 120).map(e => ({ fromId: e.fromId, toId: e.toId, kind: e.kind })),
    recentSignals: context.recentSignals
      .filter(s => !update || update.sourceIds.includes(s.id))
      .slice(0, 30)
      .map(s => ({ id: s.id, kind: s.kind, title: s.title, excerpt: s.excerpt.slice(0, 300) })),
    textbookPages:
      context.textbookPages
        ?.filter(p => !update || p.id === update.pageId)
        .slice(0, 20)
        .map(p => ({
          id: p.id,
          title: p.title,
          ...(p.excerpt !== undefined ? { excerpt: p.excerpt.slice(0, 400) } : {}),
          ...(p.conceptIds?.length ? { conceptIds: p.conceptIds } : {}),
          ...(p.updatedTick !== undefined ? { updatedTick: p.updatedTick } : {}),
        })) ?? [],
  })}`;
}

function sanitizeProposal(raw: Record<string, unknown>, context: KnowledgeMaintenanceContext): KnowledgeMaintenanceProposal {
  const conceptIds = new Set(context.concepts.map(c => c.id));
  const existing = new Set<string>();
  for (const e of context.edges) {
    existing.add(`${e.fromId}\0${e.toId}\0${e.kind}`);
    if (e.kind === 'related_to') existing.add(`${e.toId}\0${e.fromId}\0related_to`);
  }
  const rawRationale = cleanText(raw.rationale, 320);
  if (raw.shouldAct !== true) return noopProposal(rawRationale || '当前无高信号维护项，保持知识库现状。');
  const seenEdges = new Set<string>(), suggestedEdges: KnowledgeMaintenanceEdgeSuggestion[] = [];
  for (const item of Array.isArray(raw.suggestedEdges) ? raw.suggestedEdges : []) {
    if (suggestedEdges.length >= 6 || !isRecord(item)) continue;
    const fromId = typeof item.fromId === 'string' ? item.fromId.trim() : '', toId = typeof item.toId === 'string' ? item.toId.trim() : '';
    const kind = item.kind === 'prereq_of' || item.kind === 'related_to' ? item.kind : null, rationale = cleanText(item.rationale, 240);
    if (!fromId || !toId || fromId === toId || !kind || !rationale || !conceptIds.has(fromId) || !conceptIds.has(toId)) continue;
    const key = `${fromId}\0${toId}\0${kind}`, rev = kind === 'related_to' ? `${toId}\0${fromId}\0related_to` : '';
    if (existing.has(key) || seenEdges.has(key) || (rev && seenEdges.has(rev))) continue;
    seenEdges.add(key);
    suggestedEdges.push({ fromId, toId, kind, rationale });
  }
  let suggestedPrepNote: KnowledgeMaintenancePrepNote | undefined;
  if (isRecord(raw.suggestedPrepNote)) {
    const title = cleanText(raw.suggestedPrepNote.title, 120), summary = cleanText(raw.suggestedPrepNote.summary, 400);
    const focusConceptIds = whitelistedIds(raw.suggestedPrepNote.focusConceptIds, conceptIds, 5);
    const actionSteps = stringList(raw.suggestedPrepNote.actionSteps, 5, 200);
    if (title && summary && focusConceptIds.length && actionSteps.length) suggestedPrepNote = { title, focusConceptIds, summary, actionSteps };
  }
  const target = context.textbookTarget;
  const suggestedTextbookPages: NonNullable<KnowledgeMaintenanceProposal['suggestedTextbookPages']> = [];
  if (target && !target.pageId && Array.isArray(raw.suggestedTextbookPages)) {
    const page = raw.suggestedTextbookPages.find(isRecord);
    const pageConceptIds = whitelistedIds(page?.conceptIds, new Set(target.conceptIds));
    const rawSourceIds = Array.isArray(page?.sourceIds) ? page.sourceIds : [];
    const validSourceIds = rawSourceIds.every((id): id is string => typeof id === 'string' && target.sourceIds.includes(id.trim()));
    if (page && (page.mode === 'full' || page.mode === 'cheatsheet') && pageConceptIds.length >= 1 && validSourceIds) {
      const title = cleanText(page.title, 240), basis = cleanText(page.basis, 500);
      if (title && basis) suggestedTextbookPages.push({ mode: page.mode, title, basis, conceptIds: pageConceptIds, sourceIds: rawSourceIds.map(id => id.trim()) });
    }
  }
  const pageIds = new Set(context.textbookPages?.map(p => p.id) ?? []), suggestedTextbookUpdates: KnowledgeMaintenanceTextbookUpdate[] = [];
  for (const item of Array.isArray(raw.suggestedTextbookUpdates) ? raw.suggestedTextbookUpdates : []) {
    if (suggestedTextbookUpdates.length >= 2 || !isRecord(item)) continue;
    const pageId = typeof item.pageId === 'string' ? item.pageId.trim() : '', changeSummary = cleanText(item.changeSummary, 240);
    const rationale = cleanText(item.rationale, 320), suggestedAddition = cleanText(item.suggestedAddition, 4_000);
    if (!pageIds.has(pageId) || !changeSummary || !rationale) continue;
    const updateConceptIds = whitelistedIds(item.conceptIds, conceptIds, 8);
    suggestedTextbookUpdates.push({
      pageId, ...(updateConceptIds.length ? { conceptIds: updateConceptIds } : {}),
      changeSummary, rationale, ...(suggestedAddition ? { suggestedAddition } : {}),
    });
  }
  const suggestedQuestions: KnowledgeMaintenanceQuestionSuggestion[] = [];
  for (const item of Array.isArray(raw.suggestedQuestions) ? raw.suggestedQuestions : []) {
    if (suggestedQuestions.length >= 2 || !isRecord(item)) continue;
    const conceptId = typeof item.conceptId === 'string' ? item.conceptId.trim() : '';
    const prompt = cleanText(questionPromptWithMaterials(item, 2400, raw), 2400);
    if (!passesRigorCheck(item.rigor, prompt)) continue;
    const pythonCheck = typeof item.pythonCheck === 'string' ? item.pythonCheck.trim() : '';
    if (item.pythonCheck !== undefined && (!pythonCheck || pythonCheck.length > 500)) continue;
    const answer = cleanText(item.answer, 4_000), explanation = cleanText(item.explanation, 4_000), rationale = cleanText(item.rationale, 320);
    if (!conceptIds.has(conceptId) || !prompt || !answer || !explanation || !rationale) continue;
    const difficulty = item.difficulty === 'foundation' || item.difficulty === 'standard' || item.difficulty === 'challenge' ? item.difficulty : undefined;
    const errorStage = cleanText(item.errorStage, 80);
    suggestedQuestions.push({
      conceptId, prompt, answer, explanation, rationale,
      ...(pythonCheck ? { pythonCheck } : {}),
      ...(difficulty ? { difficulty } : {}), ...(errorStage ? { errorStage } : {}),
    });
  }
  const hasAction = suggestedEdges.length > 0 || suggestedPrepNote !== undefined || suggestedTextbookUpdates.length > 0
    || suggestedTextbookPages.length > 0 || suggestedQuestions.length > 0;
  if (!hasAction) return noopProposal(rawRationale || '校验后无有效高信号维护项，保持现状。');
  return {
    shouldAct: true, rationale: rawRationale || '发现需要维护的高信号知识点或关联。',
    suggestedEdges, suggestedSummaryUpdates: [],
    ...(suggestedPrepNote ? { suggestedPrepNote } : {}),
    ...(suggestedTextbookUpdates.length ? { suggestedTextbookUpdates } : {}),
    ...(suggestedTextbookPages.length ? { suggestedTextbookPages } : {}),
    ...(suggestedQuestions.length ? { suggestedQuestions } : {}),
  };
}

export const MaintenanceSkill: BackgroundSkill<KnowledgeMaintenanceContext, KnowledgeMaintenanceProposal> = {
  recipe: 'maintenance-skill',
  id: 'knowledge-maint', mode: 'background', autoRepairRounds: 0,
  buildPrompt: ctx => [{ role: 'system', content: sysPrompt }, { role: 'user', content: buildUserPrompt(ctx) }],
  parse: (extracted, _raw, ctx) => sanitizeProposal(extracted, ctx),
};

export async function proposeKnowledgeMaintenanceWithAgent(
  context: KnowledgeMaintenanceContext,
  options: KnowledgeMaintenanceOptions = {},
): Promise<KnowledgeMaintenanceResult> {
  const { profile } = resolveBackgroundProvider(options.provider);
  if (!context.concepts.length) return { proposal: noopProposal('当前知识图谱尚无概念节点，无需执行维护。'), usage: { model: profile.model, durationMs: 0 } };
  try {
    const { output: proposal, usage } = await runBackgroundSkill(MaintenanceSkill, context, options);
    if (options.packRecipe && !proposal.suggestedEdges.length) return { proposal: noopProposal(proposal.rationale), usage };
    return { proposal, usage };
  } catch (error) {
    throw mapAgentErrorToTeachingError(error);
  }
}
