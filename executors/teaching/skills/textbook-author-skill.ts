import { teachingSkillSections } from '../skill-content.ts';
import {
  AgentError, cleanText, isRecord, PromptComposer, verifyEvidenceQuote, whitelistedIds,
} from '@mangekyo/executor-agent-platform';
import {
  isMkxRoot, mkxSummary, parseMkx, stripInline, splitMkxSegments, stripMkxToFallback, validateMkxDocument,
  type MkxNode, type MkxSegment,
} from '@mangekyo/presentation-runtime/mkx';
import { isSpoilerMarkup, type AssembledLearnerContext } from '@mangekyo/kernel';
import {
  AuthoringError, runAuthoringSkill, type AuthoringUsage, type BackgroundSkill, type BackgroundSkillOptions,
} from '../authoring-shared.ts';
import type { CraftPlaybookSignal, RepresentationResearchPlan } from './faculty-representation-research-skill.ts';
import {
  buildEvidenceCoverage, buildTextbookEvidenceCatalog, catalogView, createEvidenceSession,
  createTextbookEvidenceReader, DEFAULT_MAX_OPENS, DEFAULT_MAX_PER_OPEN, DEFAULT_MAX_TOTAL_CHARS,
  isConditionInReadWindows, normalizeExact,
  type TextbookAuthorEvidenceReport, type TextbookEvidenceAuthority, type TextbookEvidenceCatalogEntry,
  type TextbookEvidenceCoverage, type TextbookEvidenceKind, type TextbookEvidencePurpose,
  type TextbookEvidenceSession, type TextbookEvidenceSnapshot, type TextbookEvidenceStage,
  type TextbookOpenedEvidence, type TextbookSpan,
} from './textbook-evidence.ts';

export {
  buildTextbookEvidenceCatalog, createTextbookEvidenceReader,
  type TextbookAuthorEvidenceReport, type TextbookEvidenceAuthority, type TextbookEvidenceCatalogEntry,
  type TextbookEvidenceCoverage, type TextbookEvidenceKind, type TextbookEvidencePurpose,
  type TextbookEvidenceSession, type TextbookEvidenceSnapshot, type TextbookEvidenceStage,
  type TextbookOpenedEvidence, type TextbookSpan,
};

type IdRef = { readonly id: string; readonly rev?: number; readonly title: string };
type ErrFields = {
  readonly errorStage?: string | null; readonly errorStageLabel?: string | null; readonly occurredAt?: string | null;
};
export type AuthoringConceptSummary = IdRef & { readonly summary?: string | null; readonly subject?: string | null };
export type AuthoringMasterySummary = {
  readonly level: string; readonly score?: number | null; readonly retrievability?: number | null;
  readonly evidenceCount?: number; readonly forgettingTrend?: string | null;
};
export type AuthoringMistakeSignal = ErrFields & {
  readonly rev?: number;
  readonly attemptId?: string; readonly paperId?: string; readonly paperTitle?: string; readonly itemId?: string;
  readonly questionId?: string; readonly questionPrompt?: string; readonly verdict?: string;
  readonly summary: string; readonly learnerAnswer?: string | null;
};
export type AuthoringSourceSnippet = IdRef & {
  readonly kind?: string; readonly excerpt: string; readonly originLabel?: string | null;
};
export type AuthoringSourceQuestion = Omit<ErrFields, 'occurredAt'> & {
  readonly id: string; readonly rev?: number; readonly prompt: string; readonly answer?: string | null;
  readonly explanation?: string | null; readonly conceptIds?: readonly string[]; readonly attemptId?: string;
  readonly itemId?: string; readonly learnerAnswer?: string | null; readonly verdict?: string | null;
  readonly mistakeSummary?: string | null;
};
export type AuthoringStickingPointSignal = string | (ErrFields & {
  readonly kind?: string; readonly id?: string; readonly rev?: number;
  readonly title: string; readonly excerpt: string;
});
export type TextbookRequiredCondition = {
  readonly id: string; readonly text: string; readonly sourceId?: string; readonly location?: string;
};
export type ConceptAuthoringContext = {
  readonly focus?: 'single_observation';
  readonly conceptIds?: readonly string[];
  readonly candidateQuestions?: readonly {
    readonly questionId: string; readonly rev: number; readonly prompt: string;
    readonly conceptIds: readonly string[];
  }[];
  readonly mode?: 'full' | 'cheatsheet' | 'concept_gap' | 'mistake_variant';
  readonly hasSufficientBasis?: boolean; readonly emptyReason?: string | null; readonly topic: string;
  readonly concept?: AuthoringConceptSummary | null; readonly mastery?: AuthoringMasterySummary | null;
  readonly relatedConcepts?: readonly {
    readonly id: string; readonly rev?: number; readonly title: string; readonly relation?: string;
  }[];
  readonly mistakes?: readonly AuthoringMistakeSignal[];
  readonly stickingPoints?: readonly AuthoringStickingPointSignal[];
  readonly sourceSnippets?: readonly AuthoringSourceSnippet[];
  readonly existingTextbookPages?: readonly (IdRef & { readonly excerpt?: string })[];
  readonly existingQuestionPrompts?: readonly string[]; readonly sourceQuestion?: AuthoringSourceQuestion | null;
  readonly witnessFactIds?: readonly string[]; readonly assembledContext?: AssembledLearnerContext;
  readonly representationPlan?: RepresentationResearchPlan | null;
  readonly craftPlaybooks?: readonly CraftPlaybookSignal[];
  readonly requiredConditions?: readonly TextbookRequiredCondition[];
};
export type TextbookAuthorMode = 'full' | 'cheatsheet';
export type TextbookSectionKind = 'overview' | 'intuition' | 'explanation' | 'formula' | 'interactive'
  | 'pitfall' | 'example' | 'check' | 'checklist' | 'summary';
