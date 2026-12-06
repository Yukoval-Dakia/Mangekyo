import type { JsonObject } from '@mangekyo/kernel';
import { parseAsset, questionPrompt, type Asset, type Block, type QuestionAsset } from './asset-contract.ts';
import { compact, isPlainObject } from './parse.ts';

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
const privateBlockIdPattern = /(?:^|[-_.:])(?:ans|answers?|solutions?|rubrics?|explanation|hints?)(?:$|[-_.:\d])/i;

const cleanDisplayText = (raw: string): string => raw.replace(/\u0000/g, '');
const compactExcerpt = (raw: string, limit = 240): string => {
  const s = cleanDisplayText(raw).replace(/\s+/g, ' ').trim();
  return s.length > limit ? `${s.slice(0, limit)}…` : s;
};
const blockPlainText = (block: Block): string =>
  block.body.kind === 'text' ? block.body.text : block.body.kind === 'formula' ? block.body.latex : '';
const renderAssetBlocks = (blocks: readonly Block[]): string => blocks.flatMap(({ body }) =>
  body.kind === 'text' ? [body.text] : body.kind === 'formula' ? [body.latex] : body.kind === 'table' ? body.rows.map(r => r.join(' ｜ ')) : [],
).filter(Boolean).join('\n\n');

export function assetSummary(asset: Pick<Asset, 'blocks'>, limit = 200): string | null {
  const content = asset.blocks.map(blockPlainText).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  return content ? content.slice(0, limit) : null;
}

/** Unclassified sibling text/formulas are legacy grading notes. Solution markers make the branch private. */
export function publicQuestionBlocks(asset: QuestionAsset): readonly Block[] {
  const byId = new Map(asset.blocks.map(block => [block.id, block]));
  const isPublic = (block: Block): boolean => {
    if (block.id === asset.promptBlockId) return true;
    if (privateBlockIdPattern.test(block.id)) return false;
    const { body } = block;
    const texts = body.kind === 'text' ? [body.text] : body.kind === 'formula' ? [body.latex]
      : body.kind === 'table' ? body.rows.flat() : body.kind === 'image' ? [body.alt] : [];
    if (texts.some(v => v.split(/\r?\n/).some(line => {
      const t = line.trim();
      return answerLabelPattern.test(t) || rubricLabelPattern.test(t);
    }))) return false;
    if (block.parentId === null) {
      return body.kind === 'table' || body.kind === 'image' || body.kind === 'interaction' ||
        body.kind === 'sharedMaterial' || body.kind === 'reference';
    }
    const parent = byId.get(block.parentId);
    return Boolean(parent && (parent.id === asset.promptBlockId || (parent.parentId !== null && isPublic(parent))));
  };
  return asset.blocks.filter(isPublic);
}

export function questionSolutionFields(asset: QuestionAsset): QuestionSolutionFields {
  const answerParts: string[] = [];
  const rubricParts: string[] = [];
  const publicIds = new Set(publicQuestionBlocks(asset).map(block => block.id));
  for (const block of asset.blocks) {
    if (publicIds.has(block.id)) continue;
    const trimmed = blockPlainText(block).trim();
    if (!trimmed) continue;
    let section: 'answer' | 'rubric' | null = null;
    const blockAnswers: string[] = [];
    const blockRubrics: string[] = [];
    for (const rawLine of trimmed.split(/\r?\n/)) {
      const line = rawLine.trim();
      const answerMatch = answerLabelPattern.exec(line);
      const rubricMatch = !answerMatch ? rubricLabelPattern.exec(line) : null;
      if (answerMatch) {
        section = 'answer';
        if (answerMatch[1]?.trim()) blockAnswers.push(answerMatch[1].trim());
      } else if (rubricMatch) {
        section = 'rubric';
        if (rubricMatch[1]?.trim()) blockRubrics.push(rubricMatch[1].trim());
      } else if (section === 'answer' && line) blockAnswers.push(line);
      else if (section === 'rubric' && line) blockRubrics.push(line);
    }
    if (blockAnswers.length || blockRubrics.length) {
      if (blockAnswers.length) answerParts.push(blockAnswers.join('\n'));
      if (blockRubrics.length) rubricParts.push(blockRubrics.join('\n'));
    } else if (block.id === 'answer' || block.id === 'solution') answerParts.push(trimmed);
    else rubricParts.push(trimmed);
  }
  return compact({
    answer: answerParts.join('\n').trim().slice(0, 4000) || undefined,
    rubric: rubricParts.join('\n').trim().slice(0, 8000) || undefined,
  });
}

