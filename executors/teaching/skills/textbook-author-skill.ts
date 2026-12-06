import type { AssembledLearnerContext } from '@mangekyo/kernel';
import { cleanText, isRecord, PromptComposer, whitelistedIds, type StructuredSkillSpec } from '@mangekyo/executor-agent-platform';
import { AuthoringError, runAuthoringSkill, type AuthoringUsage, type BackgroundSkillOptions } from '../authoring-shared.ts';

export type AuthoringConceptSummary = {
  readonly id: string;
  readonly rev?: number;
  readonly title: string;
  readonly summary?: string | null;
  readonly subject?: string | null;
};
export type AuthoringMasterySummary = {
  readonly level: string;
  readonly score?: number | null;
  readonly retrievability?: number | null;
  readonly evidenceCount?: number;
  readonly forgettingTrend?: string | null;
};
export type AuthoringMistakeSignal = {
  readonly attemptId?: string;
  readonly paperId?: string;
  readonly paperTitle?: string;
  readonly itemId?: string;
  readonly questionId?: string;
  readonly questionPrompt?: string;
  readonly verdict?: string;
  readonly errorStage?: string | null;
  readonly errorStageLabel?: string | null;
  readonly summary: string;
  readonly learnerAnswer?: string | null;
  readonly occurredAt?: string | null;
};
export type AuthoringSourceSnippet = {
  readonly id: string;
  readonly rev?: number;
  readonly kind?: string;
  readonly title: string;
  readonly excerpt: string;
  readonly originLabel?: string | null;
};
export type AuthoringSourceQuestion = {
  readonly id: string;
  readonly rev?: number;
  readonly prompt: string;
  readonly answer?: string | null;
  readonly explanation?: string | null;
  readonly conceptIds?: readonly string[];
  readonly attemptId?: string;
  readonly itemId?: string;
  readonly learnerAnswer?: string | null;
  readonly verdict?: string | null;
  readonly errorStage?: string | null;
  readonly errorStageLabel?: string | null;
  readonly mistakeSummary?: string | null;
};
export type AuthoringStickingPointSignal =
  | string
  | {
      readonly kind?: string;
      readonly id?: string;
      readonly title: string;
      readonly excerpt: string;
      readonly errorStage?: string | null;
      readonly errorStageLabel?: string | null;
      readonly occurredAt?: string | null;
    };
export type ConceptAuthoringContext = {
  readonly mode?: 'full' | 'cheatsheet' | 'concept_gap' | 'mistake_variant';
  readonly hasSufficientBasis?: boolean;
  readonly emptyReason?: string | null;
  readonly topic: string;
  readonly concept?: AuthoringConceptSummary | null;
  readonly mastery?: AuthoringMasterySummary | null;
  readonly relatedConcepts?: readonly { readonly id: string; readonly title: string; readonly relation?: string }[];
  readonly mistakes?: readonly AuthoringMistakeSignal[];
  readonly stickingPoints?: readonly AuthoringStickingPointSignal[];
  readonly sourceSnippets?: readonly AuthoringSourceSnippet[];
  readonly existingTextbookPages?: readonly {
    readonly id: string;
    readonly rev?: number;
    readonly title: string;
    readonly excerpt?: string;
  }[];
  readonly existingQuestionPrompts?: readonly string[];
  readonly sourceQuestion?: AuthoringSourceQuestion | null;
  readonly witnessFactIds?: readonly string[];
  readonly assembledContext?: AssembledLearnerContext;
};
export type TextbookAuthorMode = 'full' | 'cheatsheet';
export type AuthoredTextbookSection = {
  readonly heading: string;
  readonly kind: 'overview' | 'explanation' | 'formula' | 'pitfall' | 'example' | 'checklist' | 'summary';
  readonly body: string;
  readonly latex?: string;
  readonly bullets?: readonly string[];
  readonly table?: readonly (readonly string[])[];
  readonly sourceIds?: readonly string[];
};
export type AuthoredTextbookDraft = {
  readonly mode: TextbookAuthorMode;
  readonly title: string;
  readonly summary: string;
  readonly tags: readonly string[];
  readonly sections: readonly AuthoredTextbookSection[];
  readonly sourceIds: readonly string[];
};
export type TextbookAuthorOptions = BackgroundSkillOptions & { readonly mode?: TextbookAuthorMode };
export type TextbookAuthorResult = { readonly draft: AuthoredTextbookDraft; readonly usage: AuthoringUsage };

const sectionKinds = new Set(['overview', 'explanation', 'formula', 'pitfall', 'example', 'checklist', 'summary']);
const sysPrompt = (mode: TextbookAuthorMode) =>
  [
    '你是学习者的私人教材作者。只依据提供的个人学情与来源，创作准确、原创、能直接阅读的中文教材；不得套固定模板、编造事实或引用未提供的来源 ID。',
    mode === 'full'
      ? '写完整精讲：概念直觉与边界、核心公式或步骤、结合本人错因的易错对比、带解析的典型例题和总结。不同小节必须有实质且互补的内容。'
      : '写高密度考前速查页：核心结论、关键公式、可快速判别的速查表、考场检查清单。简洁但不能只剩标题或空泛口号。',
    '仅输出 JSON：{"title":string,"summary":string,"tags":[string],"sections":[{"heading":string,"kind":"overview"|"explanation"|"formula"|"pitfall"|"example"|"checklist"|"summary","body":string,"latex":string,"bullets":[string],"table":[[string]],"sourceIds":[string]}],"sourceIds":[string]}。至少两个实质 sections。',
  ].join('\n');