type TextbookDiagram = { readonly source: string; readonly fallback: string; readonly title?: string };
export type TextbookSegmentMeta = {
  readonly kind: 'table' | 'list'; readonly part: number; readonly totalParts: number;
  readonly startIndex: number; readonly endIndex: number; readonly totalItems: number;
  readonly headerPreserved?: boolean; readonly columnRange?: readonly [number, number];
};
export type TextbookLearnerQuote = { readonly ref: string; readonly quote: string };
export type AuthoredTextbookSection = {
  readonly mkx?: TextbookDiagram;
  readonly questionId?: string;
  readonly heading: string; readonly kind: TextbookSectionKind; readonly body: string;
  readonly conditionNote?: string;
  readonly learnerQuote?: TextbookLearnerQuote;
  readonly segmentMeta?: TextbookSegmentMeta;
  readonly trigger?: string;
  readonly misconception?: string;
  readonly whyWrong?: string;
  readonly criterion?: string | readonly string[];
  readonly latex?: string; readonly bullets?: readonly string[]; readonly table?: readonly (readonly string[])[];
  readonly steps?: readonly string[];
  readonly interaction?: Record<string, unknown>; readonly sourceIds?: readonly string[];
};
export type AuthoredTextbookDraft = {
  readonly mode: TextbookAuthorMode; readonly title: string; readonly summary: string;
  readonly tags: readonly string[]; readonly sections: readonly AuthoredTextbookSection[];
  readonly sourceIds: readonly string[];
  readonly evidenceCoverage?: TextbookEvidenceCoverage;
};
export type TextbookAuthorOptions = BackgroundSkillOptions & {
  readonly mode?: TextbookAuthorMode;
  readonly authority?: TextbookEvidenceAuthority;
  readonly maxEvidenceOpens?: number;
  readonly maxEvidenceChars?: number;
  readonly maxCharsPerOpen?: number;
};
export type TextbookAuthorResult = {
  readonly draft: AuthoredTextbookDraft; readonly usage: AuthoringUsage;
  readonly evidence?: TextbookAuthorEvidenceReport;
};
export type TextbookAssistAction = 'analogy' | 'interactive_lab';
export type TextbookAssistInput = {
  readonly pageTitle: string; readonly targetText: string; readonly surroundingContext?: string;
  readonly action: TextbookAssistAction; readonly note?: string; readonly assembledContext?: AssembledLearnerContext;
};
export type TextbookAssistBlockBody =
  | ({ readonly kind: 'mkx' } & TextbookDiagram)
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'interaction'; readonly view: Record<string, unknown> };
export type TextbookAssistOutput = { readonly body: TextbookAssistBlockBody; readonly usage: AuthoringUsage };

const MAX_TABLE_ROWS_PER_CHUNK = 12;
const MAX_TABLE_COLS_PER_CHUNK = 6;
const MAX_TABLE_ROWS_TOTAL = 64;
const MAX_TABLE_COLS_TOTAL = 32;
const MAX_LIST_ITEMS_PER_CHUNK = 12;
const MAX_LIST_ITEMS_TOTAL = 64;
const MAX_SECTIONS = 64;
const MAX_BODY_CHARS = 8_000;
const MAX_STEPS = 8;
const MAX_STEP_CHARS = 800;

const sectionKinds = new Set<TextbookSectionKind>(['overview', 'intuition', 'explanation', 'formula',
  'interactive', 'pitfall', 'example', 'check', 'checklist', 'summary']);
const textbookText = teachingSkillSections('textbook-author-skill');
const withDiagramGuide = (section: string) => textbookText(section).replace('{{genui}}', () => textbookText('mkx'));
const FULL_PROMPT = withDiagramGuide('full');
const SCHEMA_HINT = textbookText('schema');
const sysPrompt = (mode: TextbookAuthorMode, focused: boolean) => [
  textbookText('role'),
  textbookText('level'),
  mode === 'cheatsheet' ? textbookText('cheatsheet') : focused ? textbookText('single-observation') : FULL_PROMPT,
  SCHEMA_HINT,
].join('\n');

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
  if (!embedded && raw.mkx === undefined && raw.source === undefined) return { error: '缺少 mkx' };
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

