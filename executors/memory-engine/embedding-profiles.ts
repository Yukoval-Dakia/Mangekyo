import type { EmbeddingProfileName, RecallScene } from '@mangekyo/contracts/recall';

// The active embedding configuration supplies the model and dimensions for each instruction.
export const EMBEDDING_PROFILES: Readonly<Record<EmbeddingProfileName, string>> = {
  tutoring: 'Given a learner tutoring/memory query, retrieve relevant misconceptions, rules, verified playbooks, and prior study evidence.',
  dedup: 'Given a candidate learner memory statement, retrieve existing memories that assert the same or contradicting fact.',
  dialectic: 'Given a diagnostic question about a learner, retrieve supporting and contradicting evidence, reasoning chains, and verified playbooks.',
};

/** The only scene → profile selection point (ADR-0024 D2). Organizer scenes use the tutoring profile. */
export function profileForScene(scene: RecallScene): EmbeddingProfileName {
  if (scene === 'dedup') return 'dedup';
  if (scene === 'dialectic') return 'dialectic';
  return 'tutoring';
}
