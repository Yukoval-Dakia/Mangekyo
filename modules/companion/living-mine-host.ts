import { stableId } from '@mangekyo/kernel';
import type { Json, ReadTransaction } from '@mangekyo/kernel';

/** Foreground teaching/class sessions occupy pending/ready/waiting work rows under teaching slots or activity derivers. */
export async function scanForegroundActive(tx: ReadTransaction): Promise<boolean> {
  const { rows } = await tx.query(
    `SELECT 1 FROM work WHERE learner_id=$1 AND state IN ('pending','ready','waiting')
       AND (slot_type IN ('activity.teachingFeedback','activity.studyFeedback') OR deriver LIKE 'activity/%') LIMIT 1`,
    [tx.learner]);
  return rows.length > 0;
}

/** Query all active sticky-protected fact ids for the current learner. */
export async function scanStickyFactIds(tx: ReadTransaction): Promise<Set<string>> {
  const { rows } = await tx.query<{ id: string }>(
    'SELECT id FROM facts WHERE learner_id=$1 AND sticky=TRUE AND retracted_rev IS NULL',
    [tx.learner]);
  return new Set(rows.map(row => row.id));
}

export type MaintenanceCompressionCandidate = {
  readonly candidateKey: string; readonly targetKind: 'chapter' | 'concept'; readonly targetId: string;
  readonly targetTitle: string; readonly noteCount: number; readonly noteIds: readonly string[];
  readonly noteSummaries: readonly string[]; readonly recommendedArtifact: 'emergency_card' | 'decision_tree';
  readonly hasUserAuthoredPage: boolean; readonly sticky: boolean;
};
type FlowSnapshotFact = {
  readonly ref: { readonly id: string; readonly rev: number };
  readonly type: string; readonly value: unknown; readonly purpose: readonly string[];
  readonly sticky?: boolean;
};

/** Gather compression candidates from an authorized flow snapshot with real sticky fact ids. */
export function gatherCompressionCandidates(
  snapshots: ReadonlyMap<string, FlowSnapshotFact>, purpose: string,
  stickyIds: ReadonlySet<string> = new Set(), minNotes = 3,
): MaintenanceCompressionCandidate[] {
  const notesByTarget = new Map<string, {
    targetKind: 'chapter' | 'concept'; targetId: string; notes: { id: string; summary: string; sticky: boolean }[];
  }>();
  for (const fact of snapshots.values()) {
    if (fact.type !== 'activity.organizerNote' || !fact.purpose.includes(purpose) && !fact.purpose.includes('all')) continue;
    const data = fact.value as Record<string, unknown>;
    const source = data.source as { id?: string } | null | undefined;
    if (!source?.id) continue;
    const target = snapshots.get(source.id);
    const targetKind: 'chapter' | 'concept' = target?.type === 'content.textbookPage' ? 'chapter' : 'concept';
    const key = `${targetKind}:${source.id}`;
    let group = notesByTarget.get(key);
    if (!group) notesByTarget.set(key, group = { targetKind, targetId: source.id, notes: [] });
    group.notes.push({
      id: fact.ref.id,
      summary: String(data.markdown ?? data.title ?? fact.ref.id).slice(0, 240),
      sticky: stickyIds.has(fact.ref.id) || fact.sticky === true,
    });
  }
  const candidates: MaintenanceCompressionCandidate[] = [];
  for (const [candidateKey, group] of notesByTarget) {
    if (group.notes.length < minNotes) continue;
    const sorted = [...group.notes].sort((l, r) => l.id < r.id ? -1 : l.id > r.id ? 1 : 0);
    const target = snapshots.get(group.targetId);
    const targetData = (target?.value ?? {}) as Record<string, unknown>;
    const tags = Array.isArray(targetData.tags) ? targetData.tags : [];
    const hasUserAuthoredPage = group.targetKind === 'chapter' && target?.type === 'content.textbookPage' &&
      !tags.includes('studio:companion-generated');
    candidates.push({
      candidateKey, targetKind: group.targetKind, targetId: group.targetId,
      targetTitle: String(targetData.title ?? group.targetId), noteCount: sorted.length,
      noteIds: sorted.map(note => note.id), noteSummaries: sorted.map(note => note.summary),
      recommendedArtifact: group.targetKind === 'concept' && sorted.length >= 5 ? 'decision_tree' : 'emergency_card',
      hasUserAuthoredPage: hasUserAuthoredPage === true,
      sticky: stickyIds.has(group.targetId) || target?.sticky === true || sorted.some(note => note.sticky),
    });
  }
  candidates.sort((l, r) => r.noteCount - l.noteCount || (l.candidateKey < r.candidateKey ? -1 : 1));
  return candidates;
}