const quoteCallout = (tag: string, title: string, lines: readonly string[]) =>
  [`> [!${tag}] ${title}`, ...lines.flatMap(l => l.split(/\r?\n/)).map(l => `> ${l}`)].join('\n');
const cleanList = (raw: unknown, maxLen: number, maxItems: number) =>
  Array.isArray(raw) ? raw.map(v => cleanText(v, maxLen)).filter(Boolean).slice(0, maxItems) : [];

type SectionLimits = {
  readonly questionIds?: ReadonlySet<string>;
  readonly minBody: number; readonly cellMax: number; readonly sourceMax: number;
  readonly includeLatex?: boolean; readonly maxPitfallLen?: number | null;
  readonly session?: TextbookEvidenceSession;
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

export function sanitizeTextbookSections(
  rawSections: unknown, allowedSources: ReadonlySet<string>, opts: SectionLimits,
) {
  return parseSections(rawSections, allowedSources, opts)?.sections ?? null;
}

function parseExactList(raw: unknown, maxLen: number, heading: string, label: string, errors: string[]): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const [idx, v] of raw.entries()) {
    const val = normalizeExact(v);
    if (!val) continue;
    if (val.length > maxLen) {
      errors.push(`「${heading}」${label}第 ${idx + 1} 项超过 ${maxLen} 字，禁止静默截断，请拆分并保留条件与单位。`);
      continue;
    }
    out.push(val);
  }
  return out;
}

