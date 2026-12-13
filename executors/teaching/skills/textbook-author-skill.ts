import { teachingSkillSections } from '../skill-content.ts';
import { GENUI_CAPABILITY_REFERENCE, normalizeArtifact, verifyArtifactSecurityAndBindings } from '@mangekyo/presentation-runtime';
import { cleanText, isRecord, PromptComposer, whitelistedIds, type StructuredSkillSpec } from '@mangekyo/executor-agent-platform';
import type { AssembledLearnerContext } from '@mangekyo/kernel';
import { AuthoringError, runAuthoringSkill, type AuthoringUsage, type BackgroundSkillOptions } from '../authoring-shared.ts';
import type { CraftPlaybookSignal, RepresentationResearchPlan } from './faculty-representation-research-skill.ts';

type IdRef = { readonly id: string; readonly rev?: number; readonly title: string };
type ErrFields = { readonly errorStage?: string | null; readonly errorStageLabel?: string | null; readonly occurredAt?: string | null };
export type AuthoringConceptSummary = IdRef & { readonly summary?: string | null; readonly subject?: string | null };
export type AuthoringMasterySummary = {
  readonly level: string; readonly score?: number | null; readonly retrievability?: number | null;
  readonly evidenceCount?: number; readonly forgettingTrend?: string | null;
};
export type AuthoringMistakeSignal = ErrFields & {
  readonly attemptId?: string; readonly paperId?: string; readonly paperTitle?: string; readonly itemId?: string;
  readonly questionId?: string; readonly questionPrompt?: string; readonly verdict?: string;
  readonly summary: string; readonly learnerAnswer?: string | null;
};
export type AuthoringSourceSnippet = IdRef & { readonly kind?: string; readonly excerpt: string; readonly originLabel?: string | null };
export type AuthoringSourceQuestion = Omit<ErrFields, 'occurredAt'> & {
  readonly id: string; readonly rev?: number; readonly prompt: string; readonly answer?: string | null;
  readonly explanation?: string | null; readonly conceptIds?: readonly string[]; readonly attemptId?: string;
  readonly itemId?: string; readonly learnerAnswer?: string | null; readonly verdict?: string | null;
  readonly mistakeSummary?: string | null;
};
export type AuthoringStickingPointSignal = string | (ErrFields & {
  readonly kind?: string; readonly id?: string; readonly title: string; readonly excerpt: string;
});
export type ConceptAuthoringContext = {
  readonly mode?: 'full' | 'cheatsheet' | 'concept_gap' | 'mistake_variant';
  readonly hasSufficientBasis?: boolean; readonly emptyReason?: string | null; readonly topic: string;
  readonly concept?: AuthoringConceptSummary | null; readonly mastery?: AuthoringMasterySummary | null;
  readonly relatedConcepts?: readonly { readonly id: string; readonly title: string; readonly relation?: string }[];
  readonly mistakes?: readonly AuthoringMistakeSignal[]; readonly stickingPoints?: readonly AuthoringStickingPointSignal[];
  readonly sourceSnippets?: readonly AuthoringSourceSnippet[];
  readonly existingTextbookPages?: readonly (IdRef & { readonly excerpt?: string })[];
  readonly existingQuestionPrompts?: readonly string[]; readonly sourceQuestion?: AuthoringSourceQuestion | null;
  readonly witnessFactIds?: readonly string[]; readonly assembledContext?: AssembledLearnerContext;
  readonly representationPlan?: RepresentationResearchPlan | null;
  readonly craftPlaybooks?: readonly CraftPlaybookSignal[];
};
export type TextbookAuthorMode = 'full' | 'cheatsheet';
export type TextbookSectionKind = 'overview' | 'intuition' | 'explanation' | 'formula' | 'interactive'
  | 'pitfall' | 'example' | 'check' | 'checklist' | 'summary';
export type AuthoredTextbookCheckOption = { readonly text: string; readonly correct?: boolean };
export type AuthoredTextbookSection = {
  readonly heading: string; readonly kind: TextbookSectionKind; readonly body: string;
  readonly latex?: string; readonly bullets?: readonly string[]; readonly table?: readonly (readonly string[])[];
  readonly steps?: readonly string[]; readonly options?: readonly AuthoredTextbookCheckOption[];
  readonly explanation?: string; readonly interaction?: Record<string, unknown>; readonly sourceIds?: readonly string[];
};
export type AuthoredTextbookDraft = {
  readonly mode: TextbookAuthorMode; readonly title: string; readonly summary: string;
  readonly tags: readonly string[]; readonly sections: readonly AuthoredTextbookSection[]; readonly sourceIds: readonly string[];
};
export type TextbookAuthorOptions = BackgroundSkillOptions & { readonly mode?: TextbookAuthorMode };
export type TextbookAuthorResult = { readonly draft: AuthoredTextbookDraft; readonly usage: AuthoringUsage };
export type TextbookAssistAction = 'analogy' | 'interactive_lab' | 'micro_check';
export type TextbookAssistInput = {
  readonly pageTitle: string; readonly targetText: string; readonly surroundingContext?: string;
  readonly action: TextbookAssistAction; readonly note?: string; readonly assembledContext?: AssembledLearnerContext;
};
export type TextbookAssistBlockBody =
  | { readonly kind: 'text'; readonly text: string } | { readonly kind: 'interaction'; readonly view: Record<string, unknown> };
