import type { AssetBasis } from './asset-contract.ts';
import { pushMapValue } from './content-guard.ts';
import {
  assessExamSpecFreshness, findBuiltinExamSpec, isTopicOutOfSyllabus, reconcileExamSpecSources,
  type ExamSpecFreshness, type ExamSpecProfile,
} from './exam-spec.ts';
import {
  buildReadingPreflight, type LearnerPrereqMastery, type ReadingPreflightSheet, type ReadingSectionInput,
} from './reading-preflight.ts';
import { reconcileChapterSources, type ChapterSourceMaterial, type SourceReconciliationResult } from './source-reconciler.ts';
import { cosineSimilarity } from '@mangekyo/kernel';
import { charBigramJaccard, compact } from './parse.ts';

export const PACKET_TRIAGE_VERSION = 'packet_triage@1' as const;
export const SOURCE_ERRATA_AUDIT_VERSION = 'source_errata_audit@1' as const;

export type TriageBucket = 'must_do' | 'selective' | 'skip_redundant' | 'out_of_spec_mine';
export type ErrataFlagKind = 'wrong_reference_answer' | 'out_of_syllabus' | 'missing_condition';
export type PacketKcMastery = { readonly kcId: string } & (
  | { readonly state: 'observed'; readonly r_now: number; readonly n_indep: number; readonly wideInterval?: boolean }
  | { readonly state: 'unknown'; readonly r_now?: number; readonly n_indep?: number }
);
export type PacketQuestionItem = {
  readonly id: string; readonly pageNumber?: number | undefined; readonly numberLabel?: string | undefined;
  readonly stem: string; readonly referenceAnswer?: string | undefined;
  readonly topicTags?: readonly string[] | undefined; readonly kcIds?: readonly string[] | undefined;
  readonly embedding?: readonly number[] | undefined;
  readonly difficulty?: 'foundation' | 'standard' | 'challenge' | undefined; readonly faultPatternMatched?: boolean | undefined;
};
export type ErrataVerifierResult = {
  readonly verifiedAnswer?: string | undefined; readonly matchesReference?: boolean | undefined;
  readonly missingCondition?: boolean | undefined; readonly evidenceTrace: string;
};
export type ErrataFlag = {
  readonly itemId: string; readonly kind: ErrataFlagKind; readonly label: string; readonly message: string; readonly evidenceTrace: string;
};
export type SourceErrataAuditResult = {
  readonly methodVersion: typeof SOURCE_ERRATA_AUDIT_VERSION; readonly flags: readonly ErrataFlag[];
  readonly byItemId: Readonly<Record<string, readonly ErrataFlag[]>>;
};
export type TriagedPacketItem = {
  readonly observedRetention?: number;
  readonly id: string; readonly pageNumber?: number | undefined; readonly numberLabel?: string | undefined;
  readonly stemPreview: string; readonly bucket: TriageBucket; readonly priorityScore: number;
  readonly keepReason: string | null; readonly strikeReason: string | null;
  readonly duplicateOfId: string | null; readonly similarity: number | null;
  readonly clusterSize: number; readonly errataFlags: readonly ErrataFlag[]; readonly userOverride?: 'keep' | 'skip' | undefined;
};
export type PacketTriageInput = {
  readonly packetId: string; readonly title: string; readonly items: readonly PacketQuestionItem[];
  readonly kcMastery?: Readonly<Record<string, PacketKcMastery>> | undefined;
  readonly examSpec?: ExamSpecProfile | null | undefined; readonly examSpecCandidates?: readonly ExamSpecProfile[] | undefined;
  readonly examSpecQuery?: { readonly region: string; readonly examType: string; readonly subject: string } | undefined;
  readonly sourceMaterials?: readonly ChapterSourceMaterial[] | undefined;
  readonly readingSections?: readonly ReadingSectionInput[] | undefined;
  readonly nowIso?: string | undefined;
  readonly verifierResults?: ReadonlyMap<string, ErrataVerifierResult> | Readonly<Record<string, ErrataVerifierResult>> | undefined;
  readonly targetMustDoMin?: number | undefined; readonly targetMustDoMax?: number | undefined;
  readonly shingleThreshold?: number | undefined; readonly embeddingThreshold?: number | undefined;
};
export type PacketTriageResult = {
  readonly methodVersion: typeof PACKET_TRIAGE_VERSION; readonly packetId: string; readonly title: string;
  readonly totalCount: number; readonly keptCount: number; readonly struckCount: number; readonly cutRatio: number;
  readonly mustDo: readonly TriagedPacketItem[]; readonly selective: readonly TriagedPacketItem[];
  readonly struckOut: readonly TriagedPacketItem[]; readonly errataMines: readonly TriagedPacketItem[];
  readonly errataAudit: SourceErrataAuditResult; readonly examSpecFreshness?: ExamSpecFreshness | null | undefined;
  readonly reconciliation?: SourceReconciliationResult | null | undefined; readonly preflight?: ReadingPreflightSheet | null | undefined;
};