function pitfallFields(item: Record<string, unknown>, cellMax: number, heading: string, errors: string[]) {
  const exactLine = (value: unknown, label: string) => {
    if (typeof value !== 'string') return '';
    const cleaned = normalizeExact(stripPredictionGates(value));
    if (cleaned.length > cellMax) {
      errors.push(`「${heading}」${label}超过 ${cellMax} 字，禁止静默截断。`);
      return '';
    }
    return cleaned;
  };
  const trigger = exactLine(item.trigger, 'trigger');
  const misconception = exactLine(item.misconception, 'misconception');
  const whyWrong = exactLine(item.whyWrong, 'whyWrong');
  let criterion: string | string[] = '';
  if (Array.isArray(item.criterion)) {
    const rawCriteria = [...new Set(item.criterion.map((v, i) => exactLine(v, `criterion[${i}]`)).filter(Boolean))];
    if (rawCriteria.length > 2) {
      errors.push(`「${heading}」pitfall criterion 共 ${rawCriteria.length} 条，超出 2 条上限，禁止静默删项。`);
    }
    criterion = rawCriteria.slice(0, 2);
  } else {
    criterion = exactLine(item.criterion, 'criterion');
  }
  const rawBullets = Array.isArray(item.bullets)
    ? item.bullets.map((v, i) => exactLine(v, `pitfall 列表[${i + 1}]`)).filter(Boolean) : [];
  if (rawBullets.length > MAX_LIST_ITEMS_PER_CHUNK) {
    errors.push(
      `「${heading}」pitfall 列表共 ${rawBullets.length} 项，超出 ${MAX_LIST_ITEMS_PER_CHUNK} 项上限，禁止静默删项。`,
    );
  }
  const bullets = rawBullets.slice(0, MAX_LIST_ITEMS_PER_CHUNK);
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

function parseExactTable(
  rawTable: unknown, cellMax: number, heading: string, errors: string[],
): string[][] | null {
  if (!Array.isArray(rawTable)) return [];
  const rows: string[][] = [];
  for (const [rIdx, rawRow] of rawTable.entries()) {
    if (!Array.isArray(rawRow)) continue;
    const cells: string[] = [];
    for (const [cIdx, cell] of rawRow.entries()) {
      const cleaned = normalizeExact(cell);
      if (cleaned.length > cellMax) {
        errors.push(
          `「${heading}」表格第 ${rIdx + 1} 行第 ${cIdx + 1} 列超 ${cellMax} 字，禁止静默截断，请拆分或写 conditionNote。`,
        );
        return null;
      }
      cells.push(cleaned);
    }
    if (cells.some(Boolean)) rows.push(cells);
  }
  if (!rows.length) return [];
  const headerCols = rows[0]!.length;
  const maxCols = Math.max(...rows.map(r => r.length));
  if (maxCols > headerCols) {
    errors.push(`「${heading}」表格数据列数（${maxCols}）超过表头列数（${headerCols}），请补齐表头。`);
    return null;
  }
  if (maxCols > MAX_TABLE_COLS_TOTAL) {
    errors.push(`「${heading}」表格共 ${maxCols} 列，超出 ${MAX_TABLE_COLS_TOTAL} 列上限，禁止静默删列。`);
    return null;
  }
  if (rows.length > MAX_TABLE_ROWS_TOTAL) {
    errors.push(`「${heading}」表格共 ${rows.length} 行，超出 ${MAX_TABLE_ROWS_TOTAL} 行上限，禁止静默删行。`);
    return null;
  }
  return rows.map(r => (r.length === maxCols ? r : [...r, ...Array(maxCols - r.length).fill('')]));
}

type TableChunk = { readonly rows: readonly (readonly string[])[]; readonly meta: TextbookSegmentMeta };
type RowSlice = { readonly start: number; readonly end: number; readonly slice: readonly (readonly string[])[] };

function splitTablePreservingOrder(rows: readonly (readonly string[])[]): TableChunk[] {
  if (!rows.length) return [];
  const header = rows[0]!;
  const dataRows = rows.slice(1);
  const colCount = header.length;
  const colGroups: (readonly number[])[] = [];
  if (colCount <= MAX_TABLE_COLS_PER_CHUNK) {
    colGroups.push(Array.from({ length: colCount }, (_, i) => i));
  } else {
    const step = MAX_TABLE_COLS_PER_CHUNK - 1;
    for (let start = 1; start < colCount; start += step) {
      const group = [0];
      for (let c = start; c < Math.min(colCount, start + step); c++) group.push(c);
      colGroups.push(group);
    }
  }
  const dataPerChunk = MAX_TABLE_ROWS_PER_CHUNK - 1;
  const rowSlices: RowSlice[] = !dataRows.length ? [{ start: 1, end: 1, slice: [] }] : [];
  for (let i = 0; i < dataRows.length; i += dataPerChunk) {
    const slice = dataRows.slice(i, i + dataPerChunk);
    rowSlices.push({ start: i + 1, end: i + slice.length, slice });
  }
  const totalParts = rowSlices.length * colGroups.length;
  const chunks: TableChunk[] = [];
  let part = 0;
  for (const rs of rowSlices) {
    for (const cols of colGroups) {
      part += 1;
      const pick = (row: readonly string[]) => cols.map(c => row[c] ?? '');
      chunks.push({
        rows: [pick(header), ...rs.slice.map(pick)],
        meta: {
          kind: 'table', part, totalParts, startIndex: rs.start, endIndex: rs.end,
          totalItems: dataRows.length || 1, headerPreserved: true,
          ...(colGroups.length > 1 ? { columnRange: [cols[1]! + 1, cols.at(-1)! + 1] as const } : {}),
        },
      });
    }
  }
  return chunks;
}

function splitListPreservingOrder(items: readonly string[]) {
  if (!items.length) return [];
  const totalParts = Math.ceil(items.length / MAX_LIST_ITEMS_PER_CHUNK);
  const out: { items: readonly string[]; meta: TextbookSegmentMeta }[] = [];
  for (let i = 0; i < items.length; i += MAX_LIST_ITEMS_PER_CHUNK) {
    const slice = items.slice(i, i + MAX_LIST_ITEMS_PER_CHUNK);
    out.push({
      items: slice,
      meta: {
        kind: 'list', part: out.length + 1, totalParts,
        startIndex: i + 1, endIndex: i + slice.length, totalItems: items.length,
      },
    });
  }
  return out;
}

function verifyLearnerQuoteField(
  raw: unknown, heading: string, session: TextbookEvidenceSession | undefined, errors: string[],
): TextbookLearnerQuote | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw) || typeof raw.ref !== 'string' || typeof raw.quote !== 'string') {
    errors.push(`「${heading}」learnerQuote 格式无效，须包含 ref 与逐字 quote。`);
    return undefined;
  }
  const ref = raw.ref.trim();
  const quote = raw.quote;
  if (!ref || !quote.trim()) {
    errors.push(`「${heading}」learnerQuote 缺少 ref 或原文。`);
    return undefined;
  }
  if (!session) return { ref, quote };
  const rec = session.records.get(ref);
  const lWin = session.learnerWindows.get(ref);
  const meta = session.openedMeta.get(ref);
  if (
    !rec || rec.learnerOriginal === undefined || !lWin || !meta?.learnerRead ||
    session.revokedOrStale.has(ref) || (rec.sourceId && session.revokedOrStale.has(rec.sourceId))
  ) {
    errors.push(`「${heading}」引用的学生原文 ${ref} 不含已展开核验的学生原答，严禁以非学生原文冒充学生原话。`);
    return undefined;
  }
  if (!verifyEvidenceQuote(lWin, { ref: lWin.ref, rev: lWin.rev, quote })) {
    errors.push(`「${heading}」引用的学生原文与核准原件不一致，严禁静默改写学生原话。`);
    return undefined;
  }
  return { ref, quote };
}