export type ReinterpretationEvidence = {
  readonly pattern: { readonly id: string; readonly label: string; readonly errorStage: string; readonly errorStageLabel: string };
  readonly attempts: readonly { readonly attemptId: string; readonly questionId?: string; readonly verdict?: string; readonly errorStage?: string; readonly sticky?: boolean; readonly lockedStickySlots?: readonly string[] }[];
};
export function gatherReinterpretationEvidence(
  snapshots: ReadonlyMap<string, FlowSnapshotFact>, purpose: string,
  stickyIds: ReadonlySet<string> = new Set(), minAttempts = 3,
): ReinterpretationEvidence | null {
  const byStage = new Map<string, { attemptId: string; questionId?: string; verdict?: string; errorStage?: string }[]>();
  for (const fact of snapshots.values()) {
    if (fact.type !== 'activity.workbookAttempt' || !fact.purpose.includes(purpose) && !fact.purpose.includes('all')) continue;
    if (stickyIds.has(fact.ref.id) || fact.sticky === true) continue;
    const data = fact.value as Record<string, unknown>;
    const rawFeedback = data.feedback;
    const feedbackItems = Array.isArray(rawFeedback) ? rawFeedback as Record<string, unknown>[]
      : rawFeedback && typeof rawFeedback === 'object' ? [rawFeedback as Record<string, unknown>] : [];
    const wrong = feedbackItems.find(item => item?.result === 'incorrect');
    if (!wrong) continue;
    const stage = typeof wrong.errorStage === 'string' && wrong.errorStage.trim() ? wrong.errorStage : 'unknown';
    let list = byStage.get(stage);
    if (!list) byStage.set(stage, list = []);
    if (list.length >= 12) continue;
    const paper = data.paper as Record<string, unknown> | undefined;
    const firstQuestion = Array.isArray(paper?.questions) ? paper?.questions[0] as Record<string, unknown> | undefined : undefined;
    list.push({
      attemptId: fact.ref.id,
      ...(typeof firstQuestion?.sourceQuestionRef === 'object' && firstQuestion.sourceQuestionRef !== null
        && typeof (firstQuestion.sourceQuestionRef as { id?: unknown }).id === 'string'
        ? { questionId: (firstQuestion.sourceQuestionRef as { id: string }).id } : {}),
      verdict: 'incorrect', errorStage: stage,
    });
  }
  const [stage, attempts] = [...byStage.entries()].filter(([, list]) => list.length >= minAttempts)
    .sort((l, r) => r[1].length - l[1].length || (l[0] < r[0] ? -1 : 1))[0] ?? [];
  if (!stage || !attempts) return null;
  return {
    pattern: { id: `error-stage:${stage}`, label: `高频错因阶段：${stage}`, errorStage: stage, errorStageLabel: stage },
    attempts: attempts.map(attempt => ({ ...attempt, errorStage: stage })),
  };
}

export function compressionCandidateAllowed(candidate: MaintenanceCompressionCandidate): boolean {
  return !candidate.sticky && !candidate.hasUserAuthoredPage;
}

export type LivingMineMaintenanceAddons = {
  readonly compressedEmergencyCards: number;
  readonly reinterpretedAttempts: number;
  readonly liveOverlayProposals: readonly Record<string, unknown>[];
};
type CompressLike = (input: MaintenanceCompressionCandidate, options: { readonly requestId: string }) => Promise<{
  readonly draft: unknown; readonly undo_token?: string; readonly usage?: unknown;
}>;
type ReinterpretLike = (input: ReinterpretationEvidence, options: { readonly requestId: string }) => Promise<{
  readonly proposals: readonly {
    readonly targetLayer: string; readonly mutatesFrozenAttempt: boolean; readonly preservesSticky: boolean;
  }[];
}>;
type PricedInvoke = (step: string, input: Json, invoke: (providerEffectId: string) => Promise<Json>)
  => Promise<{ readonly outcome: string; readonly value?: Json } | undefined>;