const ERRATA_LABELS: Readonly<Record<ErrataFlagKind, string>> = {
  wrong_reference_answer: '参考答案算错', out_of_syllabus: '旧考纲已删超纲题', missing_condition: '印漏条件',
};
const own = <V>(map: Readonly<Record<string, V>> | undefined, key: string): V | undefined =>
  map && Object.hasOwn(map, key) ? map[key] : undefined;

export function auditSourceErrata(
  items: readonly PacketQuestionItem[],
  { examSpec, verifierResults }: Pick<PacketTriageInput, 'examSpec' | 'verifierResults'> = {},
): SourceErrataAuditResult {
  const [flags, byItemId] = [[] as ErrataFlag[], new Map<string, ErrataFlag[]>()];
  const add = (itemId: string, kind: ErrataFlagKind, message: string, evidenceTrace: string) => {
    const flag: ErrataFlag = { itemId, kind, label: ERRATA_LABELS[kind], message, evidenceTrace };
    flags.push(flag);
    pushMapValue(byItemId, itemId, flag);
  };
  for (const item of items) {
    const out = isTopicOutOfSyllabus(examSpec, item.topicTags ?? [], item.stem);
    if (out.outOfSyllabus) {
      add(item.id, 'out_of_syllabus', out.reason ?? '题目涉及已删考纲内容，建议直接跳过。',
        `exam_spec:${examSpec?.region ?? ''}/${examSpec?.subject ?? ''}|rule=${out.matchedRule ?? ''}`);
    }
    const verifier = verifierResults instanceof Map ? verifierResults.get(item.id)
      : own(verifierResults as Readonly<Record<string, ErrataVerifierResult>> | undefined, item.id);
    if (!verifier?.evidenceTrace?.trim()) continue;
    if (verifier.missingCondition) add(item.id, 'missing_condition', '独立验算判定题干缺少唯一求解所需条件，避免死磕废题。', verifier.evidenceTrace);
    if (verifier.matchesReference === false) {
      const [refAns, verAns] = [item.referenceAnswer?.trim(), verifier.verifiedAnswer?.trim()];
      const msg = verAns && refAns
        ? `独立验算结果为「${verAns}」，与原资料参考答案「${refAns}」冲突。` : '独立验算与教辅参考答案不一致，请先核验勿盲信答案。';
      add(item.id, 'wrong_reference_answer', msg, verifier.evidenceTrace);
    }
  }
  return { methodVersion: SOURCE_ERRATA_AUDIT_VERSION, flags, byItemId: Object.fromEntries(byItemId) };
}

const isObservedRow = (r: PacketKcMastery | undefined): r is Extract<PacketKcMastery, { state: 'observed' }> =>
  r?.state === 'observed' && Number.isSafeInteger(r.n_indep) && r.n_indep >= 2 && Number.isFinite(r.r_now) && r.r_now >= 0 && r.r_now <= 1;

function minObservedRetention(kcIds: readonly string[], mastery: Readonly<Record<string, PacketKcMastery>>): number | null {
  let minimum = kcIds.length ? 1 : -1;
  for (const id of kcIds) {
    const r = mastery[id];
    if (!isObservedRow(r)) return null;
    minimum = Math.min(minimum, r.r_now);
  }
  return minimum < 0 ? null : minimum;
}

function resolvePacketExamSpec(input: PacketTriageInput): ExamSpecProfile | null {
  const specs = [...(input.examSpec ? [input.examSpec] : []), ...(input.examSpecCandidates ?? [])];
  if (specs.length > 1) return reconcileExamSpecSources(specs);
  if (specs[0]) return specs[0];
  const q = input.examSpecQuery;
  return q ? findBuiltinExamSpec(q.region, q.examType, q.subject) : null;
}