function parseSections(rawSections: unknown, allowedSources: ReadonlySet<string>, opts: SectionLimits) {
  if (!Array.isArray(rawSections)) return null;
  const errors: string[] = [];
  const degraded: string[] = [];
  const sections: AuthoredTextbookSection[] = [];
  for (const item of rawSections) {
    if (!isRecord(item)) continue;
    const heading = cleanText(item.heading, 160);
    const kind = typeof item.kind === 'string' && sectionKinds.has(item.kind as TextbookSectionKind)
      ? (item.kind as TextbookSectionKind) : null;
    if (!heading || !kind) continue;
    // Extract before cleanText flattens Markdown line breaks and Sim comments.
    const prose = typeof item.body === 'string' ? item.body : '';
    const parts = prose.includes('```') ? splitMkxSegments(prose) : [];
    const fenced = parts.find(part => part.kind === 'mkx');
    const text = fenced ? parts.map(part => part.kind === 'text' ? part.text : '').join(' ') : prose;
    let body = normalizeExact(stripPredictionGates(text));
    if (body.length > MAX_BODY_CHARS) {
      errors.push(`「${heading}」正文超过 ${MAX_BODY_CHARS} 字，禁止静默截断，请拆分为多节保留全部条件。`);
      continue;
    }
    const conditionNote = normalizeExact(item.conditionNote);
    if (conditionNote.length > opts.cellMax) {
      errors.push(`「${heading}」conditionNote 超过 ${opts.cellMax} 字，禁止静默截断。`);
      continue;
    }
    const learnerQuote = verifyLearnerQuoteField(item.learnerQuote, heading, opts.session, errors);
    const embedded = item.mkx === undefined && item.source === undefined ? fenced : undefined;
    const { mkx, fallback, error, editorial, invalidDiagram } = readDiagram(item, embedded);
    const errBefore = errors.length;
    const pitfall = kind === 'pitfall' ? pitfallFields(item, opts.cellMax, heading, errors) : undefined;
    const bullets = pitfall?.bullets ?? parseExactList(item.bullets, opts.cellMax, heading, '列表', errors);
    if (!pitfall && bullets.length > MAX_LIST_ITEMS_TOTAL) {
      errors.push(`「${heading}」列表共 ${bullets.length} 项，超出 ${MAX_LIST_ITEMS_TOTAL} 项上限，禁止静默删项。`);
    }
    const steps = parseExactList(item.steps, MAX_STEP_CHARS, heading, '步骤', errors);
    if (steps.length > MAX_STEPS) {
      errors.push(`「${heading}」步骤共 ${steps.length} 步，超出 ${MAX_STEPS} 步上限，禁止静默删步。`);
    }
    const table = parseExactTable(item.table, opts.cellMax, heading, errors);
    if (errors.length > errBefore || table === null) continue;

    const issue = editorial ?? editorialError(
      heading, body, conditionNote || undefined, ...(pitfall?.rows ?? bullets), ...steps, ...table.flat(),
    );
    if (issue) {
      errors.push(`「${heading}」${issue}`);
      continue;
    }
    const maxPitfallLen = opts.maxPitfallLen === undefined ? 180 : opts.maxPitfallLen;
    if (pitfall && maxPitfallLen !== null &&
      (body.length > maxPitfallLen || pitfall.rows.some(row => row.length > maxPitfallLen))) {
      errors.push(
        `「${heading}」pitfall 正文或单行超过 ${maxPitfallLen} 字。` +
        'body 至多一句，长推导移回正文，用 misconception、whyWrong、criterion 或三行 bullets 对照。',
      );
      continue;
    }
    if (kind === 'interactive' && !mkx) {
      const diagnostic = `「${heading}」mkx 校验失败：${error}`;
      if (invalidDiagram && fallback) degraded.push(diagnostic);
      else errors.push(diagnostic);
      if (fallback) sections.push({ heading, kind: 'explanation', body: fallback });
      continue;
    }
    const hasContent = pitfall ? body || pitfall.rows.length : body.length >= opts.minBody;
    if (kind !== 'interactive' && !hasContent) {
      if (!fallback) continue;
      body = [body, fallback].filter(Boolean).join(' ');
    }
    const questionId = kind === 'check' && typeof item.questionId === 'string' && opts.questionIds?.has(item.questionId)
      ? item.questionId : undefined;
    const latex = opts.includeLatex ? cleanText(item.latex, 4_000) : '';
    const sourceIds = whitelistedIds(item.sourceIds, allowedSources, opts.sourceMax);
    const tableChunks = table.length ? splitTablePreservingOrder(table) : [];
    const listChunks = !pitfall && bullets.length ? splitListPreservingOrder(bullets) : [];
    const primaryTable = tableChunks[0];
    const primaryList = listChunks[0];
    const primaryMeta = primaryTable && tableChunks.length > 1 ? primaryTable.meta
      : primaryList && listChunks.length > 1 ? primaryList.meta : undefined;
    const hasSplit = tableChunks.length > 1 || listChunks.length > 1;
    const primaryBody = conditionNote && hasSplit && !body.includes(conditionNote)
      ? `${body}（跨段条件：${conditionNote}）` : body;

    sections.push({
      heading, kind, body: primaryBody, ...pitfall?.fields,
      ...(conditionNote ? { conditionNote } : {}),
      ...(learnerQuote ? { learnerQuote } : {}),
      ...(primaryMeta ? { segmentMeta: primaryMeta } : {}),
      ...(mkx ? { mkx } : {}), ...(questionId ? { questionId } : {}), ...(latex ? { latex } : {}),
      ...(pitfall ? (bullets.length ? { bullets } : {}) : (primaryList ? { bullets: primaryList.items } : {})),
      ...(primaryTable ? { table: primaryTable.rows } : {}),
      ...(steps.length ? { steps } : {}), ...(sourceIds.length ? { sourceIds } : {}),
    });

    const isCont = kind === 'overview' || kind === 'explanation' || kind === 'checklist' || kind === 'summary';
    const contKind: TextbookSectionKind = isCont ? kind : 'explanation';
    for (const chunk of tableChunks.slice(1)) {
      const m = chunk.meta;
      const colInfo = m.columnRange ? `，第 ${m.columnRange[0]}–${m.columnRange[1]} 列` : '';
      const rangeLine = `承接「${heading}」第 ${m.startIndex}–${m.endIndex}/${m.totalItems} 行${colInfo}，已保留原表头。`;
      const contBody = conditionNote ? `${rangeLine} 跨段条件：${conditionNote}` : rangeLine;
      sections.push({
        heading: `${heading}（续表 ${m.part}/${m.totalParts}）`,
        kind: contKind, body: contBody, ...(conditionNote ? { conditionNote } : {}),
        segmentMeta: m, table: chunk.rows, ...(sourceIds.length ? { sourceIds } : {}),
      });
    }
    for (const chunk of listChunks.slice(1)) {
      const m = chunk.meta;
      const rangeLine = `承接「${heading}」第 ${m.startIndex}–${m.endIndex}/${m.totalItems} 项。`;
      const contBody = conditionNote ? `${rangeLine} 跨段条件：${conditionNote}` : rangeLine;
      sections.push({
        heading: `${heading}（续 ${m.part}/${m.totalParts}）`,
        kind: contKind, body: contBody, ...(conditionNote ? { conditionNote } : {}),
        segmentMeta: m, bullets: chunk.items, ...(sourceIds.length ? { sourceIds } : {}),
      });
    }
  }
  if (sections.length > MAX_SECTIONS) {
    errors.push(`教材拆段后共 ${sections.length} 节，超过 ${MAX_SECTIONS} 节上限，禁止静默截断。`);
  }
  return { sections, errors, degraded };
}

