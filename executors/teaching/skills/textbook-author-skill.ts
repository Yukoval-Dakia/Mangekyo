import { teachingSkillSections } from '../skill-content.ts';
import { normalizeArtifact, verifyArtifactSecurityAndBindings } from '@mangekyo/presentation-runtime';
import { cleanText, isRecord, PromptComposer, whitelistedIds, type StructuredSkillSpec } from '@mangekyo/executor-agent-platform';
import { mkxSummary, splitMkxSegments, stripMkxToFallback, validateMkxSource } from '@mangekyo/presentation-runtime/mkx';
import { isSpoilerMarkup, type AssembledLearnerContext } from '@mangekyo/kernel';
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
type TextbookDiagram = { readonly source: string; readonly fallback: string; readonly title?: string };
export type AuthoredTextbookSection = {
  readonly mkx?: TextbookDiagram;
  readonly questionId?: string;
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
  | ({ readonly kind: 'mkx' } & TextbookDiagram)
  | { readonly kind: 'text'; readonly text: string } | { readonly kind: 'interaction'; readonly view: Record<string, unknown> };
export type TextbookAssistOutput = { readonly body: TextbookAssistBlockBody; readonly usage: AuthoringUsage };

const sectionKinds = new Set<TextbookSectionKind>(['overview', 'intuition', 'explanation', 'formula',
  'interactive', 'pitfall', 'example', 'check', 'checklist', 'summary']);
const textbookText = teachingSkillSections('textbook-author-skill');
const withDiagramGuide = (section: string) => textbookText(section).replace('{{genui}}', () => textbookText('mkx'));
const FULL_PROMPT = withDiagramGuide('full');
const SCHEMA_HINT = textbookText('schema');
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

function diagramLabel(value: unknown, limit: number) {
  if (typeof value !== 'string' || !value.isWellFormed()) return;
  const label = mkxSummary(cleanText(stripMkxToFallback(value), limit));
  if (label && !isSpoilerMarkup(label) && !/@calc_|assessment[_-]?contract/i.test(label)) return label;
  return undefined;
}

function readDiagram(raw: Record<string, unknown>): { mkx?: TextbookDiagram; fallback?: string } {
  if (raw.mkx === undefined && raw.source === undefined) return {};
  const data = isRecord(raw.mkx) ? raw.mkx : raw;
  const value = typeof raw.mkx === 'string' ? raw.mkx : data.source;
  const code = typeof value === 'string' ? value.trim() : '';
  const segments = splitMkxSegments(code);
  const fence = segments.length === 1 && segments[0]?.kind === 'mkx' ? segments[0] : undefined;
  const fallback = diagramLabel(data.fallback ?? raw.fallback ?? fence?.fallback, 1000);
  if (!fallback) return {};
  const source = fence?.source.trim() ?? code;
  if (!source.isWellFormed() || source.includes('\0') || fence?.closed === false || source.includes('```')) return { fallback };
  const result = validateMkxSource(source);
  if (!result.ok || !result.doc.children.some(node => node.kind === 'element') || isSpoilerMarkup(source)) return { fallback };
  const title = diagramLabel(data.title ?? raw.title ?? fence?.title, 180);
  return { mkx: { source, fallback, ...(title ? { title } : {}) } };
}

const sanitizeOptions = (raw: unknown): AuthoredTextbookCheckOption[] => (Array.isArray(raw)
  ? raw.filter(isRecord).map(o => ({
      text: cleanText(o.text, 300), ...(typeof o.correct === 'boolean' ? { correct: o.correct } : {}),
    })).filter(o => o.text).slice(0, 5) : []);
const quoteCallout = (tag: string, title: string, lines: readonly string[]) =>
  [`> [!${tag}] ${title}`, ...lines.flatMap(l => l.split(/\r?\n/)).map(l => `> ${l}`)].join('\n');
const cleanList = (raw: unknown, maxLen: number, maxItems: number) =>
  Array.isArray(raw) ? raw.map(v => cleanText(v, maxLen)).filter(Boolean).slice(0, maxItems) : [];

type SectionLimits = {
  readonly minBody: number; readonly cellMax: number; readonly sourceMax: number; readonly includeLatex?: boolean;
};

export function sanitizeTextbookSections(rawSections: unknown, allowedSources: ReadonlySet<string>, opts: SectionLimits) {
  return parseSections(rawSections, allowedSources, opts)?.sections ?? null;
}

function parseSections(rawSections: unknown, allowedSources: ReadonlySet<string>, opts: SectionLimits) {
  if (!Array.isArray(rawSections)) return null;
  let droppedDiagram = false;
  const sections: AuthoredTextbookSection[] = [];
  for (const item of rawSections) {
    if (!isRecord(item) || sections.length >= 64) continue;
    const heading = cleanText(item.heading, 160);
    const kind = typeof item.kind === 'string' && sectionKinds.has(item.kind as TextbookSectionKind)
      ? (item.kind as TextbookSectionKind) : null;
    if (!heading || !kind) continue;
    // Extract before cleanText flattens Markdown line breaks and Sim comments.
    const prose = typeof item.body === 'string' ? item.body : '';
    const parts = prose.includes('```') ? splitMkxSegments(prose) : [];
    const fenced = parts.find(part => part.kind === 'mkx');
    const text = fenced ? parts.map(part => part.kind === 'text' ? part.text : '').join(' ') : prose;
    let body = cleanText(text, 8_000);
    const diagram = fenced && item.mkx === undefined && item.source === undefined
      ? { ...item, mkx: { ...fenced, source: fenced.closed ? fenced.source : '' } } : item;
    const { mkx, fallback } = readDiagram(diagram);
    const interaction = !mkx && item.interaction !== undefined ? validateInteraction(item.interaction) : undefined;
    const hasLab = kind === 'interactive' && (mkx || interaction);
    if (!hasLab && body.length < opts.minBody) {
      if (!fallback || interaction) {
        if (kind === 'interactive' && (diagram.mkx !== undefined || diagram.source !== undefined)) droppedDiagram = true;
        continue;
      }
      body = [body, fallback].filter(Boolean).join(' ');
    }
    const questionId = kind === 'check' && typeof item.questionId === 'string' && allowedSources.has(item.questionId)
      ? item.questionId : undefined;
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
      heading, kind, body, ...(mkx ? { mkx } : {}), ...(questionId ? { questionId } : {}),
      ...(latex ? { latex } : {}), ...(bullets.length ? { bullets } : {}), ...(table.length ? { table } : {}),
      ...(steps.length ? { steps } : {}), ...(options.length ? { options } : {}), ...(explanation ? { explanation } : {}),
      ...(interaction ? { interaction } : {}), ...(sourceIds.length ? { sourceIds } : {}),
    });
  }
  return { sections, droppedDiagram };
}

