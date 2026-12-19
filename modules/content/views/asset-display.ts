import type { AnswerSlot } from './assessment.ts';
import { checkQuestionMkx } from './mkx-block.ts';
import { hasInline, stripMkxToFallback } from '@mangekyo/presentation-runtime/mkx';
import { isSpoilerBlockId, isSpoilerMarkup, isSpoilerText, type JsonObject } from '@mangekyo/kernel';
import { parseAsset, questionPrompt, type Asset, type Block, type QuestionAsset } from './asset-contract.ts';
import { compact, isPlainObject, jsonText } from './parse.ts';

export type QuestionSolutionFields = { readonly answer?: string; readonly rubric?: string };
export type QuickPaperDraftQuestion = {
  readonly kind: string; readonly prompt: string; readonly rubric?: string | undefined;
  readonly answers?: readonly string[] | undefined; readonly explanation?: string | null | undefined;
  readonly sharedMaterials?: readonly JsonObject[] | undefined;
  readonly sourceQuestionRef?: { readonly id: string; readonly rev: number } | undefined;
};
export type AssetWorkspaceDisplay = {
  readonly title: string; readonly excerpt: string; readonly text: string;
  readonly kind?: string; readonly tags?: readonly string[];
  readonly question?: { prompt: string; answer?: string; rubric?: string };
};

const answerLabelPattern = /^(?:参考答案|标准答案|答案)\s*[：:]\s*(.*)$/;
const rubricLabelPattern = /^(?:评分要点|评分标准|解析|解题思路|要点|说明)\s*[：:]\s*(.*)$/;

const cleanDisplayText = (raw: string): string => stripMkxToFallback(raw).replace(/\u0000/g, '');
const compactExcerpt = (raw: string, limit = 240): string => {
  const s = cleanDisplayText(raw).replace(/\s+/g, ' ').trim();
  return s.length > limit ? `${s.slice(0, limit)}…` : s;
};
export function assetBlockText(body: Block['body']): string {
  if (body.kind === 'mkx') return stripMkxToFallback(body.fallback);
  if (body.kind === 'text') return stripMkxToFallback(body.text);
  if (body.kind === 'formula') return stripMkxToFallback(body.latex);
  return '';
}
const blockPlainText = (block: Block): string => assetBlockText(block.body);
const renderAssetBlocks = (blocks: readonly Block[]): string => blocks.flatMap(block =>
  block.body.kind === 'table' ? block.body.rows.map(r => r.map(cell => stripMkxToFallback(cell)).join(' ｜ ')) : blockPlainText(block),
).filter(Boolean).join('\n\n');

export function assetSummary(asset: Pick<Asset, 'blocks'>, limit = 200): string | null {
  const content = asset.blocks.map(blockPlainText).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  return content ? content.slice(0, limit) : null;
}

/** Unclassified sibling text/formulas are legacy grading notes. Solution markers make the branch private. */
export function publicQuestionBlocks(asset: QuestionAsset, releaseSlots?: readonly AnswerSlot[]): readonly Block[] {
  const byId = new Map(asset.blocks.map(block => [block.id, block]));
  const isPublic = (block: Block): boolean => {
    if (isSpoilerBlockId(block.id)) return false;
    const { body } = block;
    const texts = body.kind === 'text' ? [body.text] : body.kind === 'formula' ? [body.latex]
      : body.kind === 'table' ? body.rows.flat() : body.kind === 'image' ? [body.alt] : [];
    if (texts.some(text => isSpoilerText(text) ||
      (hasInline(text) && isSpoilerMarkup(stripMkxToFallback(text))))) return false;
    if (block.parentId === null) {
      return block.id === asset.promptBlockId || body.kind === 'table' || body.kind === 'image' || body.kind === 'interaction' ||
        body.kind === 'sharedMaterial' || body.kind === 'reference' || body.kind === 'mkx';
    }
    const parent = byId.get(block.parentId);
    return Boolean(parent && (parent.id === asset.promptBlockId || parent.parentId !== null) && isPublic(parent));
  };
  const blocks = asset.blocks.filter(isPublic);
  const diagrams = blocks.flatMap(({ body }) => body.kind === 'mkx' ? [body] : []);
  if (diagrams.length !== asset.blocks.filter(block => block.body.kind === 'mkx').length) {
    throw new Error('题面交互不能位于私有解答中。');
  }
  const interactions = blocks.flatMap(({ body }) => body.kind === 'interaction' ? [body.view] : []);
  if (diagrams.length) {
    const prompt = interactions.length ? questionPrompt(asset) : undefined;
    checkQuestionMkx(diagrams, asset, releaseSlots, { ...compact({ prompt }), interactions });
  }
  return blocks;
}