function buildPacketReconciliation(input: PacketTriageInput, spec: ExamSpecProfile | null): SourceReconciliationResult | null {
  const mats: ChapterSourceMaterial[] = [...(input.sourceMaterials ?? [])];
  if (spec?.status === 'verified' && !mats.some(m => m.kind === 'official_syllabus')) {
    const sections = [
      ...spec.syllabusInScope.map(heading => ({ heading, summary: '官方考纲必考范围', scopeStatus: 'required' as const })),
      ...spec.syllabusExcluded.map(heading => ({ heading, summary: '官方考纲明确排除范围', scopeStatus: 'excluded' as const })),
    ];
    if (sections.length) mats.push({
      id: `exam-spec:${spec.region}:${spec.subject}`, title: `${spec.region}${spec.examType}${spec.subject}考纲`,
      kind: 'official_syllabus', authorityTier: 'official_syllabus', sections,
    });
  }
  if (!input.sourceMaterials?.length && spec?.status === 'verified') {
    const tags = [...new Set(input.items.flatMap(i => i.topicTags ?? []).map(t => t.trim()).filter(Boolean))];
    if (tags.length) mats.push({
      id: `packet:${input.packetId}`, title: input.title, kind: 'coaching_handout',
      sections: tags.map(heading => ({ heading, summary: '大包资料覆盖主题', scopeStatus: 'required' as const })),
    });
  }
  return mats.length ? reconcileChapterSources(input.title, mats) : null;
}

function buildPacketPreflight(
  input: PacketTriageInput, kept: readonly TriagedPacketItem[], rec: SourceReconciliationResult | null,
): ReadingPreflightSheet | null {
  const learnerMastery: Record<string, LearnerPrereqMastery> = Object.fromEntries(
    Object.entries(input.kcMastery ?? {}).map(([kcId, r]) => [kcId, {
      state: isObservedRow(r) ? 'observed' : 'unknown',
      status: !isObservedRow(r) || r.r_now < 0.5 ? 'weak' : r.r_now < 0.75 || r.wideInterval ? 'shaky' : 'steady',
      label: kcId,
    }]),
  );
  const kcIds = [...new Set(input.items.flatMap(i => i.kcIds ?? []))];
  const excluded = new Set(rec?.scopeDiffs.filter(d => d.authoritativeScope === 'excluded').map(d => d.heading) ?? []);
  const terms = rec?.notationDiffs.map(d => ({
    term: d.term, ...compact({ symbol: d.recommendedSymbol ?? undefined }), plainMeaning: d.recommendedDefinition,
  }));
  const hasMust = kept.some(k => k.bucket === 'must_do');
  const sections: ReadingSectionInput[] = input.readingSections?.length ? [...input.readingSections]
    : rec?.spine.length ? rec.spine.map((sec, idx) => {
        const isExcluded = excluded.has(sec.canonicalHeading) || sec.authoritativeScope === 'excluded';
        return {
          id: sec.sectionKey, heading: sec.canonicalHeading, coreClaim: sec.unifiedSummary,
          density: isExcluded ? 'low' : hasMust || idx === 0 ? 'high' : 'medium',
          optionalDetail: isExcluded,
          ...(idx === 0 && terms?.length ? { terms } : {}), ...(idx === 0 && kcIds.length ? { prereqIds: kcIds } : {}),
        };
      })
    : kept.slice(0, 8).map(item => ({
        id: item.id, heading: item.numberLabel ? `${item.numberLabel} · ${item.stemPreview}` : item.stemPreview,
        density: item.bucket === 'must_do' ? 'high' : 'medium', coreClaim: item.keepReason ?? item.stemPreview,
        prereqIds: input.items.find(orig => orig.id === item.id)?.kcIds,
      }));
  return sections.length ? buildReadingPreflight({ materialId: input.packetId, title: input.title, sections, learnerMastery }) : null;
}

function buildTriageResult(
  header: Pick<PacketTriageResult, 'packetId' | 'title' | 'errataAudit' | 'examSpecFreshness' | 'reconciliation' | 'preflight'>,
  buckets: Pick<PacketTriageResult, 'mustDo' | 'selective' | 'struckOut' | 'errataMines'>,
): PacketTriageResult {
  const keptCount = buckets.mustDo.length + buckets.selective.length;
  const struckCount = buckets.struckOut.length + buckets.errataMines.length;
  const totalCount = keptCount + struckCount;
  return {
    methodVersion: PACKET_TRIAGE_VERSION, packetId: header.packetId, title: header.title, errataAudit: header.errataAudit,
    ...compact({ examSpecFreshness: header.examSpecFreshness, reconciliation: header.reconciliation, preflight: header.preflight }),
    totalCount, keptCount, struckCount, cutRatio: totalCount === 0 ? 0 : Number((struckCount / totalCount).toFixed(4)), ...buckets,
  };
}

