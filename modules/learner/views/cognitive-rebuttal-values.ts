export const cognitiveRebuttalType = 'learner.cognitiveRebuttal';
export const declareCognitiveRebuttalCommand = 'learner.declareCognitiveRebuttal';
export const cognitiveRebuttalStoragePurpose = 'storage';
export const COGNITIVE_REBUTTAL_KINDS = ['lucky_guess', 'execution_slip', 'feel_shaky', 'feel_solid_verify'] as const;
export type CognitiveRebuttalKind = (typeof COGNITIVE_REBUTTAL_KINDS)[number];
export type CognitiveRebuttal = {
  readonly kind: CognitiveRebuttalKind; readonly conceptId: string;
  readonly targetSubmissionId?: string; readonly note?: string; readonly declaredAt: string;
};
export type CognitiveRebuttalRecord = { readonly id: string; readonly rev: number; readonly data: CognitiveRebuttal };

export const cognitiveRebuttalSignal = (kind: CognitiveRebuttalKind, rebuttalId: string, conceptId?: string) =>
  conceptId ? `rebuttal:${kind}:${rebuttalId}:${conceptId}` : `rebuttal:${kind}:${rebuttalId}`;
