import type { FactId, JsonObject, QuestionMetaStickyFieldKeyWire, Revision } from '@mangekyo/kernel';
import { assetType, type AssetBasis } from '@mangekyo/module-content/views/asset-contract';
import { compareText, purposeAllowed } from '@mangekyo/module-content/views/content-guard';
import { jsonDeepEqual, parseWireRef } from '@mangekyo/module-content/views/parse';
import { parseQuestionMetaProposal } from '@mangekyo/module-content/views/question-authoring';
import { questionSolutionKey, questionTagKey, validateQuestionMetaReferences, type QuestionMetaDraft } from '@mangekyo/module-content/views/question-state';

export type QuestionMetaGap = 'missing_target_skill' | 'missing_discriminator' | 'missing_hint_ladder' | 'missing_time_calibration';
export type QuestionMetaStickyFieldKey = QuestionMetaStickyFieldKeyWire;
export type QuestionGardeningCandidate = {
  readonly id: FactId; readonly rev: Revision; readonly accessEpoch: string; readonly purpose: readonly string[];
  readonly title: string; readonly prompt: string; readonly promptBlockId?: string; readonly metaDraft?: QuestionMetaDraft | null;
  readonly metaRev?: Revision; readonly attemptDurationsMs?: readonly number[]; readonly conceptTitles?: readonly string[];
};
export type DurationCalibration = { readonly sampleCount: number; readonly medianSeconds: number; readonly p75Seconds: number };
export type QuestionMetaGardeningSelection = {
  readonly candidate: QuestionGardeningCandidate; readonly gaps: readonly QuestionMetaGap[];
  readonly durationCalibration?: DurationCalibration; readonly lockedStickyFields: readonly QuestionMetaStickyFieldKeyWire[];
};
export type QuestionMetaGardeningSuggestion = {
  readonly tags?: readonly unknown[]; readonly solutions?: readonly unknown[]; readonly hint_ladder?: unknown;
  readonly includeTimeCalibration?: boolean; readonly extraBasis?: readonly AssetBasis[];
};
export type QuestionMetaGardeningProposal = {
  readonly key: string; readonly type: 'content.proposeQuestionMeta'; readonly input: JsonObject;
  readonly added: { readonly tags: number; readonly solutions: number; readonly hintLadder: boolean; readonly timeCalibration: boolean };
  readonly skippedStickyFields: readonly QuestionMetaStickyFieldKeyWire[];
};

const sortedDurations = (durationsMs: readonly number[] | undefined) =>
  (durationsMs ?? []).filter(ms => typeof ms === 'number' && Number.isFinite(ms) && ms > 0).sort((a, b) => a - b);

export function calibrateAttemptDurations(durationsMs: readonly number[]): DurationCalibration | undefined {
  const sorted = sortedDurations(durationsMs);
  if (!sorted.length) return undefined;
  const at = (ratio: number) => Math.round(sorted[Math.max(0, Math.ceil(ratio * sorted.length) - 1)]! / 100) / 10;
  return { sampleCount: sorted.length, medianSeconds: at(0.5), p75Seconds: at(0.75) };
}

function lockedStickyFields(draft: QuestionMetaDraft | null | undefined): QuestionMetaStickyFieldKeyWire[] {
  if (draft?.sticky !== true || !draft.append_metadata) return [];
  const meta = draft.append_metadata;
  return [
    ...(meta.hint_ladder ? ['hint_ladder' as const] : []),
    ...meta.tags.map(tag => `tag:${questionTagKey(tag)}` as QuestionMetaStickyFieldKeyWire),
    ...meta.solutions.map(sol => `solution:${questionSolutionKey(sol)}` as QuestionMetaStickyFieldKeyWire),
  ];
}

function questionGaps(candidate: QuestionGardeningCandidate, minDurationSamples: number): QuestionMetaGap[] {
  const meta = candidate.metaDraft?.append_metadata;
  const gaps: QuestionMetaGap[] = [];
  if (!meta?.tags.some(tag => tag.kind === 'target_skill')) gaps.push('missing_target_skill');
  if (!meta?.tags.some(tag => tag.kind === 'discriminator')) gaps.push('missing_discriminator');
  if (!meta?.hint_ladder) gaps.push('missing_hint_ladder');
  if (sortedDurations(candidate.attemptDurationsMs).length >= minDurationSamples &&
      !meta?.solutions.some(s => s.method.includes('作答耗时校准'))) {
    gaps.push('missing_time_calibration');
  }
  return gaps;
}