// Keep quantities, signs, powers and word boundaries. NFKC on the whole stem would fold x² into x2.
function packetStem(item: PacketQuestionItem) {
  const text = item.stem.normalize('NFC').trim().replace(/[！-～]/gu, c => c.normalize('NFKC'));
  const label = item.numberLabel?.trim();
  const labelled = label && text.startsWith(label) && /\d/u.test(label) && !/[\d.+-]$/u.test(label);
  // A leading quantity followed by 、 and another number belongs to the problem.
  const body = labelled ? text.slice(label.length)
    : text.replace(/^\d{1,4}(?:、(?=\s*\p{L})|\.(?=\p{L}|\s)|\)\s+)/u, '');
  return body.trim().replace(/[\u00ad\u200b]/gu, '').replace(/\s+/gu, ' ')
    .replace(/(?<=\p{Script=Han}) | (?=\p{Script=Han})/gu, '')
    .replace(/ *([=+*/<>−-]) */gu, '$1').replace(/[。?]$/u, '');
}

function packetClusters(input: PacketTriageInput, audit: SourceErrataAuditResult) {
  type Group = { first: PacketQuestionItem; stem: string; size: number };
  const groups = new Map<string, Group[]>();
  const matches = new Map<PacketQuestionItem, { group: Group; score: number }>();
  for (const item of input.items) {
    if (own(audit.byItemId, item.id)?.length) continue;
    const stem = packetStem(item);
    if (!stem) continue;
    // Block by content before comparing shingles. Only allow a repeated glyph inside running text.
    const signature = stem.replace(/(?<=\p{L})(\p{L})\1(?=\p{L})/gu, '$1');
    const key = JSON.stringify([signature, item.referenceAnswer?.trim() || null]);
    let best: { group: Group; score: number } | undefined;
    for (const group of groups.get(key) ?? []) {
      if (group.stem === stem) {
        best = { group, score: 1 };
        break;
      }
      const [short, long] = stem.length < group.stem.length ? [stem, group.stem] : [group.stem, stem];
      if (long.length !== short.length + 1) continue;
      let gap = 0;
      while (short[gap] === long[gap]) gap++;
      if (short.slice(gap) !== long.slice(gap + 1)) continue;
      const score = charBigramJaccard(stem, group.stem, s => s);
      if (!(score >= (input.shingleThreshold ?? 0.85)) || score <= (best?.score ?? 0)) continue;
      const other = group.first.embedding;
      if (item.embedding && other && !(cosineSimilarity(item.embedding, other) >= (input.embeddingThreshold ?? 0.95))) {
        continue;
      }
      best = { group, score };
    }
    if (!best) {
      const group = { first: item, stem, size: 0 };
      pushMapValue(groups, key, group);
      best = { group, score: 1 };
    }
    best.group.size++;
    matches.set(item, best);
  }
  return matches;
}

