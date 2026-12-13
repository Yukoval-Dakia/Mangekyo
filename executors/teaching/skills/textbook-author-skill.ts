import { teachingSkillSections } from '../skill-content.ts';
import { normalizeArtifact, verifyArtifactSecurityAndBindings } from '@mangekyo/presentation-runtime';
import {
  AgentError, cleanText, isRecord, PromptComposer, whitelistedIds, type StructuredSkillSpec,
} from '@mangekyo/executor-agent-platform';
import {
  isMkxRoot, mkxSummary, parseMkx, stripInline, splitMkxSegments, stripMkxToFallback, validateMkxDocument,
  type MkxNode, type MkxSegment,
} from '@mangekyo/presentation-runtime/mkx';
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
  readonly conceptIds?: readonly string[];
  readonly candidateQuestions?: readonly {
    readonly questionId: string; readonly rev: number; readonly prompt: string; readonly conceptIds: readonly string[];
  }[];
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
  readonly trigger?: string;
  readonly misconception?: string;
  readonly whyWrong?: string;
  readonly criterion?: string | readonly string[];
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

// Match explicit editorial labels only. A canvas can also be the subject of an art lesson.
const productionLabels = [
  '互动画布', '互动图解', '拖动之前先猜', '请先拖动', '先只盯', '下面是一个交互组件',
  '本页要解决什么', '一句话带走', '当堂检查',
];
function editorialError(...values: (string | undefined)[]) {
  for (const value of values) {
    if (!value) continue;
    const visible = stripInline(value);
    if (/\/materials\/records\/|\/api\/|\b[0-9A-HJKMNP-TV-Z]{26}\b/.test(visible)) {
      return '含内部路径或 ULID，请改用概念名或材料标题，来源 ID 仅写入结构化引用字段。';
    }
    const label = visible.match(/画布\s*[一二12](?=$|[\s\p{P}]|中|展示|显示|上展示)|(?<![父字])母思想/u)?.[0]
      ?? productionLabels.find(term => visible.includes(term));
    if (label) return `含禁用元话术「${label}」，请改写为具体学科问题或条件，去掉界面名称和操作口令。`;
  }
  return undefined;
}

function diagramTextError(nodes: readonly MkxNode[], checkSliders = true): string | undefined {
  for (const node of nodes) {
    if (node.kind === 'expr') continue;
    if (checkSliders && node.kind === 'element' && node.tag === 'Slider') {
      const label = node.attrs.label ?? node.attrs.title;
      if (typeof label !== 'string' || !/\p{Script=Han}/u.test(label)) {
        return `<Slider bind="${node.attrs.bind ?? ''}"> 请补全中文 label，写明所调的量，有单位时用 unit 标明。`;
      }
    }
    const error = node.kind === 'text' ? editorialError(node.text)
      : editorialError(...Object.values(node.attrs).filter(value => typeof value === 'string'))
        ?? diagramTextError(node.children, checkSliders);
    if (error) return error;
  }
  return undefined;
}