function collectDraftVisibleText(
  title: string, summary: string, sections: readonly AuthoredTextbookSection[],
): string {
  const parts: string[] = [title, summary];
  for (const s of sections) {
    parts.push(s.heading, s.body);
    if (s.conditionNote) parts.push(s.conditionNote);
    if (s.learnerQuote) parts.push(s.learnerQuote.quote);
    if (s.latex) parts.push(s.latex);
    if (s.trigger) parts.push(s.trigger);
    if (s.misconception) parts.push(s.misconception);
    if (s.whyWrong) parts.push(s.whyWrong);
    if (typeof s.criterion === 'string') parts.push(s.criterion);
    else if (Array.isArray(s.criterion)) parts.push(...s.criterion);
    if (s.bullets) parts.push(...s.bullets);
    if (s.steps) parts.push(...s.steps);
    if (s.table) for (const r of s.table) parts.push(...r);
    if (s.mkx) parts.push(s.mkx.fallback, s.mkx.title ?? '');
  }
  return normalizeExact(parts.join('\n'));
}

function sanitizeDraft(
  raw: Record<string, unknown>, context: ConceptAuthoringContext, mode: TextbookAuthorMode,
  repaired: boolean, session?: TextbookEvidenceSession,
): AuthoredTextbookDraft {
  const blockedIds = new Set([...(session?.excludedSourceIds ?? []), ...(session?.revokedOrStale.keys() ?? [])]);
  const allowed = session?.authority
    ? new Set([
        ...[...session.records.values()].map(r => r.sourceId).filter((id): id is string => Boolean(id)),
        ...session.authorizedMeta.keys(),
      ].filter(id => !blockedIds.has(id)))
    : new Set(
        [
          ...(context.sourceSnippets?.map(s => s.id) ?? []),
          ...(context.existingTextbookPages?.map(p => p.id) ?? []),
          ...(context.concept ? [context.concept.id] : []),
          ...(context.witnessFactIds ?? []),
        ].filter(id => !blockedIds.has(id)),
      );
  const rawCited = [
    ...(Array.isArray(raw.sourceIds) ? raw.sourceIds : []),
    ...(Array.isArray(raw.sections)
      ? raw.sections.flatMap(s => (isRecord(s) ? [
          ...(Array.isArray(s.sourceIds) ? s.sourceIds : []),
          ...(typeof s.questionId === 'string' ? [s.questionId] : []),
        ] : [])) : []),
  ].filter((v): v is string => typeof v === 'string');
  const forbiddenCited = rawCited.filter(id => blockedIds.has(id.trim()));
  const questionIds = new Set(
    context.candidateQuestions
      ?.filter(q => !blockedIds.has(q.questionId) && !q.conceptIds.some(cid => blockedIds.has(cid)))
      .map(q => q.questionId)
      .filter(id => context.witnessFactIds?.includes(id)),
  );
  const parsed = parseSections(raw.sections, allowed, {
    minBody: 8, cellMax: 500, sourceMax: 16, includeLatex: true, questionIds, ...(session ? { session } : {}),
  });
  if (!parsed) throw new AuthoringError('model_failed', '这次没能生成教材章节，请重试。');
  const { sections, errors, degraded } = parsed;
  if (forbiddenCited.length) {
    errors.push(`引用了已撤权、暂缓或失效的来源（${[...new Set(forbiddenCited)].join('、')}），请移除相关内容。`);
  }
  if (!repaired || degraded.length === sections.length) errors.push(...degraded);
  const title = cleanText(raw.title, 240);
  const summary = cleanText(raw.summary, 600);
  const issue = editorialError(title, summary);
  if (issue) errors.push(`书名或摘要${issue}`);

  const visible = collectDraftVisibleText(title, summary, sections);
  const requiredPool = new Map<string, TextbookRequiredCondition>();
  for (const c of context.requiredConditions ?? []) {
    if (c.sourceId && blockedIds.has(c.sourceId)) continue;
    requiredPool.set(c.id, c);
  }
  if (session) {
    for (const [id, fn] of session.openedFootnotes) {
      if (fn.sourceId && blockedIds.has(fn.sourceId)) continue;
      requiredPool.set(id, fn);
    }
  }
  const missingConditions: string[] = [];
  for (const cond of requiredPool.values()) {
    const needle = normalizeExact(cond.text);
    if (needle && !visible.includes(needle)) {
      const read = isConditionInReadWindows(session, cond, needle);
      const loc = cond.location ?? cond.id;
      const gap = read
        ? `遗漏必要条件「${needle}」（位置：${loc}），请补齐原条件与单位，禁止静默省略。`
        : `遗漏必要条件（位置：${loc}${cond.sourceId ? `，来源：${cond.sourceId}` : ''}），` +
          '请先展开对应位置并补齐原条件与单位，禁止静默省略。';
      missingConditions.push(gap);
      errors.push(gap);
    }
  }

  if (errors.length) throw new AuthoringError('model_failed', errors.join('\n'));
  if (!title || !summary || sections.length < 2)
    throw new AuthoringError('model_failed', '教材内容还不完整，请重新生成。');
  if (degraded.length) console.warn('[textbook-author] 已保留图解说明', degraded);
  const tags = [...new Set(cleanList(raw.tags, 40, 24))].slice(0, 12);
  const evidenceCoverage = buildEvidenceCoverage(session, missingConditions);
  return {
    mode, title, summary, tags, sections, sourceIds: whitelistedIds(raw.sourceIds, allowed, 16),
    ...(evidenceCoverage ? { evidenceCoverage } : {}),
  };
}