export function formatQuestionPromptWithSharedMaterials(
  question: { readonly prompt: string; readonly sharedMaterials?: readonly JsonObject[] | undefined },
): string {
  const sections: string[] = [];
  for (const entry of question.sharedMaterials ?? []) {
    const title = typeof entry.title === 'string' && entry.title.trim() ? entry.title.trim() : '';
    const pieces = Array.isArray(entry.pieces)
      ? entry.pieces.map(p => (isPlainObject(p) && typeof p.text === 'string' ? p.text.trim() : '')).filter(Boolean)
      : [];
    if (pieces.length) sections.push(title ? `【共用材料：${title}】\n${pieces.join('\n')}` : `【共用材料】\n${pieces.join('\n')}`);
  }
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
      const shared = question.sharedMaterials?.length ? { sharedMaterials: question.sharedMaterials } : {};
      if (solution.rubric) {
        const rubric = solution.answer ? `参考答案：${solution.answer}\n评分要点：${solution.rubric}` : solution.rubric;
        return { kind: 'rubric', prompt: question.prompt, rubric: rubric.slice(0, 8000), ...(solution.answer ? { explanation: solution.answer } : {}), ...shared, sourceQuestionRef: ref };
      }
      return { kind: 'exact', prompt: question.prompt, answers: [solution.answer!], ...shared, sourceQuestionRef: ref };
    }),
  };
}

export function assetWorkspaceDisplay(value: unknown): AssetWorkspaceDisplay {
  const asset = parseAsset(value);
  if (asset.kind === 'question') {
    const prompt = questionPrompt(asset);
    const { answer, rubric } = questionSolutionFields(asset);
    const text = cleanDisplayText([prompt, answer ? `参考答案\n${answer}` : '', rubric ? `评分要点\n${rubric}` : ''].filter(Boolean).join('\n\n'));
    return { title: asset.title, kind: 'question', text, excerpt: compactExcerpt(prompt || asset.title), question: { prompt, ...(answer ? { answer } : {}), ...(rubric ? { rubric } : {}) } };
  }
  const tags = 'tags' in asset && asset.tags ? { tags: asset.tags } : {};
  if (asset.kind === 'discipline') {
    const ctx = asset.discipline_context;
    const text = cleanDisplayText([
      ctx?.learningScope ? `学习范围：${ctx.learningScope}` : '', ctx?.mastery ? `掌握标准：${ctx.mastery}` : '',
      ctx?.assessment?.length ? `评估方式：${ctx.assessment.join('；')}` : '', ctx?.boundaries?.length ? `教学边界：${ctx.boundaries.join('；')}` : '',
      renderAssetBlocks(asset.blocks),
    ].filter(Boolean).join('\n\n') || asset.title);
    return { title: asset.title, kind: 'discipline', text, excerpt: compactExcerpt(text), ...tags };
  }
  if (asset.kind === 'concept' || asset.kind === 'method' || asset.kind === 'archetype') {
    const body = renderAssetBlocks(asset.blocks);
    const text = cleanDisplayText([body, asset.aliases.length ? `别名：${asset.aliases.join('、')}` : ''].filter(Boolean).join('\n\n') || asset.title);
    return { title: asset.title, kind: asset.kind, text, excerpt: compactExcerpt(body || text), ...tags };
  }
  const body = cleanDisplayText(renderAssetBlocks(asset.blocks) || asset.title);
  return { title: asset.title, ...(asset.kind === 'textbook' ? { kind: 'page' } : {}), text: body, excerpt: compactExcerpt(body), ...tags };
}
