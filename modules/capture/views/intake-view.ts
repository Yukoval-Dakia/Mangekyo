import {
  intakeResearchPurpose, isSealedIntake, materialTextLimit, needsIntakeVision, retryableVisionPages,
  type IntakeDocument, type IntakeExtraction, type IntakeExtractionStage,
  type IntakePageExtraction, type IntakePageOriginal, type IntakeRequestedExtraction,
} from './intake-document.ts';
import { compact } from './parse.ts';
import { boardAnnotations, boardText, visionOcrSupports, type StructuredPaperDrafts } from './vision-paper-ocr.ts';

export type IntakeMetadata = {
  readonly examReturn?: true;
  readonly materialRev?: number; readonly needsVision?: boolean;
  readonly id: string; readonly purposePreset?: IntakeDocument['purposePreset']; readonly title: string;
  readonly learnerNote?: string; readonly text: string; readonly characterCount: number;
  readonly truncated: boolean; readonly fullText: string | null; readonly extraction: IntakeExtraction;
  readonly requestedExtraction?: IntakeRequestedExtraction; readonly intakeStatus: IntakeExtractionStage;
  readonly drafts?: StructuredPaperDrafts;
  readonly original: { readonly name: string; readonly mediaType: string; readonly size: number; readonly sha256: string };
  readonly originals?: readonly IntakePageOriginal[]; readonly pageCount: number | null;
  readonly pageExtractions?: readonly IntakePageExtraction[]; readonly retryableVisionPages: readonly number[];
  readonly corrected: boolean; readonly canRetryVision: boolean;
  readonly backgroundResearch?: 'allowed' | 'private' | 'all'; readonly revision: number;
};

// 旧版视觉识别已把备注写入 Markdown。只清理展示副本，保留原件、学习者更正和本地转写。
function visibleBoardFields(source: IntakeExtraction | IntakePageExtraction) {
  return { text: boardText(source.text) ?? '', ...boardAnnotations(source) };
}

function visibleExtraction(source: IntakeExtraction, preview: string) {
  if (source.artifactKind !== 'board_or_notes' || source.method !== 'vision_llm') return { extraction: source, text: preview };
  const fields = visibleBoardFields(source);
  const pageExtractions = source.pageExtractions?.map(page => page.method === 'vision_llm' && page.artifactKind === 'board_or_notes'
    ? { ...page, ...visibleBoardFields(page) } : page);
  const extraction = compact({ ...source, ...fields, characterCount: fields.text.length, pageExtractions });
  return { extraction, text: boardText(preview) ?? '' };
}

export function projectIntakeMetadata(
  document: IntakeDocument, material: { title: string; text: string }, revision: number, purpose: readonly string[],
): IntakeMetadata {
  const { original } = document;
  const { extraction, text } = visibleExtraction(document.extraction, material.text);
  const retryable = retryableVisionPages(document);
  const fullText = extraction.status === 'failed' || extraction.status === 'pending' ? null : extraction.text;
  const retained = document.purposePreset === 'save_only' && extraction.method === 'learner' && extraction.status === 'failed';
  const intakeStatus: IntakeExtractionStage = retained ? 'ready'
    : extraction.status === 'pending' ? extraction.stage ?? 'queued'
    : extraction.status === 'failed' ? 'failed'
    : extraction.method === 'vision_fallback' || extraction.stage === 'fallback' ? 'fallback' : 'ready';
  const canShareResearch = document.purposePreset === 'learning' ||
    (extraction.status === 'corrected' && extraction.method === 'learner' &&
      (!isSealedIntake(document.title) || purpose.includes(intakeResearchPurpose)));
  return compact({
    id: document.materialId, purposePreset: document.purposePreset, title: material.title, examReturn: document.examReturn,
    needsVision: needsIntakeVision(document), learnerNote: document.learnerNote, text, characterCount: extraction.characterCount,
    truncated: extraction.truncated || (fullText !== null && fullText.length > materialTextLimit),
    fullText, revision, extraction, intakeStatus, original, requestedExtraction: document.requestedExtraction,
    drafts: extraction.drafts, originals: document.originals,
    pageCount: extraction.pages ?? document.originals?.length ?? (visionOcrSupports(original.mediaType) ? 1 : null),
    pageExtractions: extraction.pageExtractions, retryableVisionPages: retryable,
    corrected: extraction.status === 'corrected', canRetryVision: retryable.length > 0,
    backgroundResearch: canShareResearch
      ? (purpose.includes('all') ? 'all' : purpose.includes(intakeResearchPurpose) ? 'allowed' : 'private') as 'allowed' | 'private' | 'all'
      : undefined,
  });
}