function readDiagram(
  raw: Record<string, unknown>, embedded?: Extract<MkxSegment, { kind: 'mkx' }>,
): { mkx?: TextbookDiagram; fallback?: string; error?: string; editorial?: string; invalidDiagram?: boolean } {
  if (!embedded && raw.mkx === undefined && raw.source === undefined) return { error: '缺少 mkx 或有效的 interaction' };
  const data = isRecord(raw.mkx) ? raw.mkx : raw;
  const value = typeof raw.mkx === 'string' ? raw.mkx : data.source;
  const code = typeof value === 'string' ? value.trim() : '';
  const segments = splitMkxSegments(code);
  const fence = embedded ?? (segments.length === 1 && segments[0]?.kind === 'mkx' ? segments[0] : undefined);
  const fallback = diagramLabel(data.fallback ?? raw.fallback ?? fence?.fallback, 1000);
  const title = diagramLabel(data.title ?? raw.title ?? fence?.title, 180);
  const labelError = editorialError(title, fallback);
  if (labelError) return { editorial: labelError };
  const fail = (error: string) => fallback ? { fallback, error } : { error };
  const source = fence?.source.trim() ?? code;
  if (fence?.closed === false) return fail('mkx 围栏未闭合');
  if (source.includes('```')) return fail('mkx.source 只能包含单个图解的源码');
  if (!source.isWellFormed() || source.includes('\0')) return fail('mkx.source 含非法字符');
  const doc = parseMkx(source);
  const result = validateMkxDocument(doc, source);
  if (!result.ok) {
    const editorial = diagramTextError(doc.children, false);
    if (editorial) return { editorial };
    return { ...fail(result.error), invalidDiagram: true };
  }
  if (!result.doc.children.some(isMkxRoot)) return fail('mkx.source 缺少可渲染的图解元素');
  if (isSpoilerMarkup(source) || isSpoilerMarkup(stripInline(source, true))) return fail('mkx.source 含剧透标记');
  if (!fallback) return fail('缺少安全的纯文本 fallback');
  const editorial = diagramTextError(result.doc.children);
  if (editorial) return { editorial };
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
  readonly questionIds?: ReadonlySet<string>;
  readonly minBody: number; readonly cellMax: number; readonly sourceMax: number;
  readonly includeLatex?: boolean; readonly maxPitfallLen?: number | null;
};

// Keep gated conclusions out of plain prose, including an unfinished gate at the end of a reply.
function stripPredictionGates(text: string) {
  const tags = /<\/?PredictGate\b(?:"[^"]*"|'[^']*'|[^"'<>])*>?/gi;
  let result = '';
  let start = 0;
  let depth = 0;
  for (const match of text.matchAll(tags)) {
    if (!depth) result += text.slice(start, match.index);
    if (!match[0].endsWith('>')) return result;
    if (match[0].startsWith('</')) depth = Math.max(0, depth - 1);
    else if (!match[0].endsWith('/>')) depth++;
    start = match.index + match[0].length;
  }
  return result + (depth ? '' : text.slice(start));
}

export function sanitizeTextbookSections(rawSections: unknown, allowedSources: ReadonlySet<string>, opts: SectionLimits) {
  return parseSections(rawSections, allowedSources, opts)?.sections ?? null;
}

function pitfallFields(item: Record<string, unknown>, cellMax: number) {
  const line = (value: unknown) => typeof value === 'string' ? cleanText(stripPredictionGates(value), cellMax) : '';
  const trigger = line(item.trigger);
  const misconception = line(item.misconception);
  const whyWrong = line(item.whyWrong);
  const criterion = Array.isArray(item.criterion)
    ? [...new Set(item.criterion.map(line).filter(Boolean))].slice(0, 2)
    : line(item.criterion);
  const bullets = Array.isArray(item.bullets) ? item.bullets.map(line).filter(Boolean).slice(0, 12) : [];
  const rows = [trigger, misconception, whyWrong, criterion, ...bullets].flat().filter(Boolean);
  return {
    rows, bullets,
    fields: {
      ...(trigger ? { trigger } : {}),
      ...(misconception ? { misconception } : {}),
      ...(whyWrong ? { whyWrong } : {}),
      ...(criterion.length ? { criterion } : {}),
    },
  };
}