export function questionSolutionFields(asset: QuestionAsset): QuestionSolutionFields {
  const answerParts: string[] = [];
  const rubricParts: string[] = [];
  const publicIds = new Set(publicQuestionBlocks(asset).map(block => block.id));
  for (const block of asset.blocks) {
    if (block.id === asset.promptBlockId || publicIds.has(block.id) || block.id === questionVerificationSummaryBlock) {
      continue;
    }
    const trimmed = blockPlainText(block).trim();
    if (!trimmed) continue;
    let section: 'answer' | 'rubric' | null = null;
    const buckets = { answer: [] as string[], rubric: [] as string[] };
    for (const rawLine of trimmed.split(/\r?\n/)) {
      const line = rawLine.trim();
      const match = answerLabelPattern.exec(line) ?? rubricLabelPattern.exec(line);
      if (match) {
        section = answerLabelPattern.test(line) ? 'answer' : 'rubric';
        if (match[1]?.trim()) buckets[section].push(match[1].trim());
      } else if (section && line) buckets[section].push(line);
    }
    if (buckets.answer.length || buckets.rubric.length) {
      if (buckets.answer.length) answerParts.push(buckets.answer.join('\n'));
      if (buckets.rubric.length) rubricParts.push(buckets.rubric.join('\n'));
    } else (block.id === 'answer' || block.id === 'solution' ? answerParts : rubricParts).push(trimmed);
  }
  return compact({
    answer: answerParts.join('\n').trim().slice(0, 4000) || undefined,
    rubric: rubricParts.join('\n').trim().slice(0, 8000) || undefined,
  });
}

export const questionVerificationSummaryBlock = 'authored-verification-summary';

export function authoredVerificationSummary(asset: QuestionAsset): string | undefined {
  const block = asset.blocks.find(block => block.id === questionVerificationSummaryBlock && block.parentId === null);
  return block?.body.kind === 'text' ? block.body.text : undefined;
}

export function questionContractHints(asset: QuestionAsset) {
  const base = questionSolutionFields(asset);
  const criteria = asset.assessment_contract ?? [];
  const params = criteria.flatMap(c => isPlainObject(c.parameters) ? [c.parameters] : []);
  const equivalentAnswers = params.flatMap(p =>
    Array.isArray(p.equivalentAnswers)
      ? p.equivalentAnswers.map(e => jsonText(isPlainObject(e) ? e.value : undefined)?.trim()).filter((v): v is string => Boolean(v))
      : [],
  );
  const rubric = base.rubric ?? params.map(p => jsonText(p.rubric)?.trim()).find(Boolean);
  const answer = base.answer ?? params.map(p => jsonText(p.referenceAnswer ?? p.value)?.trim()).find(Boolean) ?? equivalentAnswers[0];
  const kcIds = criteria.flatMap(c =>
    Array.isArray(c.kcLinks)
      ? c.kcLinks.map(l => jsonText(isPlainObject(l) ? l.kcId : undefined)).filter((v): v is string => Boolean(v))
      : [],
  );
  return { answer, rubric, equivalentAnswers, kcIds };
}