export async function runLivingMineMaintenanceAddons(input: {
  readonly snapshots: ReadonlyMap<string, FlowSnapshotFact>;
  readonly stickyIds: ReadonlySet<string>;
  readonly purpose: string;
  readonly teachingIds: ReadonlySet<string>;
  readonly witnesses: (ids: Iterable<string>) => readonly Record<string, unknown>[];
  readonly executeCommand: (key: string, type: string, commandInput: Json) => Promise<{ readonly state: string }>;
  readonly modelCall: PricedInvoke;
  readonly compress?: CompressLike | undefined;
  readonly reinterpret?: ReinterpretLike | undefined;
  readonly nowMs: number;
  readonly compressionPurpose: 'storage' | 'teaching';
  readonly buildCommands: (options: {
    readonly requestId: string; readonly context: Record<string, unknown>; readonly draft: unknown;
    readonly purpose: 'storage' | 'teaching';
  }) => Promise<{ readonly commands: readonly { readonly key: string; readonly type: string; readonly input: Json }[] }>;
}): Promise<LivingMineMaintenanceAddons> {
  let compressedEmergencyCards = 0, reinterpretedAttempts = 0;
  const liveOverlayProposals: Record<string, unknown>[] = [];
  const candidates = gatherCompressionCandidates(input.snapshots, input.purpose, input.stickyIds)
    .filter(compressionCandidateAllowed).slice(0, 1);
  if (input.compress) {
    for (const candidate of candidates) {
      try {
        const key = stableId('knowledge-maintenance-compress', candidate.candidateKey, ...candidate.noteIds);
        const effect = await input.modelCall(`compress:${key}`, { candidate: candidate.candidateKey },
          providerEffectId => input.compress!(candidate, { requestId: providerEffectId }) as Promise<Json>);
        if (effect?.outcome !== 'ok') continue;
        const card = effect.value as { draft: unknown };
        const witnesses = input.witnesses([...candidate.noteIds, candidate.targetId]);
        if (!witnesses.length) continue;
        const built = await input.buildCommands({
          requestId: key,
          context: {
            hasSufficientBasis: true, topic: candidate.targetTitle, witnesses: witnesses as never,
            ...(candidate.targetKind === 'concept' ? { conceptId: candidate.targetId } : {}),
          },
          draft: card.draft as never, purpose: input.compressionPurpose,
        });
        for (const cmd of built.commands) {
          const result = await input.executeCommand(stableId(key, cmd.key), cmd.type, cmd.input as Json);
          if (cmd.type === 'content.createTextbookPage' && result.state === 'done') compressedEmergencyCards += 1;
        }
      } catch { /* Single-card compression failure skips safely: companion pages are append-only drafts. */ }
    }
  }
  const evidence = gatherReinterpretationEvidence(input.snapshots, input.purpose, input.stickyIds);
  if (evidence && input.reinterpret) {
    try {
      const key = stableId('knowledge-maintenance-reinterpret', evidence.pattern.id, ...evidence.attempts.map(a => a.attemptId).sort());
      const effect = await input.modelCall(`reinterpret:${key}`, { pattern: evidence.pattern.id },
        providerEffectId => input.reinterpret!(evidence, { requestId: providerEffectId }) as Promise<Json>);
      if (effect?.outcome === 'ok') {
        const retro = effect.value as { proposals: readonly Record<string, unknown>[] };
        for (const proposal of retro.proposals) {
          if (proposal.targetLayer !== 'live_overlay' || proposal.mutatesFrozenAttempt !== false
            || proposal.preservesSticky !== true) continue;
          reinterpretedAttempts += 1;
          liveOverlayProposals.push(proposal);
        }
      }
    } catch { /* Retroactive reinterpretation failure skips safely: frozen attempts are never touched. */ }
  }
  return { compressedEmergencyCards, reinterpretedAttempts, liveOverlayProposals };
}