function parseSections(rawSections: unknown, allowedSources: ReadonlySet<string>, opts: SectionLimits) {
  if (!Array.isArray(rawSections)) return null;
  const errors: string[] = [];
  const degraded: string[] = [];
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
    let body = cleanText(stripPredictionGates(text), 8_000);
    const embedded = item.mkx === undefined && item.source === undefined ? fenced : undefined;
    const { mkx, fallback, error, editorial, invalidDiagram } = readDiagram(item, embedded);
    const interaction = !mkx && item.interaction !== undefined ? validateInteraction(item.interaction) : undefined;
    const pitfall = kind === 'pitfall' ? pitfallFields(item, opts.cellMax) : undefined;
    const bullets = pitfall?.bullets ?? cleanList(item.bullets, opts.cellMax, 12);
    const steps = cleanList(item.steps, 800, 8);
    const options = sanitizeOptions(item.options);
    const explanation = cleanText(item.explanation, 1_000);
    const table = Array.isArray(item.table)
      ? item.table.filter(Array.isArray).map(r => r.map(v => cleanText(v, opts.cellMax)).slice(0, 6))
          .filter(r => r.some(Boolean)).slice(0, 12) : [];
    const issue = editorial ?? editorialError(heading, body, cleanText(interaction?.title), ...(pitfall?.rows ?? bullets),
      ...steps, ...options.map(option => option.text), explanation, ...table.flat());
    if (issue) {
      errors.push(`「${heading}」${issue}`);
      continue;
    }
    const maxPitfallLen = opts.maxPitfallLen === undefined ? 180 : opts.maxPitfallLen;
    if (pitfall && maxPitfallLen !== null && (body.length > maxPitfallLen || pitfall.rows.some(row => row.length > maxPitfallLen))) {
      errors.push(
        `「${heading}」pitfall 正文或单行超过 ${maxPitfallLen} 字。body 至多一句，长推导移回正文，用 misconception、whyWrong、criterion 或三行 bullets 对照。`,
      );
      continue;
    }
    if (kind === 'interactive' && !mkx && !interaction) {
      const diagnostic = `「${heading}」mkx 校验失败：${error}`;
      if (invalidDiagram && fallback) degraded.push(diagnostic);
      else errors.push(diagnostic);
      if (fallback) sections.push({ heading, kind: 'explanation', body: fallback });
      continue;
    }
    const hasContent = pitfall ? body || pitfall.rows.length : body.length >= opts.minBody;
    if (kind !== 'interactive' && !hasContent) {
      if (!fallback || interaction) continue;
      body = [body, fallback].filter(Boolean).join(' ');
    }
    const questionId = kind === 'check' && typeof item.questionId === 'string' && opts.questionIds?.has(item.questionId)
      ? item.questionId : undefined;
    const latex = opts.includeLatex ? cleanText(item.latex, 4_000) : '';
    const sourceIds = whitelistedIds(item.sourceIds, allowedSources, opts.sourceMax);
    sections.push({
      heading, kind, body, ...pitfall?.fields, ...(mkx ? { mkx } : {}), ...(questionId ? { questionId } : {}),
      ...(latex ? { latex } : {}), ...(bullets.length ? { bullets } : {}), ...(table.length ? { table } : {}),
      ...(steps.length ? { steps } : {}), ...(options.length ? { options } : {}), ...(explanation ? { explanation } : {}),
      ...(interaction ? { interaction } : {}), ...(sourceIds.length ? { sourceIds } : {}),
    });
  }
  return { sections, errors, degraded };
}

function sanitizeDraft(
  raw: Record<string, unknown>, context: ConceptAuthoringContext, mode: TextbookAuthorMode, repaired: boolean,
): AuthoredTextbookDraft {
  const allowed = new Set([
    ...(context.sourceSnippets?.map(s => s.id) ?? []), ...(context.concept ? [context.concept.id] : []), ...(context.witnessFactIds ?? []),
  ]);
  const questionIds = new Set(context.candidateQuestions?.map(q => q.questionId).filter(id => context.witnessFactIds?.includes(id)));
  const parsed = parseSections(raw.sections, allowed, { minBody: 8, cellMax: 500, sourceMax: 16, includeLatex: true, questionIds });
  if (!parsed) throw new AuthoringError('model_failed', '这次没能生成教材章节，请重试。');
  const { sections, errors, degraded } = parsed;
  if (!repaired || degraded.length === sections.length) errors.push(...degraded);
  const title = cleanText(raw.title, 240);
  const summary = cleanText(raw.summary, 600);
  const issue = editorialError(title, summary);
  if (issue) errors.push(`书名或摘要${issue}`);
  if (errors.length) throw new AuthoringError('model_failed', errors.join('\n'));
  if (!title || !summary || sections.length < 2)
    throw new AuthoringError('model_failed', '教材内容还不完整，请重新生成。');
  if (degraded.length) console.warn('[textbook-author] 已保留图解说明', degraded);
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
  parse: (extracted, _raw, { context, mode }, phase) => sanitizeDraft(extracted, context, mode, phase === 'repair'),
  repairPrompt: (_raw, reason) => [
    `教材校验失败：${reason}`,
    '修正出错的章节，保留其余内容。每个 interactive 节必须有有效的 mkx（含 source 和纯文本 fallback）或 interaction。',
    '只返回完整教材 JSON，不要添加围栏或解释。',
  ].join('\n'),
};