const gapRank = (gaps: readonly QuestionMetaGap[]) => [
  gaps.includes('missing_hint_ladder') || gaps.includes('missing_target_skill') ? 0 : 1,
  gaps.includes('missing_discriminator') ? 0 : 1,
  gaps.includes('missing_time_calibration') ? 0 : 1,
];

export function selectQuestionsForMetaGardening(
  candidates: readonly QuestionGardeningCandidate[],
  options: { readonly requireTeaching?: boolean; readonly minDurationSamples?: number; readonly limit?: number } = {},
): QuestionMetaGardeningSelection[] {
  const requireTeaching = options.requireTeaching ?? true;
  const minDurationSamples = options.minDurationSamples ?? 3;
  const limit = options.limit ?? 5;
  const selected: QuestionMetaGardeningSelection[] = [];
  for (const candidate of candidates) {
    if (requireTeaching && !purposeAllowed(candidate.purpose, 'teaching')) continue;
    const gaps = questionGaps(candidate, minDurationSamples);
    if (!gaps.length) continue;
    const durationCalibration = calibrateAttemptDurations(candidate.attemptDurationsMs ?? []);
    selected.push({
      candidate, gaps,
      ...(durationCalibration ? { durationCalibration } : {}),
      lockedStickyFields: lockedStickyFields(candidate.metaDraft),
    });
  }
  return selected.sort((left, right) => {
    const a = gapRank(left.gaps);
    const b = gapRank(right.gaps);
    for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i]! - b[i]!;
    return compareText(left.candidate.id, right.candidate.id) || left.candidate.rev - right.candidate.rev;
  }).slice(0, limit);
}

const objectEntry = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

function normalizedSolution(value: unknown): unknown {
  const sol = objectEntry(value);
  if (!sol) return value;
  const entries = Object.entries(sol).filter(([k, e]) => !((k === 'steps' || k === 'hints') && Array.isArray(e) && !e.length));
  return entries.length === Object.keys(sol).length ? value : Object.fromEntries(entries);
}

function listField(value: unknown, label: string): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`园艺建议的${label}须为列表。`);
  return [...value];
}