export function formatQuestionPromptWithSharedMaterials(
  question: { readonly prompt: string; readonly sharedMaterials?: readonly JsonObject[] | undefined },
): string {
  const sections = (question.sharedMaterials ?? []).flatMap(entry => {
    const title = typeof entry.title === 'string' ? entry.title.trim() : '';
    const pieces = Array.isArray(entry.pieces)
      ? entry.pieces.map(p => (isPlainObject(p) && typeof p.text === 'string' ? p.text.trim() : '')).filter(Boolean) : [];
    return pieces.length ? [`${title ? `【共用材料：${title}】` : '【共用材料】'}\n${pieces.join('\n')}`] : [];
  });
  return sections.length ? `${sections.join('\n\n')}\n\n【本题设问】\n${question.prompt}` : question.prompt;
}

export function applyAssetQuestionSolutions<Q extends QuickPaperDraftQuestion>(
  draft: { readonly title: string; readonly questions: readonly Q[] },
  solutions: ReadonlyMap<string, QuestionSolutionFields>,
): { readonly title: string; readonly questions: (Q | QuickPaperDraftQuestion)[] } {
  return {
    title: draft.title,
    questions: draft.questions.map((question): Q | QuickPaperDraftQuestion => {
      const ref = question.sourceQuestionRef;
      const solution = ref ? solutions.get(ref.id) : undefined;
      if (!ref || !solution || (!solution.answer && !solution.rubric)) return question;
      const shared = compact({ sharedMaterials: question.sharedMaterials?.length ? question.sharedMaterials : undefined });
      if (solution.rubric) {
        const rubric = (solution.answer ? `参考答案：${solution.answer}\n评分要点：${solution.rubric}` : solution.rubric).slice(0, 8000);
        return { kind: 'rubric', prompt: question.prompt, rubric, ...compact({ explanation: solution.answer }), ...shared, sourceQuestionRef: ref };
      }
      return { kind: 'exact', prompt: question.prompt, answers: [solution.answer!], ...shared, sourceQuestionRef: ref };
    }),
  };
}

export function assetWorkspaceDisplay(value: unknown): AssetWorkspaceDisplay {
  const asset = parseAsset(value);
  if (asset.kind === 'question') {
    const prompt = stripMkxToFallback(questionPrompt(asset));
    const { answer, rubric } = questionSolutionFields(asset);
    const text = cleanDisplayText([prompt, answer && `参考答案\n${answer}`, rubric && `评分要点\n${rubric}`].filter(Boolean).join('\n\n'));
    return { title: asset.title, kind: 'question', text, excerpt: compactExcerpt(prompt || asset.title), question: { prompt, ...compact({ answer, rubric }) } };
  }
  const tags = compact({ tags: 'tags' in asset ? asset.tags : undefined });
  if (asset.kind === 'discipline') {
    const ctx = asset.discipline_context;
    const text = cleanDisplayText([
      ctx?.learningScope && `学习范围：${ctx.learningScope}`, ctx?.mastery && `掌握标准：${ctx.mastery}`,
      ctx?.assessment?.length && `评估方式：${ctx.assessment.join('；')}`, ctx?.boundaries?.length && `教学边界：${ctx.boundaries.join('；')}`,
      renderAssetBlocks(asset.blocks),
    ].filter(Boolean).join('\n\n') || asset.title);
    return { title: asset.title, kind: 'discipline', text, excerpt: compactExcerpt(text), ...tags };
  }
  if (asset.kind === 'concept' || asset.kind === 'method' || asset.kind === 'archetype') {
    const body = renderAssetBlocks(asset.blocks);
    const text = cleanDisplayText([body, asset.aliases.length && `别名：${asset.aliases.join('、')}`].filter(Boolean).join('\n\n') || asset.title);
    return { title: asset.title, kind: asset.kind, text, excerpt: compactExcerpt(body || text), ...tags };
  }
  const body = cleanDisplayText(renderAssetBlocks(asset.blocks) || asset.title);
  return { title: asset.title, ...compact({ kind: asset.kind === 'textbook' ? 'page' : undefined }), text: body, excerpt: compactExcerpt(body), ...tags };
}