const buildLayeredMessages = (sys: string, assembled: AssembledLearnerContext | undefined, user: string) => {
  const ctx = assembled ? PromptComposer.fromAssembledContext(assembled, { layer0: '', includeDate: false }) : null;
  return [
    { role: 'system' as const, content: sys },
    ...(ctx ? ctx.systemMessages : []),
    { role: 'user' as const, content: user },
  ];
};

function buildInitialGoalPayload(
  context: ConceptAuthoringContext,
  mode: TextbookAuthorMode,
  session?: TextbookEvidenceSession,
) {
  const blockedIds = new Set([...(session?.excludedSourceIds ?? []), ...(session?.revokedOrStale.keys() ?? [])]);
  const catalog = session?.catalog ?? buildTextbookEvidenceCatalog(context).entries.map(catalogView);
  const limits = session?.limits ?? {
    maxOpens: DEFAULT_MAX_OPENS, maxTotalChars: DEFAULT_MAX_TOTAL_CHARS, maxCharsPerOpen: DEFAULT_MAX_PER_OPEN,
  };
  const conceptAllowed = Boolean(context.concept && !blockedIds.has(context.concept.id));
  const safeRelated = (context.relatedConcepts ?? []).filter(rc => !blockedIds.has(rc.id));
  const safeQuestions = (context.candidateQuestions ?? [])
    .filter(q => !blockedIds.has(q.questionId) && !q.conceptIds.some(cid => blockedIds.has(cid)))
    .map(({ questionId, rev, conceptIds }) => ({ questionId, rev, conceptIds }));
  const safeRequired = (context.requiredConditions ?? [])
    .filter(c => !c.sourceId || !blockedIds.has(c.sourceId))
    .map(({ id, sourceId, location }) => ({
      id, ...(sourceId ? { sourceId } : {}), ...(location ? { location } : {}),
    }));
  return {
    topic: context.topic.trim(),
    mode,
    ...(context.focus ? { focus: context.focus } : {}),
    ...(conceptAllowed && context.concept ? {
      concept: {
        id: context.concept.id, ...(context.concept.rev !== undefined ? { rev: context.concept.rev } : {}),
        title: context.concept.title, ...(context.concept.subject ? { subject: context.concept.subject } : {}),
        ...(context.concept.summary ? { summary: cleanText(context.concept.summary, 240) } : {}),
      },
    } : {}),
    ...(conceptAllowed && context.mastery ? { mastery: context.mastery } : {}),
    ...(safeRelated.length ? { relatedConcepts: safeRelated } : {}),
    ...(context.representationPlan ? { representationPlan: context.representationPlan } : {}),
    ...(context.craftPlaybooks?.length ? { craftPlaybooks: context.craftPlaybooks } : {}),
    ...(safeQuestions.length ? { candidateQuestions: safeQuestions } : {}),
    evidenceCatalog: catalog,
    readingBudget: limits,
    ...(safeRequired.length ? { requiredConditionLocations: safeRequired } : {}),
  };
}

