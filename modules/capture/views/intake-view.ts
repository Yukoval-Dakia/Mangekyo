import {
  canRetryVisionExtraction, intakeResearchPurpose, materialTextLimit, retryableVisionPages,
  type IntakeDocument, type IntakeExtraction, type IntakeExtractionStage,
  type IntakePageExtraction, type IntakePageOriginal, type IntakeRequestedExtraction,
} from './intake-document.ts';
import { visionOcrSupports, type StructuredPaperDrafts } from '../vision-paper-ocr.ts';

export type IntakeMetadata = {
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

export function projectIntakeMetadata(
  document: IntakeDocument, material: { title: string; text: string }, revision: number, purpose: readonly string[],
): IntakeMetadata {
  const { extraction, original } = document;
  const fullText = extraction.status === 'failed' || extraction.status === 'pending' ? null : extraction.text;
  const intakeStatus: IntakeExtractionStage = extraction.status === 'pending' ? extraction.stage ?? 'queued'
    : extraction.status === 'failed' ? 'failed'
    : extraction.method === 'vision_fallback' || extraction.stage === 'fallback' ? 'fallback' : 'ready';
  const canShareResearch = document.purposePreset === 'learning' || (extraction.status === 'corrected' && extraction.method === 'learner');
  return {
    id: document.materialId,
    ...(document.purposePreset ? { purposePreset: document.purposePreset } : {}),
    title: material.title,
    ...(document.learnerNote === undefined ? {} : { learnerNote: document.learnerNote }),
    text: material.text, characterCount: extraction.characterCount,
    truncated: extraction.truncated || (fullText !== null && fullText.length > materialTextLimit),
    fullText, revision, extraction, intakeStatus, original,
    ...(document.requestedExtraction ? { requestedExtraction: document.requestedExtraction } : {}),
    ...(extraction.drafts ? { drafts: extraction.drafts } : {}),
    ...(document.originals ? { originals: document.originals } : {}),
    pageCount: extraction.pages ?? document.originals?.length ?? (visionOcrSupports(original.mediaType) ? 1 : null),
    ...(extraction.pageExtractions ? { pageExtractions: extraction.pageExtractions } : {}),
    retryableVisionPages: retryableVisionPages(document),
    corrected: extraction.status === 'corrected',
    canRetryVision: canRetryVisionExtraction(document),
    ...(canShareResearch ? { backgroundResearch: purpose.includes('all') ? 'all' : purpose.includes(intakeResearchPurpose) ? 'allowed' : 'private' } : {}),
  };
}
