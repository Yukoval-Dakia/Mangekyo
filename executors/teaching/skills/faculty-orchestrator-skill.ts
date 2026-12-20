import type { BackgroundSkill } from '../authoring-shared.ts';
import { teachingSkillBody } from '../skill-content.ts';
import { cleanText, isRecord } from '@mangekyo/executor-agent-platform';
import type { CadenceBeat } from '@mangekyo/kernel';

export type FacultyDecisionOutput =
  | Readonly<{
      decision: 'Now';
      dedupKey: string;
      goal: string;
      scopeKey: string;
      budgetUsd: number;
      targetArtifactId?: string;
      targetKind?: 'textbook_page' | 'cheatsheet';
      needsBlindReview: boolean;
      entrypoint?: 'playbook-distiller' | 'intervention-lift-batch';
      mandateId?: string;
      rationale: string;
    }>
  | Readonly<{
      decision: 'Watch';
      dedupKey: string;
      expiresAtMs: number;
      rationale: string;
      watchTrigger:
        | Readonly<{ kind: 'on_scheduled_reverify'; targetId: string; targetKind: 'exam_spec' | 'playbook'; fireAtMs: number }>
        | Readonly<{ kind: 'on_event_kind'; eventKinds: readonly string[] }>
        | Readonly<{ kind: 'on_timer'; fireAtMs: number }>;
    }>
  | Readonly<{ decision: 'Dismiss'; dedupKey: string; dismissReason: string; coolDownDays: number }>;

export type FacultyInquiryProposalOutput = Readonly<{
  dedupKey: string;
  kind:
    | 'reverify_stale_exam_spec'
    | 'reconcile_school_vs_official_rubric'
    | 'investigate_repeatedly_failing_concept'
    | 'resolve_textbook_contradiction'
    | 'revive_orphaned_knowledge'
    | 'free_exploration';
  subjectIds: readonly string[];
  rationale: string;
  suggestedSmallBudget: number;
}>;
export type FacultyEvidenceCatalogItem = Readonly<{
  id: string;
  rev: number;
  kind: string;
  title: string;
}>;
export type FacultyCruiseInput = Readonly<{
  beat: CadenceBeat;
  currentDate: string;
  nowMs: number;
  maintenanceUsd: number;
  explorationUsd: number;
  allowedSubjectIds?: readonly string[];
  overview: Readonly<{
    pendingTodos: readonly Readonly<{ id: string; title: string }>[];
    revisitCandidates: readonly Readonly<{ id: string; rev: number; kind: string; title: string; openContradictionCount: number }>[];
    recentSignals: readonly Readonly<{ kind: string; summary: string }>[];
    dismissedKeys: readonly string[];
    inquiryBacklog: readonly Readonly<{ dedupKey: string; kind: string; rationale: string }>[];
    entropyTop: readonly Readonly<{ dimension: string; subjectId: string; detail: string; weight: number }>[];
    activeWatches: readonly Readonly<{ dedupKey: string; expiresAtMs: number }>[];
    firedWatches: readonly Readonly<{ dedupKey: string; rationale: string }>[];
    evidenceCatalog?: readonly FacultyEvidenceCatalogItem[];
  }>;
  mandateTexts?: readonly string[];
  mandates?: readonly { id: string; text: string }[];
}>;
export type FacultyCruiseOutput = Readonly<{
  decisions: readonly FacultyDecisionOutput[];
  inquiryProposals: readonly FacultyInquiryProposalOutput[];
  verifiedEvidenceIds?: readonly string[];
  noAction?: true;
  skipReason?: string;
}>;

const MAX_DECISIONS = 4,
  MAX_WATCH_DAYS = 90,
  MAX_COOLDOWN_DAYS = 60;
const INQUIRY_KINDS = new Set([
  'reverify_stale_exam_spec',
  'reconcile_school_vs_official_rubric',
  'investigate_repeatedly_failing_concept',
  'resolve_textbook_contradiction',
  'revive_orphaned_knowledge',
  'free_exploration',
]);

const sysPrompt =
  teachingSkillBody('faculty-orchestrator-skill');

const parseKey = (v: unknown): string | null => {
  const key = typeof v === 'string' ? cleanText(v, 160).trim() : '';
  return key.length >= 4 ? key : null;
};