export function runPacketTriage(input: PacketTriageInput): PacketTriageResult {
  const examSpec = resolvePacketExamSpec(input);
  const errataAudit = auditSourceErrata(input.items, { examSpec, verifierResults: input.verifierResults });
  const [mustDo, selective, errataMines]: [TriagedPacketItem[], TriagedPacketItem[], TriagedPacketItem[]] = [[], [], []];
  const clusters = packetClusters(input, errataAudit);
  for (const item of input.items) {
    const flags = own(errataAudit.byItemId, item.id) ?? [];
    const cleanStem = item.stem.replace(/\s+/gu, ' ').trim();
    const base = {
      id: item.id, stemPreview: cleanStem.length <= 96 ? cleanStem : `${cleanStem.slice(0, 95)}…`, priorityScore: 0,
      keepReason: null as string | null, strikeReason: null as string | null, duplicateOfId: null as string | null,
      similarity: null as number | null, clusterSize: 1, errataFlags: flags,
      ...compact({ pageNumber: item.pageNumber, numberLabel: item.numberLabel || undefined }),
    };
    if (flags.length) {
      errataMines.push({ ...base, bucket: 'out_of_spec_mine', strikeReason: flags.map(f => `${f.label}：${f.message}`).join('；') });
      continue;
    }
    const match = clusters.get(item);
    const prior = match?.group.first === item ? undefined : match?.group.first;
    const retention = minObservedRetention(item.kcIds ?? [], input.kcMastery ?? {});
    const uncertain = item.kcIds?.some(id => {
      const row = input.kcMastery?.[id];
      return isObservedRow(row) && row.wideInterval;
    });
    const keepReason = [
      item.faultPatternMatched ? '已关联个人错因' : null,
      uncertain ? '考点掌握区间较宽，需复测' :
        retention === null ? '考点保持率未知' : `关联考点最低保持率 ${Math.round(retention * 100)}%`,
      prior ? `题干文字与 ${prior.numberLabel ?? prior.id} 高度相似，请核对原件` : null,
    ].filter(Boolean).join(' · ');
    const entry = {
      ...base, keepReason, duplicateOfId: prior?.id ?? null,
      ...(retention !== null && !uncertain && { observedRetention: retention }),
      clusterSize: match?.group.size ?? 1, similarity: prior ? match!.score : null,
    };
    if (!prior && (item.faultPatternMatched || (retention !== null && retention < 0.75))) mustDo.push({ ...entry, bucket: 'must_do' });
    else selective.push({ ...entry, bucket: 'selective' });
  }
  const examSpecFreshness = examSpec ? assessExamSpecFreshness(examSpec, input.nowIso ?? new Date().toISOString()) : null;
  const reconciliation = buildPacketReconciliation(input, examSpec);
  const preflight = buildPacketPreflight(input, [...mustDo, ...selective], reconciliation);
  return buildTriageResult(
    { packetId: input.packetId, title: input.title, errataAudit, examSpecFreshness, reconciliation, preflight },
    { mustDo, selective, struckOut: [], errataMines },
  );
}

export const allTriagedItems = (r: PacketTriageResult) => [...r.mustDo, ...r.selective, ...r.struckOut, ...r.errataMines];

/** Applies 1-click user keep/skip/restore overrides purely with zero modal friction. */
export function applyTriageUserOverrides(
  result: PacketTriageResult, overrides: Readonly<Record<string, 'keep' | 'skip'>>,
): PacketTriageResult {
  const byBucket: Record<TriageBucket, TriagedPacketItem[]> = { must_do: [], selective: [], skip_redundant: [], out_of_spec_mine: [] };
  for (const item of allTriagedItems(result)) {
    const decision = own(overrides, item.id);
    const next: TriagedPacketItem = decision === 'keep'
      ? { ...item, bucket: 'must_do', keepReason: item.keepReason ?? '已由学习者一键捞回保留。', userOverride: 'keep' }
      : decision === 'skip'
        ? item.errataFlags.length
          ? { ...item, bucket: 'out_of_spec_mine', userOverride: 'skip' }
          : { ...item, bucket: 'skip_redundant', strikeReason: item.strikeReason ?? '已由学习者手动划掉。', userOverride: 'skip' }
        : item;
    byBucket[next.bucket].push(next);
  }
  return buildTriageResult(result, {
    mustDo: byBucket.must_do, selective: byBucket.selective, struckOut: byBucket.skip_redundant, errataMines: byBucket.out_of_spec_mine,
  });
}

export type PacketTriageRecord = {
  readonly base: PacketTriageResult & { readonly teachingBasis?: readonly AssetBasis[] };
  readonly freshness: ExamSpecFreshness | null;
  readonly overrides: Readonly<Record<string, 'keep' | 'skip'>>;
};
export type SavePacketTriageInput = { readonly id: string } & (
  | Pick<PacketTriageRecord, 'base' | 'freshness'>
  | { readonly itemId: string; readonly decision: 'keep' | 'skip' }
);
export const packetTriageType = 'content.packetTriage';
export const savePacketTriageCommand = 'content.savePacketTriage';
export function parsePacketTriageRecord(value: unknown): PacketTriageRecord {
  const rec = value as Partial<PacketTriageRecord> | null;
  if (rec?.base?.methodVersion !== PACKET_TRIAGE_VERSION || !rec.overrides || rec.freshness === undefined) throw new Error('大包划题记录无效。');
  return rec as PacketTriageRecord;
}