export type TextbookAssistOutput = { readonly body: TextbookAssistBlockBody; readonly usage: AuthoringUsage };

const sectionKinds = new Set<TextbookSectionKind>(['overview', 'intuition', 'explanation', 'formula',
  'interactive', 'pitfall', 'example', 'check', 'checklist', 'summary']);
const textbookText = teachingSkillSections('textbook-author-skill');
const FULL_PROMPT = textbookText('full').replace('{{genui}}', () => GENUI_CAPABILITY_REFERENCE);
const SCHEMA_HINT =
  textbookText('schema');
const sysPrompt = (mode: TextbookAuthorMode) => [
  textbookText('role'),
  textbookText('level'),
  mode === 'full' ? FULL_PROMPT : textbookText('cheatsheet'),
  SCHEMA_HINT,
].join('\n');

const validateInteraction = (raw: unknown): Record<string, unknown> | undefined => {
  const norm = normalizeArtifact(raw);
  return norm.ok && verifyArtifactSecurityAndBindings(norm.view).ok ? (norm.view as unknown as Record<string, unknown>) : undefined;
};
const sanitizeOptions = (raw: unknown): AuthoredTextbookCheckOption[] => (Array.isArray(raw)
  ? raw.filter(isRecord).map(o => ({
      text: cleanText(o.text, 300), ...(typeof o.correct === 'boolean' ? { correct: o.correct } : {}),
    })).filter(o => o.text).slice(0, 5) : []);
const quoteCallout = (tag: string, title: string, lines: readonly string[]) =>
  [`> [!${tag}] ${title}`, ...lines.flatMap(l => l.split(/\r?\n/)).map(l => `> ${l}`)].join('\n');
const cleanList = (raw: unknown, maxLen: number, maxItems: number) =>
  Array.isArray(raw) ? raw.map(v => cleanText(v, maxLen)).filter(Boolean).slice(0, maxItems) : [];

export function sanitizeTextbookSections(
  rawSections: unknown, allowedSources: ReadonlySet<string>,
  opts: { readonly minBody: number; readonly cellMax: number; readonly sourceMax: number; readonly includeLatex?: boolean },
): AuthoredTextbookSection[] | null {
  if (!Array.isArray(rawSections)) return null;
  const sections: AuthoredTextbookSection[] = [];
  for (const item of rawSections) {
    if (!isRecord(item) || sections.length >= 64) continue;
    const heading = cleanText(item.heading, 160);
    const body = cleanText(item.body, 8_000);
    const kind = typeof item.kind === 'string' && sectionKinds.has(item.kind as TextbookSectionKind)
      ? (item.kind as TextbookSectionKind) : null;
    const interaction = item.interaction !== undefined ? validateInteraction(item.interaction) : undefined;
    if (!heading || !kind || (body.length < opts.minBody && !(kind === 'interactive' && interaction))) continue;
    const latex = opts.includeLatex ? cleanText(item.latex, 4_000) : '';
    const bullets = cleanList(item.bullets, opts.cellMax, 12);
    const table = Array.isArray(item.table)
      ? item.table.filter(Array.isArray).map(r => r.map(v => cleanText(v, opts.cellMax)).slice(0, 6))
          .filter(r => r.some(Boolean)).slice(0, 12) : [];
    const steps = cleanList(item.steps, 800, 8);
    const options = sanitizeOptions(item.options);
    const explanation = cleanText(item.explanation, 1_000);
    const sourceIds = whitelistedIds(item.sourceIds, allowedSources, opts.sourceMax);
    sections.push({
      heading, kind, body, ...(latex ? { latex } : {}), ...(bullets.length ? { bullets } : {}), ...(table.length ? { table } : {}),
      ...(steps.length ? { steps } : {}), ...(options.length ? { options } : {}), ...(explanation ? { explanation } : {}),
      ...(interaction ? { interaction } : {}), ...(sourceIds.length ? { sourceIds } : {}),
    });
  }
  return sections;
}

