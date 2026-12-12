import { api } from './api';
import type { IntakeMetadata } from './intake';

export type AnswerEdit = {
  readonly draftId: string; readonly partId?: string; readonly expectedRev: number;
  readonly text: string | null; readonly requestId: string;
};

export type AnswerProposal = {
  readonly materialId: string; readonly number: string; readonly title: string; readonly original: string;
  readonly edit: AnswerEdit & { text: string; companionBasis: { materialEpoch: string; intakeEpoch: string } };
};
export type AnswerPreview = { kind: 'intake-correction' } & ({ proposal: AnswerProposal } | { message: string });

export const saveOriginalAnswer = (materialId: string, edit: AnswerEdit) =>
  api<IntakeMetadata>(`/materials/${encodeURIComponent(materialId)}/correction`, { method: 'POST', body: edit });