export function sanitizeTextbookSections(
  rawSections: unknown,
  allowedSources: ReadonlySet<string>,
  opts: { readonly minBody: number; readonly cellMax: number; readonly sourceMax: number; readonly includeLatex?: boolean },
): AuthoredTextbookSection[] | null {
  if (!Array.isArray(rawSections)) return null;
  const sections: AuthoredTextbookSection[] = [];
  for (const item of rawSections) {
    if (!isRecord(item) || sections.length >= 64) continue;
    const heading = cleanText(item.heading, 160),
      body = cleanText(item.body, 8_000);
    const kind = typeof item.kind === 'string' && sectionKinds.has(item.kind) ? (item.kind as AuthoredTextbookSection['kind']) : null;
    if (!heading || body.length < opts.minBody || !kind) continue;
    const latex = opts.includeLatex ? cleanText(item.latex, 4_000) : '';
    const bullets = Array.isArray(item.bullets)
      ? item.bullets
          .map(v => cleanText(v, opts.cellMax))
          .filter(Boolean)
          .slice(0, 12)
      : [];
    const table = Array.isArray(item.table)
      ? item.table
          .filter(Array.isArray)
          .map(r => r.map(v => cleanText(v, opts.cellMax)).slice(0, 6))
          .filter(r => r.some(Boolean))
          .slice(0, 12)
      : [];
    const sourceIds = whitelistedIds(item.sourceIds, allowedSources, opts.sourceMax);
    sections.push({
      heading,
      kind,
      body,
      ...(latex ? { latex } : {}),
      ...(bullets.length ? { bullets } : {}),
      ...(table.length ? { table } : {}),
      ...(sourceIds.length ? { sourceIds } : {}),
    });
  }
  return sections;
}

function sanitizeDraft(raw: Record<string, unknown>, context: ConceptAuthoringContext, mode: TextbookAuthorMode): AuthoredTextbookDraft {
  const allowedSources = new Set([
    ...(context.sourceSnippets?.map(s => s.id) ?? []),
    ...(context.concept ? [context.concept.id] : []),
    ...(context.witnessFactIds ?? []),
  ]);
  const sections = sanitizeTextbookSections(raw.sections, allowedSources, { minBody: 8, cellMax: 500, sourceMax: 16, includeLatex: true });
  if (!sections) throw new AuthoringError('model_failed', '模型教材缺少 sections。');
  const title = cleanText(raw.title, 240),
    summary = cleanText(raw.summary, 600);
  if (!title || !summary || sections.length < 2) throw new AuthoringError('model_failed', '模型教材结构不完整或实质小节不足。');
  const tags = Array.isArray(raw.tags) ? [...new Set(raw.tags.map(v => cleanText(v, 40)).filter(Boolean))].slice(0, 12) : [];
  return { mode, title, summary, tags, sections, sourceIds: whitelistedIds(raw.sourceIds, allowedSources, 16) };
}

export const TextbookAuthorSkill: StructuredSkillSpec<
  { readonly context: ConceptAuthoringContext; readonly mode: TextbookAuthorMode },
  AuthoredTextbookDraft
> = {
  id: 'textbook-author',
  mode: 'background_deep',
  autoRepairRounds: 0,
  buildPrompt: ({ context, mode }) => {
    const sys = sysPrompt(mode);
    const systemLayers = context.assembledContext
      ? PromptComposer.fromAssembledContext(context.assembledContext, { layer0: sys, includeDate: false }).systemMessages
      : [{ role: 'system' as const, content: sys }];
    const { assembledContext: _omitted, ...serializable } = context;
    return [
      ...systemLayers,
      {
        role: 'user' as const,
        content: `请围绕「${context.topic.trim()}」生成${mode === 'full' ? '完整教材' : '考前速查页'}。上下文：\n${JSON.stringify(serializable)}`,
      },
    ];
  },
  parse: (extracted, _raw, { context, mode }) => sanitizeDraft(extracted, context, mode),
};

export async function authorTextbookWithModel(
  context: ConceptAuthoringContext,
  options: TextbookAuthorOptions = {},
): Promise<TextbookAuthorResult> {
  if (!context.topic?.trim()) throw new AuthoringError('invalid_input', '教材生成需要非空主题。');
  const mode = options.mode ?? (context.mode === 'cheatsheet' ? 'cheatsheet' : 'full');
  const { output: draft, usage } = await runAuthoringSkill(TextbookAuthorSkill, { context, mode }, options);
  return { draft, usage };
}
