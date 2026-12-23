import { projectArtifactMountTrace } from './artifact-trace.ts';

export type TeachingFeedback = {
  classroomPlan?: string[]; studyKit?: unknown; trace?: string[]; completion?: 'receipts_only';
  repliedAtMs?: number;
  standingDirectiveDraft?: import('./learning-tools.ts').StandingDirectiveDraft;
  reflection?: import('./learning-tools.ts').ReflectionOffer;
  motif?: import('./learning-tools.ts').MotifReport;
  feynman?: import('./learning-tools.ts').FeynmanTurnMeta;
  epistemicOutcome?: 'skipped_probe' | 'confirmed' | 'stuck';
  contextCompaction?: import('./turn-context.ts').SessionCompactionCheckpoint;
  action: string; rationale: string; message: string; model: string; reasoningEffort?: string;
  evidenceIds: readonly string[]; reportedModel?: string; reads: readonly { id: string; title: string; text: string }[];
};

export const unconfirmedReplyMessage = '暂时无法核对本轮依据，旧回复已隐藏。';
export const unavailableReplyMessage = '本轮已完成，依据已变更，旧回复已隐藏。';

export const unavailableReply = (model: string, unconfirmed = false): TeachingFeedback => ({
  action: 'reply_unavailable', model, rationale: '',
  message: unconfirmed ? unconfirmedReplyMessage : unavailableReplyMessage, reads: [], evidenceIds: [],
});

export function projectTeachingFeedback<T extends TeachingFeedback>(
  {
    studyKit: _kit, classroomPlan: _plan, repliedAtMs: _time, epistemicOutcome: _outcome,
    reflection: _offer, contextCompaction: _compaction, trace, ...feedback
  }: T,
) {
  return { ...feedback, ...(trace && { trace: trace.map(projectArtifactMountTrace) }) };
}