function sanitizeDraft(raw: Record<string, unknown>, context: ConceptAuthoringContext, mode: TextbookAuthorMode): AuthoredTextbookDraft {
  const allowed = new Set([
    ...(context.sourceSnippets?.map(s => s.id) ?? []), ...(context.concept ? [context.concept.id] : []), ...(context.witnessFactIds ?? []),
  ]);
  const parsed = parseSections(raw.sections, allowed, { minBody: 8, cellMax: 500, sourceMax: 16, includeLatex: true });
  if (!parsed) throw new AuthoringError('model_failed', '这次没能生成教材章节，请重试。');
  const { sections, droppedDiagram } = parsed;
  const title = cleanText(raw.title, 240);
  const summary = cleanText(raw.summary, 600);
  // A discarded illustration must not invalidate an otherwise readable two-section chapter.
  const readableRemainder = mode === 'full' && droppedDiagram && sections.length === 1 && sections[0]!.body.length >= 8;
  if (!title || !summary || (sections.length < 2 && !readableRemainder))
    throw new AuthoringError('model_failed', '教材内容还不完整，请重新生成。');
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
  interactive_lab: withDiagramGuide('interactive_lab'),
  micro_check: textbookText('micro_check'),
};
export const TextbookAssistSkill: StructuredSkillSpec<TextbookAssistInput, TextbookAssistBlockBody> = {
  id: 'textbook-assist', mode: 'background_deep', retryOnEmpty: 1, retryOnTruncated: true, autoRepairRounds: 1,
  buildPrompt: ({ assembledContext, ...payload }) =>
    buildLayeredMessages(
      [textbookText('level'), ASSIST_PROMPTS[payload.action]].join('\n'), assembledContext,
      `教材段落共创请求：\n${JSON.stringify(payload)}`,
    ),
  extractObject: (text, { action }) =>
    action === 'interactive_lab' && /^`{3,}\s*mkx\b/i.test(text.trimStart()) ? { source: text } : undefined,
  parse: (raw, _text, { action }) => {
    if (action === 'interactive_lab') {
      const { mkx } = readDiagram(raw);
      if (mkx) return { kind: 'mkx', ...mkx };
      const title = cleanText(raw.title, 160);
      for (const candidate of [raw.interaction, raw.view, raw]) {
        if (!isRecord(candidate)) continue;
        const view = validateInteraction(title && !candidate.title ? { ...candidate, title } : candidate);
        if (view) return { kind: 'interaction', view };
      }
      throw new AuthoringError('model_failed', '互动实验的 mkx 图解、纯文本摘要或旧版交互没能通过安全或格式检查。');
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