export const TextbookAuthorSkill: BackgroundSkill<
  {
    readonly context: ConceptAuthoringContext;
    readonly mode: TextbookAuthorMode;
    readonly evidenceSession?: TextbookEvidenceSession;
  },
  AuthoredTextbookDraft
> = {
  recipe: 'textbook-author-skill',
  id: 'textbook-author', mode: 'background_deep', autoRepairRounds: 1,
  buildPrompt: ({ context, mode, evidenceSession }) => {
    const focused = context.focus === 'single_observation' && !context.representationPlan &&
      !context.craftPlaybooks?.length;
    const format = mode === 'cheatsheet' ? '考前速查页' : focused ? '单个概念的短章' : '完整教材';
    const payload = buildInitialGoalPayload(context, mode, evidenceSession);
    const intro = `请围绕「${context.topic.trim()}」生成${format}。` +
      '编书目标与获准出处目录（未展开全文，请按章调用 read_textbook_evidence 展开所需片段）：';
    const user = `${intro}\n${JSON.stringify(payload)}`;
    if (evidenceSession) evidenceSession.initialPromptChars = user.length;
    return buildLayeredMessages(sysPrompt(mode, focused), context.assembledContext, user);
  },
  parse: (extracted, _raw, { context, mode, evidenceSession }, phase) =>
    sanitizeDraft(extracted, context, mode, phase === 'repair', evidenceSession),
  repairPrompt: (_raw, reason) => [
    `教材校验失败：${reason}`,
    '修正出错章节与遗漏条件，超长表格/列表须完整保留表头、末行/末项、单位与 conditionNote，禁改写学生原文。',
    '每个 interactive 节必须有有效的 mkx（含 source 和纯文本 fallback）。',
    '只返回完整教材 JSON，不要添加围栏或解释。',
  ].join('\n'),
};

export function textbookFailureMessage(action: 'generate' | 'assist', code?: string) {
  if (code === 'model_unavailable') return '教材助手暂时不可用，请检查模型设置后重试。';
  if (code === 'timeout') return '教材助手响应超时，请稍后重试。';
  return action === 'generate' ? '这一章没能生成，请稍后重试。' : '这次没能写好这一段，请稍后重试。';
}

function textbookFailure(action: 'generate' | 'assist', cause: unknown): never {
  const timeout = cause instanceof Error && cause.cause instanceof AgentError && cause.cause.code === 'timeout';
  const code = timeout ? 'timeout' : cause instanceof AuthoringError ? cause.code : 'model_failed';
  const message = textbookFailureMessage(action, code);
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
  const session = await createEvidenceSession(context, options)
    .catch(error => textbookFailure('generate', error));
  const evidenceRead = options.evidenceRead ?? createTextbookEvidenceReader(session);
  const { output: draft, usage } = await runAuthoringSkill(
    TextbookAuthorSkill, { context, mode, evidenceSession: session }, { ...options, evidenceRead },
  ).catch(error => textbookFailure('generate', error));
  await session.verifyPreDelivery(draft).catch(error => textbookFailure('generate', error));
  return { draft, usage, evidence: session.report(draft) };
}

const ASSIST_PROMPTS: Record<TextbookAssistAction, string> = {
  analogy: textbookText('analogy'),
  interactive_lab: withDiagramGuide('interactive_lab'),
};
export const TextbookAssistSkill: BackgroundSkill<TextbookAssistInput, TextbookAssistBlockBody> = {
  recipe: 'textbook-author-skill',
  id: 'textbook-assist', mode: 'background_deep', autoRepairRounds: 1,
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
      throw new AuthoringError('model_failed', `互动实验没能通过安全或格式检查：${error}`);
    }
    const heading = cleanText(raw.heading, 120);
    const issue = editorialError(heading, cleanText(raw.body));
    if (issue) throw new AuthoringError('model_failed', issue);
    const lines = typeof raw.body === 'string'
      ? raw.body.split(/\r?\n/).map(l => cleanText(l, 1_500)).filter(Boolean) : [];
    if (!heading || !lines.length) throw new AuthoringError('model_failed', '直觉换例缺少标题或正文。');
    return { kind: 'text', text: quoteCallout('intuition', '直觉换例 · ' + heading, lines) };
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
