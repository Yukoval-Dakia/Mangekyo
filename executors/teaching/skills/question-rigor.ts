import { cleanBody, isRecord } from '@mangekyo/executor-agent-platform';
import { validateMkxSource, type MkxNode } from '@mangekyo/presentation-runtime';
import { teachingSkillSections } from '../skill-content.ts';

const instructions = teachingSkillSections('question-author-skill');
export const rigorRules = instructions('rigor');
export const rigorSelfCheck = [rigorRules, instructions('self-check')].join('\n');

export type QuestionDiscipline = {
  readonly calculatorAllowed?: boolean;
  readonly boundaries?: readonly string[];
  readonly assessment?: readonly string[];
};

// Only text that will actually reach the learner can supply a missing stem.
export function questionPromptWithMaterials(item: Record<string, unknown>, limit = 8_000, batch?: Record<string, unknown>): string {
  const prompt = cleanBody(item.prompt, limit + 1);
  if (!prompt) return '';
  const shared = item.sharedMaterials ?? batch?.sharedMaterials;
  const materials = Array.isArray(shared) ? shared : [];
  const pieces = materials.flatMap(material => {
    if (!isRecord(material)) return [material];
    return Array.isArray(material.pieces) ? material.pieces : [material];
  });
  const stems = [item.sharedStem ?? batch?.sharedStem, ...pieces]
    .map(piece => cleanBody(isRecord(piece) ? piece.text : piece, limit + 1));
  const combined = [...new Set(stems.filter(text => text && !prompt.startsWith(text))), prompt].join('\n');
  return combined.length <= limit ? combined : '';
}

const partLabel = /^\s*(?:[A-Z](?:\s+|[.、．])|[（(]\d+[)）]|\d+[.、．](?!\d)|[①-⑳])\s*/u;
const diagramNodeKinds = new Set(['scene', 'curve', 'plot', 'graph', 'micro_canvas']);
const normalizeQuoteSpace = (text: string) => text.replace(/\p{Cc}|\p{Cf}/gu, ' ').replace(/\s+/gu, ' ').trim();

export type PromptReferent = {
  readonly reference: string;
  readonly antecedent: string | null;
  readonly suppliedByDiagram?: boolean;
};

export type PromptCompleteness = {
  readonly answerable: boolean;
  readonly requiresDiagram: boolean;
  readonly sharedStemQuotes?: readonly string[];
  readonly referents: readonly PromptReferent[];
};

export function hasNonEmptyPromptBody(prompt: string): boolean {
  return prompt.replace(partLabel, '').trim().length > 0;
}

function hasMkxDiagramElement(nodes: readonly MkxNode[]): boolean {
  return nodes.some(node =>
    node.kind === 'element' && (node.tag === 'Stage' || node.tag === 'Sim' || hasMkxDiagramElement(node.children)));
}

export function hasQuestionDiagram(
  interaction: unknown,
  verifiedAssetIds?: ReadonlySet<string>,
): boolean {
  if (!isRecord(interaction)) return false;
  if (typeof interaction.source === 'string' && (interaction.kind === undefined || interaction.kind === 'mkx')) {
    const checked = validateMkxSource(interaction.source, { mode: 'assessment' });
    return checked.ok && Boolean(checked.doc?.complete) && hasMkxDiagramElement(checked.doc!.children);
  }
  const hasVisualNode = (nodes: unknown) => Array.isArray(nodes) && nodes.some(node =>
    isRecord(node) && (
      (typeof node.kind === 'string' && diagramNodeKinds.has(node.kind)) ||
      (node.kind === 'asset' && node.media === 'image' && typeof node.assetId === 'string' &&
        Boolean(verifiedAssetIds?.has(node.assetId)))
    ));
  if (hasVisualNode(interaction.nodes)) return true;
  const sections = Array.isArray(interaction.sections) ? interaction.sections : [];
  return sections.some(section => isRecord(section) && hasVisualNode(section.nodes));
}

function hasQuotedText(normalizedPrompt: string, quote: unknown): boolean {
  if (typeof quote !== 'string') return false;
  const normalized = normalizeQuoteSpace(quote);
  return normalized !== '' && normalizedPrompt.includes(normalized);
}

function hasDisjointAntecedent(normalizedPrompt: string, rawReference: string, rawAntecedent: string): boolean {
  const reference = normalizeQuoteSpace(rawReference);
  const antecedent = normalizeQuoteSpace(rawAntecedent);
  if (!reference || !antecedent || reference.includes(antecedent)) return false;
  let refAt = normalizedPrompt.indexOf(reference);
  while (refAt >= 0) {
    if (normalizedPrompt.slice(0, refAt).includes(antecedent) ||
        normalizedPrompt.slice(refAt + reference.length).includes(antecedent)) {
      return true;
    }
    refAt = normalizedPrompt.indexOf(reference, refAt + 1);
  }
  return false;
}

