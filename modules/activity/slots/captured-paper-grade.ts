import { defineSlot } from '@mangekyo/kernel';

export default defineSlot({
  type: 'activity.capturedPaperGrade', key: (input: { documentId: string }) => input.documentId,
  triggers: [{ kind: 'fact', factType: 'activity.intakeDocument' }, { kind: 'fact', factType: 'content.intakeAnswerReference' }],
  policy: 'lazy',
});
