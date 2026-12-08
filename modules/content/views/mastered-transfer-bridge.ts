import { safeSlice } from './parse.ts';

/** MAN-135 活教材与课堂「跨科已稳旧知静音引桥」纯确定性投影：严守 observed && steady、每页 ≤1、D06 零泄漏。 */
export const MASTERED_BRIDGE_POLICY = {
  maxPerPage: 1,
  requiresQuiz: false,
  writesMastery: false,
  hasGraphWall: false,
  hasModal: false,
} as const;

const DAY_MS = 86_400_000;
const RESTRICTED_D06_TIERS = new Set(['save_only', 'turn_only', 'ephemeral_24h']);
const ALLOWED_BRIDGE_EDGES = new Set(['shares_motif', 'analogous_to', 'isomorphic_to', 'related_to', 'contrasts_with']);

export type MasteredBridgeProvenanceRef = {
  readonly label: string;
  readonly href: string;
  readonly sourceId?: string | undefined;
  readonly sourceRev?: number | undefined;
};

export type MasteredBridgeCandidate = {
  readonly edgeId: string;
  readonly edgeKind: string;
  readonly targetConceptId: string;
  readonly targetTitle: string;
  readonly targetDiscipline?: string | undefined;
  readonly targetForm?: string | undefined;
  readonly sourceConceptId: string;
  readonly sourceTitle: string;
  readonly sourceDiscipline?: string | undefined;
  readonly sourceForm?: string | undefined;
  readonly sharedSkeleton?: string | undefined;
  readonly beliefState: 'observed' | 'prior_belief' | 'unknown';
  readonly masteryStatus: 'steady' | 'fading' | 'fragile' | 'shaky' | 'weak' | 'unknown';
  readonly masteredAt?: string | null | undefined;
  readonly purpose?: readonly string[] | undefined;
  readonly d06Tier?: string | undefined;
  readonly revoked?: boolean | undefined;
  readonly provenanceRef?: MasteredBridgeProvenanceRef | undefined;
};

export type MasteredTransferBridge = {
  readonly edgeId: string;
  readonly sourceConceptId: string;
  readonly sourceTitle: string;
  readonly sourceDiscipline: string | null;
  readonly targetConceptId: string;
  readonly targetTitle: string;
  readonly targetDiscipline: string | null;
  readonly quietLine: string;
  readonly sourceForm: string;
  readonly targetForm: string;
  readonly sharedCore: string;
  readonly provenanceRef?: MasteredBridgeProvenanceRef | undefined;
  readonly policy: typeof MASTERED_BRIDGE_POLICY;
};

export type SelectMasteredBridgeInput = {
  readonly candidates: readonly MasteredBridgeCandidate[];
  readonly asOfIso: string;
  readonly minAgedDays?: number | undefined;
};

const cleanText = (value: string | undefined, max: number): string =>
  value ? safeSlice(value.trim().replace(/\s+/g, ' '), max) : '';

function isD06Safe(c: MasteredBridgeCandidate): boolean {
  if (c.revoked === true) return false;
  if (c.d06Tier && RESTRICTED_D06_TIERS.has(c.d06Tier)) return false;
  if (c.purpose && c.purpose.some(p => RESTRICTED_D06_TIERS.has(p))) return false;
  return true;
}

function daysBetween(olderIso: string | null | undefined, asOfIso: string): number {
  if (!olderIso) return -1;
  const start = Date.parse(olderIso);
  const end = Date.parse(asOfIso);
  return Number.isFinite(start) && Number.isFinite(end) ? (end - start) / DAY_MS : -1;
}

/** 纯确定性筛选：每页/每堂课至多产出 1 条跨科或 ≥14 天前已稳旧知引桥，无真凭实据时返回 null。 */
export function selectMasteredTransferBridge(input: SelectMasteredBridgeInput): MasteredTransferBridge | null {
  const minAgedDays = input.minAgedDays ?? 14;
  const scored: { readonly candidate: MasteredBridgeCandidate; readonly crossDiscipline: boolean; readonly daysAged: number }[] = [];

  for (const c of input.candidates) {
    if (c.beliefState !== 'observed' || c.masteryStatus !== 'steady') continue;
    if (!isD06Safe(c) || !ALLOWED_BRIDGE_EDGES.has(c.edgeKind)) continue;
    if (c.sourceConceptId === c.targetConceptId) continue;
    const srcTitle = cleanText(c.sourceTitle, 40);
    const tgtTitle = cleanText(c.targetTitle, 40);
    const sharedCore = cleanText(c.sharedSkeleton, 96);
    if (!srcTitle || !tgtTitle || !sharedCore) continue;
    const srcDisc = cleanText(c.sourceDiscipline, 24);
    const tgtDisc = cleanText(c.targetDiscipline, 24);
    const crossDiscipline = Boolean(srcDisc && tgtDisc && srcDisc.toLowerCase() !== tgtDisc.toLowerCase());
    const daysAged = daysBetween(c.masteredAt, input.asOfIso);
    if (!crossDiscipline && daysAged < minAgedDays) continue;
    scored.push({ candidate: c, crossDiscipline, daysAged });
  }

  if (scored.length === 0) return null;
  scored.sort(
    (a, b) =>
      Number(b.crossDiscipline) - Number(a.crossDiscipline) ||
      Number(b.candidate.edgeKind === 'shares_motif') - Number(a.candidate.edgeKind === 'shares_motif') ||
      b.daysAged - a.daysAged ||
      a.candidate.edgeId.localeCompare(b.candidate.edgeId),
  );

  const picked = scored[0]!;
  const c = picked.candidate;
  const sourceTitle = cleanText(c.sourceTitle, 40);
  const targetTitle = cleanText(c.targetTitle, 40);
  const sourceDiscipline = cleanText(c.sourceDiscipline, 24) || null;
  const targetDiscipline = cleanText(c.targetDiscipline, 24) || null;
  const timePrefix = picked.daysAged >= 21 ? '上个月' : picked.daysAged >= 14 ? '两周前' : '此前';
  const sourceForm = cleanText(c.sourceForm, 48) || (sourceDiscipline ? `${sourceDiscipline}·${sourceTitle}` : sourceTitle);
  const targetForm = cleanText(c.targetForm, 48) || (targetDiscipline ? `${targetDiscipline}·${targetTitle}` : targetTitle);
  return {
    edgeId: c.edgeId,
    sourceConceptId: c.sourceConceptId,
    sourceTitle,
    sourceDiscipline,
    targetConceptId: c.targetConceptId,
    targetTitle,
    targetDiscipline,
    quietLine: `旧知引桥 · 你${timePrefix}在《${sourceTitle}》已稳过同一骨架`,
    sourceForm,
    targetForm,
    sharedCore: cleanText(c.sharedSkeleton, 96),
    ...(c.provenanceRef ? { provenanceRef: c.provenanceRef } : {}),
    policy: MASTERED_BRIDGE_POLICY,
  };
}