function sanitizeDraft(raw: Record<string, unknown>, context: ConceptAuthoringContext, mode: TextbookAuthorMode): AuthoredTextbookDraft {
  const allowed = new Set([
    ...(context.sourceSnippets?.map(s => s.id) ?? []), ...(context.concept ? [context.concept.id] : []), ...(context.witnessFactIds ?? []),
  ]);
  const sections = sanitizeTextbookSections(raw.sections, allowed, { minBody: 8, cellMax: 500, sourceMax: 16, includeLatex: true });
  if (!sections) throw new AuthoringError('model_failed', '这次没能生成教材章节，请重试。');
  const title = cleanText(raw.title, 240);
  const summary = cleanText(raw.summary, 600);
  if (!title || !summary || sections.length < 2) throw new AuthoringError('model_failed', '教材内容还不完整，请重新生成。');
  const tags = [...new Set(cleanList(raw.tags, 40, 24))].slice(0, 12);
  return { mode, title, summary, tags, sections, sourceIds: whitelistedIds(raw.sourceIds, allowed, 16) };
}
const buildLayeredMessages = (sys: string, assembled: AssembledLearnerContext | undefined, user: string) => [
  ...(assembled ? PromptComposer.fromAssembledContext(assembled, { layer0: sys, includeDate: false }).systemMessages
    : [{ role: 'system' as const, content: sys }]),
  { role: 'user' as const, content: user },
];

export const TextbookAuthorSkill: StructuredSkillSpec<
  { readonly context: ConceptAuthoringContext; readonly mode: TextbookAuthorMode }, AuthoredTextbookDraft
> = {
  id: 'textbook-author', mode: 'background_deep', retryOnEmpty: 1, retryOnTruncated: true, autoRepairRounds: 1,
  buildPrompt: ({ context, mode }) => {
    const { assembledContext, ...serializable } = context;
    const user = `请围绕「${context.topic.trim()}」生成${mode === 'full' ? '完整教材' : '考前速查页'}。上下文：\n${JSON.stringify(serializable)}`;
    return buildLayeredMessages(sysPrompt(mode), assembledContext, user);
  },
  parse: (extracted, _raw, { context, mode }) => sanitizeDraft(extracted, context, mode),
};
export async function authorTextbookWithModel(
  context: ConceptAuthoringContext, options: TextbookAuthorOptions = {},
): Promise<TextbookAuthorResult> {
  if (!context.topic?.trim()) throw new AuthoringError('invalid_input', '教材生成需要非空主题。');
  const mode = options.mode ?? (context.mode === 'cheatsheet' ? 'cheatsheet' : 'full');
  const { output: draft, usage } = await runAuthoringSkill(TextbookAuthorSkill, { context, mode }, options);
  return { draft, usage };
}
const ASSIST_PROMPTS: Record<TextbookAssistAction, string> = {
  analogy: textbookText('analogy'),
  interactive_lab: textbookText('interactive_lab').replace('{{genui}}', () => GENUI_CAPABILITY_REFERENCE),
  micro_check: textbookText('micro_check'),
};
export const TextbookAssistSkill: StructuredSkillSpec<TextbookAssistInput, TextbookAssistBlockBody> = {
  id: 'textbook-assist', mode: 'background_deep', retryOnEmpty: 1, retryOnTruncated: true, autoRepairRounds: 1,
  buildPrompt: ({ assembledContext, ...payload }) =>
    buildLayeredMessages(
      [textbookText('level'), ASSIST_PROMPTS[payload.action]].join('\n'), assembledContext,
      `教材段落共创请求：\n${JSON.stringify(payload)}`,
    ),
  parse: (raw, _text, { action }) => {
    if (action === 'interactive_lab') {
      const title = cleanText(raw.title, 160);
      const view = validateInteraction(isRecord(raw.view) ? { ...(title && !raw.view.title ? { title } : {}), ...raw.view } : raw);
      if (!view) throw new AuthoringError('model_failed', '互动实验没能通过安全或格式检查，暂时无法展示。');
      return { kind: 'interaction', view };
    }
    const heading = cleanText(raw.heading, 120);
    if (action === 'analogy') {
      const lines = typeof raw.body === 'string' ? raw.body.split(/\r?\n/).map(l => cleanText(l, 1_500)).filter(Boolean) : [];
      if (!heading || !lines.length) throw new AuthoringError('model_failed', '直觉换例缺少标题或正文。');
      return { kind: 'text', text: quoteCallout('intuition', `直觉换例 · ${heading}`, lines) };
    }
    const question = cleanText(raw.question, 1_000);
    const options = sanitizeOptions(raw.options);
    const explanation = cleanText(raw.explanation, 1_000);
    if (!heading || !question || options.length < 2 || !options.some(o => o.correct))
      throw new AuthoringError('model_failed', '随读微检验缺少题干或有效选项。');
    const lines = [question, ...options.map(o => `- [${o.correct ? 'x' : ' '}] ${o.text}`), ...(explanation ? [`解析：${explanation}`] : [])];
    return { kind: 'text', text: quoteCallout('check', `随读微检验 · ${heading}`, lines) };
  },
};
export async function assistTextbookBlockWithModel(
  input: TextbookAssistInput, options: BackgroundSkillOptions = {},
): Promise<TextbookAssistOutput> {
  if (!input.targetText?.trim()) throw new AuthoringError('invalid_input', '共创助手需要非空目标段落。');
  const { output: body, usage } = await runAuthoringSkill(TextbookAssistSkill, input, options);
  return { body, usage };
}
