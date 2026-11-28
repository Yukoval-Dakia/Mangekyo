/**
 * A1 / N7.1: Read-only 5-second Pre-Exam Personal Minefield Compressed View & In-Place Anchor Cloze.
 *
 * Iron laws:
 * - Strictly read-only projection (`readOnly: true`, `writesObserved: false`): viewing or toggling
 *   the compressed minefield NEVER writes `observed` mastery.
 * - Filters all personal mistakes and thought-pins through `requiredPurpose` and `revokedIds`.
 * - Manual toggle only (never auto-switches viewing mode).
 */

export type MinefieldMistakeInput = {
  readonly id: string;
  readonly conceptId: string;
  readonly errorStage?: string | null;
  readonly summary: string;
  readonly occurredAt: string;
  readonly purpose?: readonly string[];
  readonly revoked?: boolean;
};

export type MinefieldThoughtPinInput = {
  readonly id: string;
  readonly conceptId: string;
  readonly quote: string;
  readonly confusionNote: string;
  readonly createdAt: string;
  readonly purpose?: readonly string[];
  readonly revoked?: boolean;
};

export type MinefieldAnchorInput = {
  readonly anchorId: string;
  readonly prompt: string;
  readonly canonicalAnswer: string;
  readonly acceptedVariants?: readonly string[];
};

export type ExamMinefieldInput = {
  readonly conceptId: string;
  readonly title: string;
  readonly signature: string;
  readonly invariants: readonly string[];
  readonly mistakes: readonly MinefieldMistakeInput[];
  readonly thoughtPins: readonly MinefieldThoughtPinInput[];
  readonly anchors?: readonly MinefieldAnchorInput[];
  readonly requiredPurpose?: string;
  readonly revokedIds?: ReadonlySet<string>;
  readonly maxPitfalls?: number;
};

export type MinefieldPitfallEntry = {
  readonly sourceId: string;
  readonly sourceKind: 'mistake' | 'thought_pin';
  readonly label: string;
  readonly detail: string;
  readonly timestamp: string;
};

export type ExamMinefieldCardView = {
  readonly conceptId: string;
  readonly title: string;
  readonly signature: string;
  readonly invariants: readonly string[];
  readonly pitfalls: readonly MinefieldPitfallEntry[];
  readonly excludedRevokedCount: number;
  readonly anchorCount: number;
  readonly readOnly: true;
  readonly writesObserved: false;
  readonly toggleMode: 'manual_only';
};

export type ClozeAnchorCheckResult = {
  readonly anchorId: string;
  readonly matched: boolean;
  readonly normalizedSubmission: string;
  readonly evidenceEligibility: 'memory_discrimination_only' | 'exposed_self_check_only';
  readonly writesObserved: boolean;
};

function purposeOk(purposes: readonly string[] | undefined, required: string | undefined): boolean {
  if (!required) return true;
  if (!purposes?.length) return false;
  return purposes.includes(required) || purposes.includes('all');
}

function normalizeAnchorText(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/gu, ' ');
}

export function projectExamMinefieldCard(input: ExamMinefieldInput): ExamMinefieldCardView {
  const maxPitfalls = Math.max(1, Math.min(8, Math.floor(input.maxPitfalls ?? 4)));
  const revoked = input.revokedIds;
  const reqPurpose = input.requiredPurpose?.trim() || undefined;
  let excludedRevokedCount = 0;
  const pitfalls: MinefieldPitfallEntry[] = [];

  for (const m of input.mistakes) {
    if (m.conceptId !== input.conceptId) continue;
    if (m.revoked === true || revoked?.has(m.id) || !purposeOk(m.purpose, reqPurpose)) {
      excludedRevokedCount += 1;
      continue;
    }
    const detail = m.summary.trim();
    if (!detail) continue;
    pitfalls.push({
      sourceId: m.id,
      sourceKind: 'mistake',
      label: m.errorStage ? `高频错步 · ${m.errorStage}` : '历史错因',
      detail,
      timestamp: m.occurredAt,
    });
  }

  for (const pin of input.thoughtPins) {
    if (pin.conceptId !== input.conceptId) continue;
    if (pin.revoked === true || revoked?.has(pin.id) || !purposeOk(pin.purpose, reqPurpose)) {
      excludedRevokedCount += 1;
      continue;
    }
    const detail = pin.confusionNote.trim() || pin.quote.trim();
    if (!detail) continue;
    pitfalls.push({
      sourceId: pin.id,
      sourceKind: 'thought_pin',
      label: '笔记困惑图钉',
      detail,
      timestamp: pin.createdAt,
    });
  }

  pitfalls.sort((a, b) => b.timestamp.localeCompare(a.timestamp) || a.sourceId.localeCompare(b.sourceId));

  return {
    conceptId: input.conceptId,
    title: input.title.trim(),
    signature: input.signature.trim(),
    invariants: input.invariants.map(s => s.trim()).filter(Boolean).slice(0, 5),
    pitfalls: pitfalls.slice(0, maxPitfalls),
    excludedRevokedCount,
    anchorCount: input.anchors?.length ?? 0,
    readOnly: true,
    writesObserved: false,
    toggleMode: 'manual_only',
  };
}

/** Deterministic local check for A1 in-place cloze anchor; revealed-before-submit never writes observed. */
export function evaluateClozeAnchorRecall(
  anchor: MinefieldAnchorInput,
  submission: string,
  options: { readonly revealedBeforeSubmit: boolean },
): ClozeAnchorCheckResult {
  const normSub = normalizeAnchorText(submission);
  const accepted = [anchor.canonicalAnswer, ...(anchor.acceptedVariants ?? [])]
    .map(normalizeAnchorText)
    .filter(Boolean);
  const matched = normSub.length > 0 && accepted.includes(normSub);
  const exposed = options.revealedBeforeSubmit;
  return {
    anchorId: anchor.anchorId,
    matched,
    normalizedSubmission: normSub,
    evidenceEligibility: exposed ? 'exposed_self_check_only' : 'memory_discrimination_only',
    writesObserved: !exposed && normSub.length > 0,
  };
}