/** Build one idempotent append-only proposal. Sticky fields are never overwritten; exact repeats become a no-op. */
export function buildQuestionMetaGardeningProposal(
  candidate: QuestionGardeningCandidate, suggestion: QuestionMetaGardeningSuggestion,
  options: {
    readonly expectedMetaRev?: Revision; readonly minDurationSamples?: number;
    readonly onFilteredSourceRef?: (field: 'tags' | 'solutions' | 'hint_ladder') => void;
  } = {},
): QuestionMetaGardeningProposal | null {
  const draft = candidate.metaDraft ?? null;
  const sticky = draft?.sticky === true;
  const existing = draft?.append_metadata;
  const expectedMetaRev = options.expectedMetaRev ?? candidate.metaRev;
  const promptSourceRef = JSON.stringify({
    v: 1, fact: { id: candidate.id, rev: candidate.rev, type: assetType },
    anchor: { kind: 'block', blockId: candidate.promptBlockId ?? 'prompt' },
  });
  const basis = [...new Map([
    ...(suggestion.extraBasis ?? []),
    { id: candidate.id, rev: candidate.rev, epoch: candidate.accessEpoch, type: assetType },
  ].map(w => [`${w.id}:${w.rev}`, w])).values()];
  const sourceRefAllowed = (ref: unknown): boolean => {
    if (typeof ref !== 'string' || !ref.trim()) return false;
    if (basis.some(u => u.id === ref)) return true;
    const source = parseWireRef(ref)?.fact;
    return Boolean(source && basis.some(u => u.id === source.id && u.rev === source.rev && u.type === source.type));
  };
  const keepItem = (item: unknown, field: 'tags' | 'solutions' | 'hint_ladder', optional = false): boolean => {
    const entry = objectEntry(item);
    if (!entry) return true;
    if (!('source_ref' in entry) || entry.source_ref === undefined) {
      if (optional) return true;
      options.onFilteredSourceRef?.(field);
      return false;
    }
    if (sourceRefAllowed(entry.source_ref)) return true;
    options.onFilteredSourceRef?.(field);
    return false;
  };
  const skipped = new Set<QuestionMetaStickyFieldKeyWire>();

  const collect = <Entry>(
    kind: 'tag' | 'solution', items: readonly unknown[], existingEntries: readonly Entry[],
    keyOf: (value: unknown) => string | null, keyOfEntry: (entry: Entry) => string, quota: number, normalize: (v: unknown) => unknown,
  ): unknown[] => {
    let room = Math.max(0, quota - new Set(existingEntries.map(keyOfEntry)).size);
    const seen = new Set<string>();
    const additions: unknown[] = [];
    for (const item of items) {
      const key = keyOf(item);
      const matched = key === null ? undefined : existingEntries.find(entry => keyOfEntry(entry) === key);
      if (key !== null && matched !== undefined) {
        if (sticky) {
          skipped.add(kind === 'tag' ? `tag:${key}` : `solution:${key}`);
          continue;
        }
        if (jsonDeepEqual(normalize(matched), normalize(item)) || expectedMetaRev === undefined) continue;
      }
      if (key !== null) {
        if (seen.has(key)) continue;
        seen.add(key);
        if (matched === undefined) {
          if (room === 0) continue;
          room -= 1;
        }
      }
      additions.push(item);
    }
    return additions;
  };

  const keyOfTag = (v: unknown) => {
    const t = objectEntry(v);
    return t && typeof t.kind === 'string' && typeof t.term === 'string' && typeof t.scope === 'string'
      ? questionTagKey({ kind: t.kind, term: t.term, scope: t.scope }) : null;
  };
  const keyOfSol = (v: unknown) => {
    const s = objectEntry(v);
    return s && typeof s.method === 'string' ? questionSolutionKey({ method: s.method }) : null;
  };

  const tags = collect(
    'tag', listField(suggestion.tags, '标签').filter(item => keepItem(item, 'tags')),
    existing?.tags ?? [], keyOfTag, questionTagKey, 16, v => v,
  );
  const durations = sortedDurations(candidate.attemptDurationsMs);
  const cal = suggestion.includeTimeCalibration !== false && durations.length >= (options.minDurationSamples ?? 3) &&
    !existing?.solutions.some(e => e.method.includes('作答耗时校准')) ? calibrateAttemptDurations(durations) : undefined;
  const calibrationSolution = cal ? {
    method: '作答耗时校准', source_ref: promptSourceRef,
    explanation: `基于 ${cal.sampleCount} 次真实作答，中位耗时 ${cal.medianSeconds} 秒（P75 ${cal.p75Seconds} 秒）。`,
  } : undefined;
  const solutions = collect(
    'solution',
    [...listField(suggestion.solutions, '解法').filter(item => keepItem(item, 'solutions', true)),
      ...(calibrationSolution ? [calibrationSolution] : [])],
    existing?.solutions ?? [], keyOfSol, questionSolutionKey, 8, normalizedSolution,
  );
  const timeCalibration = calibrationSolution !== undefined && solutions.includes(calibrationSolution);

  let hintLadder = false;
  let ladder: unknown;
  if (suggestion.hint_ladder !== undefined && purposeAllowed(candidate.purpose, 'teaching') &&
      keepItem(suggestion.hint_ladder, 'hint_ladder')) {
    if (sticky && existing?.hint_ladder) skipped.add('hint_ladder');
    else if (!existing?.hint_ladder || (expectedMetaRev !== undefined && !jsonDeepEqual(existing.hint_ladder, suggestion.hint_ladder))) {
      ladder = suggestion.hint_ladder;
      hintLadder = true;
    }
  }
  if (!tags.length && !solutions.length && !hintLadder) return null;

  const parsed = parseQuestionMetaProposal({
    id: candidate.id, expectedRev: candidate.rev,
    ...(expectedMetaRev === undefined ? {} : { expectedMetaRev }),
    append_metadata: { tags, solutions, ...(hintLadder ? { hint_ladder: ladder } : {}) },
    basis,
  });
  validateQuestionMetaReferences({ ...parsed, sticky: true });
  return {
    key: `meta-${candidate.id}-${candidate.rev}`,
    type: 'content.proposeQuestionMeta',
    input: parsed as unknown as JsonObject,
    added: { tags: tags.length, solutions: solutions.length, hintLadder, timeCalibration },
    skippedStickyFields: [...skipped],
  };
}