function parseDecision(raw: unknown, input: FacultyCruiseInput): FacultyDecisionOutput | null {
  if (!isRecord(raw)) return null;
  const dedupKey = parseKey(raw.dedupKey);
  if (!dedupKey) return null;
  if (raw.decision === 'Now') {
    const goal = cleanText(raw.goal, 400),
      rationale = cleanText(raw.rationale, 320);
    const scopeKey = typeof raw.scopeKey === 'string' ? cleanText(raw.scopeKey, 160).trim() : '';
    const budgetUsd =
      typeof raw.budgetUsd === 'number' && raw.budgetUsd > 0
        ? Math.min(input.maintenanceUsd + input.explorationUsd, Math.round(raw.budgetUsd * 10_000) / 10_000)
        : 0;
    const targetKind = raw.targetKind === 'textbook_page' || raw.targetKind === 'cheatsheet' ? raw.targetKind : undefined;
    const entrypoint = raw.entrypoint === 'playbook-distiller' || raw.entrypoint === 'intervention-lift-batch' ? raw.entrypoint : undefined;
    const mandate = input.mandates?.find(row => row.id === raw.mandateId);
    if (
      !goal ||
      !scopeKey ||
      !rationale ||
      budgetUsd <= 0 ||
      (raw.mandateId !== undefined && !mandate) ||
      (raw.entrypoint !== undefined && !entrypoint)
    )
      return null;
    return {
      decision: 'Now',
      dedupKey,
      goal,
      scopeKey,
      budgetUsd,
      needsBlindReview: raw.needsBlindReview === true,
      rationale,
      ...(mandate ? { mandateId: mandate.id } : {}),
      ...(typeof raw.targetArtifactId === 'string' && raw.targetArtifactId.trim() ? { targetArtifactId: raw.targetArtifactId.trim() } : {}),
      ...(targetKind ? { targetKind } : {}),
      ...(entrypoint ? { entrypoint } : {}),
    };
  }
  if (raw.decision === 'Watch') {
    const rationale = cleanText(raw.rationale, 320),
      trigger = isRecord(raw.watchTrigger) ? raw.watchTrigger : null;
    const expiresAtMs =
      typeof raw.expiresAtMs === 'number' && Number.isSafeInteger(raw.expiresAtMs) && raw.expiresAtMs > input.nowMs
        ? Math.min(raw.expiresAtMs, input.nowMs + MAX_WATCH_DAYS * 86_400_000)
        : null;
    if (!rationale || expiresAtMs === null || !trigger) return null;
    const inWindow = (t: unknown): t is number => typeof t === 'number' && t > input.nowMs && t <= expiresAtMs;
    if (
      trigger.kind === 'on_scheduled_reverify' &&
      typeof trigger.targetId === 'string' &&
      trigger.targetId.trim() &&
      (trigger.targetKind === 'exam_spec' || trigger.targetKind === 'playbook') &&
      inWindow(trigger.fireAtMs)
    ) {
      return {
        decision: 'Watch',
        dedupKey,
        expiresAtMs,
        rationale,
        watchTrigger: {
          kind: 'on_scheduled_reverify',
          targetId: trigger.targetId.trim(),
          targetKind: trigger.targetKind,
          fireAtMs: Math.trunc(trigger.fireAtMs),
        },
      };
    }
    if (trigger.kind === 'on_event_kind' && Array.isArray(trigger.eventKinds)) {
      const eventKinds = trigger.eventKinds.filter((k): k is string => typeof k === 'string' && k.trim().length > 0).slice(0, 16);
      if (eventKinds.length)
        return { decision: 'Watch', dedupKey, expiresAtMs, rationale, watchTrigger: { kind: 'on_event_kind', eventKinds } };
    }
    if (trigger.kind === 'on_timer' && inWindow(trigger.fireAtMs))
      return {
        decision: 'Watch',
        dedupKey,
        expiresAtMs,
        rationale,
        watchTrigger: { kind: 'on_timer', fireAtMs: Math.trunc(trigger.fireAtMs) },
      };
    return null;
  }
  if (raw.decision === 'Dismiss') {
    const dismissReason = cleanText(raw.dismissReason, 320);
    return dismissReason
      ? {
          decision: 'Dismiss',
          dedupKey,
          dismissReason,
          coolDownDays:
            typeof raw.coolDownDays === 'number' && raw.coolDownDays > 0 ? Math.min(MAX_COOLDOWN_DAYS, Math.round(raw.coolDownDays)) : 7,
        }
      : null;
  }
  return null;
}

function parseInquiryProposal(
  raw: unknown,
  allowedSubjects?: ReadonlySet<string>,
): FacultyInquiryProposalOutput | null {
  if (!isRecord(raw)) return null;
  const dedupKey = parseKey(raw.dedupKey),
    rationale = cleanText(raw.rationale, 400);
  if (!dedupKey || !rationale || !INQUIRY_KINDS.has(String(raw.kind))) return null;
  const rawSubjects = Array.isArray(raw.subjectIds)
    ? raw.subjectIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).slice(0, 12)
    : [];
  const subjectIds = allowedSubjects
    ? rawSubjects.map(id => id.trim()).filter(id => allowedSubjects.has(id))
    : rawSubjects;
  if (allowedSubjects && rawSubjects.length > 0 && subjectIds.length === 0) return null;
  const suggestedSmallBudget =
    typeof raw.suggestedSmallBudget === 'number' && raw.suggestedSmallBudget > 0
      ? Math.min(5, Math.round(raw.suggestedSmallBudget * 100) / 100)
      : 0.5;
  return { dedupKey, kind: raw.kind as FacultyInquiryProposalOutput['kind'], subjectIds, rationale, suggestedSmallBudget };
}