export function textbookFailureMessage(action: 'generate' | 'assist', code?: string) {
  if (code === 'model_unavailable') return '教材助手暂时不可用，请检查模型设置后重试。';
  if (code === 'timeout') return '教材助手响应超时，请稍后重试。';
  return action === 'generate' ? '这一章没能生成，请稍后重试。' : '这次没能写好这一段，请稍后重试。';
}

function textbookFailure(action: 'generate' | 'assist', cause: unknown): never {
  const code = cause instanceof AuthoringError ? cause.code : 'model_failed';
  const timeout = cause instanceof Error && cause.cause instanceof AgentError && cause.cause.code === 'timeout';
  const message = textbookFailureMessage(action, timeout ? 'timeout' : code);
  if (cause instanceof AuthoringError && (!cause.cause || (cause.cause instanceof AgentError && !cause.cause.cause))) {
    console.warn('[textbook]', action, cause.message);
  }
  throw new AuthoringError(code, message, { cause });
}

export async function authorTextbookWithModel(
  context: ConceptAuthoringContext, options: TextbookAuthorOptions = {},
): Promise<TextbookAuthorResult> {
  if (!context.topic?.trim()) throw new AuthoringError('invalid_input', '教材生成需要非空主题。');
  const mode = options.mode ?? (context.mode === 'cheatsheet' ? 'cheatsheet' : 'full');
  const { output: draft, usage } = await runAuthoringSkill(TextbookAuthorSkill, { context, mode }, options)
    .catch(error => textbookFailure('generate', error));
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
  repairPrompt: (_raw, reason) => `共创内容校验失败：${reason}\n按上述原因修正，直接返回符合原要求的完整 JSON 对象。`,
  parse: (raw, _text, { action }) => {
    if (action === 'interactive_lab') {
      const { mkx, error, editorial } = readDiagram(raw);
      if (editorial) throw new AuthoringError('model_failed', editorial);
      if (mkx) return { kind: 'mkx', ...mkx };
      const title = cleanText(raw.title, 160);
      for (const candidate of [raw.interaction, raw.view, raw]) {
        if (!isRecord(candidate)) continue;
        const view = validateInteraction(title && !candidate.title ? { ...candidate, title } : candidate);
        const issue = editorialError(cleanText(view?.title));
        if (issue) throw new AuthoringError('model_failed', issue);
        if (view) return { kind: 'interaction', view };
      }
      throw new AuthoringError('model_failed', `互动实验没能通过安全或格式检查：${error}`);
    }
    const heading = cleanText(raw.heading, 120);
    const options = sanitizeOptions(raw.options);
    const issue = editorialError(heading, cleanText(raw.body), cleanText(raw.question), cleanText(raw.explanation),
      ...options.map(option => option.text));
    if (issue) throw new AuthoringError('model_failed', issue);
    if (action === 'analogy') {
      const lines = typeof raw.body === 'string' ? raw.body.split(/\r?\n/).map(l => cleanText(l, 1_500)).filter(Boolean) : [];
      if (!heading || !lines.length) throw new AuthoringError('model_failed', '直觉换例缺少标题或正文。');
      return { kind: 'text', text: quoteCallout('intuition', `直觉换例 · ${heading}`, lines) };
    }
    const question = cleanText(raw.question, 1_000);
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
  const { output: body, usage } = await runAuthoringSkill(TextbookAssistSkill, input, options)
    .catch(error => textbookFailure('assist', error));
  return { body, usage };
}