export function promptCompletenessIssue(
  raw: unknown,
  prompt: string,
  interaction?: unknown,
  verifiedAssetIds?: ReadonlySet<string>,
): string | undefined {
  if (!hasNonEmptyPromptBody(prompt)) return 'missing_shared_stem';
  if (!isRecord(raw)) return 'missing_completeness';
  if (typeof raw.answerable !== 'boolean') return 'invalid_completeness';
  if (!raw.answerable) return 'not_answerable';
  if (typeof raw.requiresDiagram !== 'boolean') return 'invalid_diagram_dependency';
  const diagram = hasQuestionDiagram(interaction, verifiedAssetIds);
  if (raw.requiresDiagram && !diagram) return 'missing_diagram';
  const normalizedPrompt = normalizeQuoteSpace(prompt);
  if (raw.sharedStemQuotes !== undefined) {
    if (!Array.isArray(raw.sharedStemQuotes) || !raw.sharedStemQuotes.every(
      quote => hasQuotedText(normalizedPrompt, quote),
    )) return 'missing_shared_stem';
  }
  if (raw.referents !== undefined && !Array.isArray(raw.referents)) return 'invalid_referents';
  for (const entry of (raw.referents as unknown[] | undefined) ?? []) {
    if (!isRecord(entry) || !hasQuotedText(normalizedPrompt, entry.reference)) return 'invalid_referent';
    if (entry.suppliedByDiagram !== undefined && typeof entry.suppliedByDiagram !== 'boolean') {
      return 'invalid_referent';
    }
    if (entry.antecedent === null) {
      if (entry.suppliedByDiagram === true && diagram) continue;
      return 'missing_antecedent';
    }
    if (typeof entry.antecedent !== 'string' ||
        !hasDisjointAntecedent(normalizedPrompt, entry.reference as string, entry.antecedent)) {
      return 'missing_antecedent';
    }
  }
  return;
}

export function parsePromptCompleteness(
  raw: unknown,
  prompt: string,
  interaction?: unknown,
  verifiedAssetIds?: ReadonlySet<string>,
): PromptCompleteness | undefined {
  if (promptCompletenessIssue(raw, prompt, interaction, verifiedAssetIds)) return undefined;
  const record = raw as Record<string, unknown>;
  const rawReferents = (record.referents as readonly Record<string, unknown>[] | undefined) ?? [];
  const referents = rawReferents.map(entry => ({
    reference: entry.reference as string,
    antecedent: entry.antecedent as string | null,
    ...(typeof entry.suppliedByDiagram === 'boolean' ? { suppliedByDiagram: entry.suppliedByDiagram } : {}),
  }));
  return {
    answerable: true,
    requiresDiagram: record.requiresDiagram as boolean,
    ...(Array.isArray(record.sharedStemQuotes) ? { sharedStemQuotes: [...(record.sharedStemQuotes as string[])] } : {}),
    referents,
  };
}

export function isSelfContainedPrompt(
  prompt: string,
  interaction?: unknown,
  completeness?: unknown,
  verifiedAssetIds?: ReadonlySet<string>,
): boolean {
  return !promptCompletenessIssue(completeness, prompt, interaction, verifiedAssetIds);
}

// The model identifies required givens and completeness. Only verbatim evidence surviving sanitization counts.
export function rigorIssue(
  raw: unknown,
  prompt: string,
  calculatorAllowed?: boolean,
  interaction?: unknown,
  verifiedAssetIds?: ReadonlySet<string>,
): string | undefined {
  if (!hasNonEmptyPromptBody(prompt)) return 'missing_shared_stem';
  if (!isRecord(raw)) return 'missing_rigor';
  const issue = promptCompletenessIssue(raw.completeness, prompt, interaction, verifiedAssetIds);
  if (issue) return issue;
  const { experiment, decimal, premises } = raw;
  if (experiment !== null && experiment !== 'exploration') {
    if (!isRecord(experiment) || experiment.kind !== 'verification') return 'invalid_experiment';
    if (experiment.variables !== 1) return 'verification_requires_one_variable';
    if (experiment.conclusions !== 1) return 'verification_requires_one_conclusion';
    if (experiment.countercase !== false) return 'verification_countercase_must_be_false';
  }
  const normalizedPrompt = normalizeQuoteSpace(prompt);
  const given = (quote: unknown) => hasQuotedText(normalizedPrompt, quote);
  if (!Array.isArray(premises) || !premises.every(given)) return 'premises_require_verbatim_quotes';
  if (decimal === null) return;
  if (!isRecord(decimal) || typeof decimal.calculatorAllowed !== 'boolean' || !Array.isArray(decimal.constants)) {
    return 'decimal_requires_calculatorAllowed_and_constants';
  }
  if (calculatorAllowed !== false && decimal.calculatorAllowed) return;
  if (!decimal.constants.length || !decimal.constants.every(given)) return 'constants_require_verbatim_quotes';
  return;
}

export function passesRigorCheck(
  raw: unknown,
  prompt: string,
  calculatorAllowed?: boolean,
  interaction?: unknown,
  verifiedAssetIds?: ReadonlySet<string>,
): boolean {
  return !rigorIssue(raw, prompt, calculatorAllowed, interaction, verifiedAssetIds);
}