export const facultyCruiseSkill: BackgroundSkill<FacultyCruiseInput, FacultyCruiseOutput> = {
  id: 'faculty-cruise-v1',
  mode: 'background_deep',
  cacheTtl: '5m',
  recipe: 'faculty-orchestrator-skill',
  autoRepairRounds: 0,
  buildPrompt: input => [
    { role: 'system', content: sysPrompt },
    {
      role: 'user',
      content:
        '请根据以下巡航上下文输出 Now / Watch / Dismiss 决策 JSON：\n' +
        JSON.stringify({
          beat: input.beat,
          currentDate: input.currentDate,
          nowMs: input.nowMs,
          budgets: { maintenanceUsd: input.maintenanceUsd, explorationUsd: input.explorationUsd },
          overview: input.overview,
          standingDirectives: input.mandates?.map(({ id, text }) => ({ id, text })) ?? input.mandateTexts,
        }),
    },
  ],
  parse: (extracted, _rawText, input) => parseFacultyCruiseOutput(extracted, input),
};

export function parseFacultyCruiseOutput(extracted: Record<string, unknown>, input: FacultyCruiseInput): FacultyCruiseOutput {
  const decisions: FacultyDecisionOutput[] = [],
    seenKeys = new Set<string>(),
    handledMandates = new Set<string>();
  const revisitIds = new Set(input.overview.revisitCandidates.map(c => c.id));
  const remaining = { exploration: Math.floor(input.explorationUsd * 10_000), maintenance: Math.floor(input.maintenanceUsd * 10_000) };
  const due = new Set(input.overview.firedWatches.map(w => w.dedupKey));
  const suppressed = new Set([
    ...input.overview.dismissedKeys,
    ...input.overview.activeWatches.map(w => w.dedupKey).filter(k => !due.has(k)),
  ]);
  const spend = (lane: 'exploration' | 'maintenance', usd: number) => {
    const units = Math.min(remaining[lane], Math.round(usd * 10_000));
    if (units > 0) remaining[lane] -= units;
    return units / 10_000;
  };
  for (const raw of Array.isArray(extracted.decisions) ? extracted.decisions : []) {
    if (decisions.length >= MAX_DECISIONS) break;
    const d = parseDecision(raw, input);
    if (!d || seenKeys.has(d.dedupKey) || suppressed.has(d.dedupKey) || (d.decision === 'Watch' && due.has(d.dedupKey))) continue;
    if (d.decision === 'Now') {
      if (d.mandateId && handledMandates.has(d.mandateId)) continue;
      const budgetUsd = spend(d.targetArtifactId && revisitIds.has(d.targetArtifactId) ? 'exploration' : 'maintenance', d.budgetUsd);
      if (budgetUsd <= 0) continue;
      if (d.mandateId) handledMandates.add(d.mandateId);
      decisions.push({ ...d, budgetUsd });
    } else decisions.push(d);
    seenKeys.add(d.dedupKey);
  }
  const allowedSubjects = input.allowedSubjectIds ? new Set(input.allowedSubjectIds) : undefined;
  const inquiryProposals: FacultyInquiryProposalOutput[] = [],
    existingInquiries = new Set(input.overview.inquiryBacklog.map(e => e.dedupKey));
  for (const raw of Array.isArray(extracted.inquiryProposals) ? extracted.inquiryProposals : []) {
    if (inquiryProposals.length >= 3) break;
    const p = parseInquiryProposal(raw, allowedSubjects);
    if (!p || seenKeys.has(p.dedupKey) || existingInquiries.has(p.dedupKey) || suppressed.has(p.dedupKey)) continue;
    const suggestedSmallBudget = spend(p.kind === 'free_exploration' ? 'exploration' : 'maintenance', p.suggestedSmallBudget);
    if (suggestedSmallBudget <= 0) continue;
    seenKeys.add(p.dedupKey);
    inquiryProposals.push({ ...p, suggestedSmallBudget });
  }
  const visibleIds = new Set<string>([
    ...(input.allowedSubjectIds ?? []),
    ...input.overview.revisitCandidates.map(c => c.id),
    ...input.overview.entropyTop.map(e => e.subjectId),
    ...(input.overview.evidenceCatalog?.map(e => e.id) ?? []),
  ]);
  const verifiedEvidenceIds = Array.isArray(extracted.verifiedEvidenceIds)
    ? [...new Set(
        extracted.verifiedEvidenceIds
          .filter((id): id is string => typeof id === 'string' && visibleIds.has(id.trim()))
          .map(id => id.trim()),
      )].slice(0, 12)
    : [];
  const skipReason = typeof extracted.skipReason === 'string' && extracted.skipReason.trim()
    ? cleanText(extracted.skipReason, 240)
    : undefined;
  const noAction = decisions.length === 0 && inquiryProposals.length === 0 && Boolean(skipReason);
  return {
    decisions,
    inquiryProposals,
    ...(verifiedEvidenceIds.length ? { verifiedEvidenceIds } : {}),
    ...(noAction ? { noAction: true as const } : {}),
    ...(skipReason ? { skipReason } : {}),
  };
}
