import { cosineSimilarity } from '@mangekyo/kernel';
import { isTopicOutOfSyllabus, type ExamSpecProfile } from './exam-spec.ts';

export const PACKET_TRIAGE_VERSION = 'packet_triage@1' as const;
export const SOURCE_ERRATA_AUDIT_VERSION = 'source_errata_audit@1' as const;

export type TriageBucket = 'must_do' | 'selective' | 'skip_redundant' | 'out_of_spec_mine';
export type ErrataFlagKind = 'wrong_reference_answer' | 'out_of_syllabus' | 'missing_condition';

export type PacketKcMastery = {
  readonly kcId: string;
  readonly state: 'observed' | 'unknown';
  readonly r_now: number;
  readonly n_indep: number;
};

export type PacketQuestionItem = {
  readonly id: string;
  readonly pageNumber?: number | undefined;
  readonly numberLabel?: string | undefined;
  readonly stem: string;
  readonly referenceAnswer?: string | undefined;
  readonly topicTags?: readonly string[] | undefined;
  readonly kcIds?: readonly string[] | undefined;
  readonly embedding?: readonly number[] | undefined;
  readonly difficulty?: 'foundation' | 'standard' | 'challenge' | undefined;
  readonly faultPatternMatched?: boolean | undefined;
};

export type ErrataVerifierResult = {
  readonly verifiedAnswer?: string | undefined;
  readonly matchesReference?: boolean | undefined;
  readonly missingCondition?: boolean | undefined;
  readonly evidenceTrace: string;
};

export type ErrataFlag = {
  readonly itemId: string;
  readonly kind: ErrataFlagKind;
  readonly label: string;
  readonly message: string;
  readonly evidenceTrace: string;
};

export type SourceErrataAuditResult = {
  readonly methodVersion: typeof SOURCE_ERRATA_AUDIT_VERSION;
  readonly flags: readonly ErrataFlag[];
  readonly byItemId: Readonly<Record<string, readonly ErrataFlag[]>>;
};

export type TriagedPacketItem = {
  readonly id: string;
  readonly pageNumber?: number | undefined;
  readonly numberLabel?: string | undefined;
  readonly stemPreview: string;
  readonly bucket: TriageBucket;
  readonly priorityScore: number;
  readonly keepReason: string | null;
  readonly strikeReason: string | null;
  readonly duplicateOfId: string | null;
  readonly similarity: number | null;
  readonly clusterSize: number;
  readonly errataFlags: readonly ErrataFlag[];
  readonly userOverride?: 'keep' | 'skip' | undefined;
};

export type PacketTriageInput = {
  readonly packetId: string;
  readonly title: string;
  readonly items: readonly PacketQuestionItem[];
  readonly kcMastery?: Readonly<Record<string, PacketKcMastery>> | undefined;
  readonly examSpec?: ExamSpecProfile | null | undefined;
  readonly verifierResults?: ReadonlyMap<string, ErrataVerifierResult> | Readonly<Record<string, ErrataVerifierResult>> | undefined;
  readonly targetMustDoMin?: number | undefined;
  readonly targetMustDoMax?: number | undefined;
  readonly shingleThreshold?: number | undefined;
  readonly embeddingThreshold?: number | undefined;
};

export type PacketTriageResult = {
  readonly methodVersion: typeof PACKET_TRIAGE_VERSION;
  readonly packetId: string;
  readonly title: string;
  readonly totalCount: number;
  readonly keptCount: number;
  readonly struckCount: number;
  readonly cutRatio: number;
  readonly mustDo: readonly TriagedPacketItem[];
  readonly selective: readonly TriagedPacketItem[];
  readonly struckOut: readonly TriagedPacketItem[];
  readonly errataMines: readonly TriagedPacketItem[];
  readonly errataAudit: SourceErrataAuditResult;
};

const ERRATA_LABELS: Readonly<Record<ErrataFlagKind, string>> = {
  wrong_reference_answer: '参考答案算错',
  out_of_syllabus: '旧考纲已删超纲题',
  missing_condition: '印漏条件',
};

const MISSING_CONDITION_HINTS = ['条件不足', '缺图', '图略', '印漏', '未给出半径', '未给出质量'];

function normalizeAnswer(raw: string): string {
  return raw.toLowerCase().replace(/[\s,，。；;]+/gu, '').trim();
}

function getVerifier(
  source: PacketTriageInput['verifierResults'],
  id: string,
): ErrataVerifierResult | undefined {
  if (!source) return undefined;
  if (source instanceof Map) return source.get(id);
  return (source as Readonly<Record<string, ErrataVerifierResult>>)[id];
}

export function auditSourceErrata(
  items: readonly PacketQuestionItem[],
  options: {
    readonly examSpec?: ExamSpecProfile | null | undefined;
    readonly verifierResults?: PacketTriageInput['verifierResults'];
  } = {},
): SourceErrataAuditResult {
  const flags: ErrataFlag[] = [];
  const byItemId: Record<string, ErrataFlag[]> = {};
  const pushFlag = (flag: ErrataFlag) => {
    flags.push(flag);
    const list = byItemId[flag.itemId] ?? [];
    list.push(flag);
    byItemId[flag.itemId] = list;
  };

  for (const item of items) {
    const outMatch = isTopicOutOfSyllabus(options.examSpec, item.topicTags ?? [], item.stem);
    if (outMatch.outOfSyllabus) {
      pushFlag({
        itemId: item.id,
        kind: 'out_of_syllabus',
        label: ERRATA_LABELS.out_of_syllabus,
        message: outMatch.reason ?? '题目涉及已删考纲内容，建议直接跳过。',
        evidenceTrace: `exam_spec:${options.examSpec?.region ?? ''}/${options.examSpec?.subject ?? ''}|rule=${outMatch.matchedRule ?? ''}`,
      });
    }

    const verifier = getVerifier(options.verifierResults, item.id);
    if (verifier) {
      if (verifier.missingCondition) {
        pushFlag({
          itemId: item.id,
          kind: 'missing_condition',
          label: ERRATA_LABELS.missing_condition,
          message: '独立验算判定题干缺少唯一求解所需条件，避免死磕废题。',
          evidenceTrace: verifier.evidenceTrace,
        });
      }
      const refAns = item.referenceAnswer?.trim();
      const verAns = verifier.verifiedAnswer?.trim();
      const answerMismatch = verifier.matchesReference === false
        || (Boolean(refAns) && Boolean(verAns) && normalizeAnswer(refAns!) !== normalizeAnswer(verAns!));
      if (answerMismatch) {
        pushFlag({
          itemId: item.id,
          kind: 'wrong_reference_answer',
          label: ERRATA_LABELS.wrong_reference_answer,
          message: verAns && refAns
            ? `独立验算结果为「${verAns}」，与原资料参考答案「${refAns}」冲突。`
            : '独立验算与教辅参考答案不一致，请先核验勿盲信答案。',
          evidenceTrace: verifier.evidenceTrace,
        });
      }
    } else if (MISSING_CONDITION_HINTS.some(hint => item.stem.includes(hint))) {
      pushFlag({
        itemId: item.id,
        kind: 'missing_condition',
        label: ERRATA_LABELS.missing_condition,
        message: '题干包含缺条件/缺图标记，疑似印漏条件。',
        evidenceTrace: 'heuristic:missing_condition_marker',
      });
    }
  }

  return {
    methodVersion: SOURCE_ERRATA_AUDIT_VERSION,
    flags,
    byItemId,
  };
}

function stemShingles(stem: string): Set<string> {
  const norm = stem.toLowerCase().replace(/[\s\p{P}\p{S}\d]+/gu, '');
  const out = new Set<string>();
  if (norm.length <= 3) {
    if (norm) out.add(norm);
    return out;
  }
  for (let i = 0; i <= norm.length - 3; i += 1) {
    out.add(norm.slice(i, i + 3));
  }
  return out;
}

function jaccardSimilarity(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let inter = 0;
  for (const token of left) {
    if (right.has(token)) inter += 1;
  }
  return inter / (left.size + right.size - inter);
}

function isAllSteady(
  kcIds: readonly string[],
  mastery: Readonly<Record<string, PacketKcMastery>>,
): boolean {
  if (kcIds.length === 0) return false;
  return kcIds.every(kcId => {
    const m = mastery[kcId];
    return Boolean(m && m.state === 'observed' && m.r_now >= 0.85 && m.n_indep >= 2);
  });
}

function minRetentionOf(
  kcIds: readonly string[],
  mastery: Readonly<Record<string, PacketKcMastery>>,
): number {
  if (kcIds.length === 0) return 0.6;
  let lowest = 1;
  for (const kcId of kcIds) {
    const m = mastery[kcId];
    const r = m && m.state === 'observed' ? m.r_now : 0.65;
    if (r < lowest) lowest = r;
  }
  return lowest;
}

function stemPreview(stem: string): string {
  const clean = stem.replace(/\s+/gu, ' ').trim();
  return clean.length <= 96 ? clean : `${clean.slice(0, 95)}…`;
}

export function runPacketTriage(input: PacketTriageInput): PacketTriageResult {
  const errataAudit = auditSourceErrata(input.items, {
    examSpec: input.examSpec,
    verifierResults: input.verifierResults,
  });
  const mastery = input.kcMastery ?? {};
  const shingleThreshold = input.shingleThreshold ?? 0.78;
  const embeddingThreshold = input.embeddingThreshold ?? 0.86;
  const targetMax = Math.max(1, input.targetMustDoMax ?? 8);
  const targetMin = Math.min(targetMax, Math.max(1, input.targetMustDoMin ?? 5));

  const shingles = new Map<string, Set<string>>();
  for (const item of input.items) {
    shingles.set(item.id, stemShingles(item.stem));
  }

  const errataMines: TriagedPacketItem[] = [];
  const struckOut: TriagedPacketItem[] = [];
  const canonicals: { item: PacketQuestionItem; clusterSize: number }[] = [];

  for (const item of input.items) {
    const itemFlags = errataAudit.byItemId[item.id] ?? [];
    if (itemFlags.length > 0) {
      errataMines.push({
        id: item.id,
        ...(item.pageNumber !== undefined ? { pageNumber: item.pageNumber } : {}),
        ...(item.numberLabel ? { numberLabel: item.numberLabel } : {}),
        stemPreview: stemPreview(item.stem),
        bucket: 'out_of_spec_mine',
        priorityScore: 0,
        keepReason: null,
        strikeReason: itemFlags.map(f => `${f.label}：${f.message}`).join('；'),
        duplicateOfId: null,
        similarity: null,
        clusterSize: 1,
        errataFlags: itemFlags,
      });
      continue;
    }

    let matchedCanon: { item: PacketQuestionItem; clusterSize: number } | null = null;
    let bestSim = 0;
    for (const candidate of canonicals) {
      let sim = 0;
      if (item.embedding && candidate.item.embedding && item.embedding.length === candidate.item.embedding.length && item.embedding.length > 0) {
        sim = cosineSimilarity(item.embedding, candidate.item.embedding);
        if (sim >= embeddingThreshold && sim > bestSim) {
          bestSim = sim;
          matchedCanon = candidate;
        }
      } else {
        sim = jaccardSimilarity(shingles.get(item.id)!, shingles.get(candidate.item.id)!);
        if (sim >= shingleThreshold && sim > bestSim) {
          bestSim = sim;
          matchedCanon = candidate;
        }
      }
    }

    if (matchedCanon) {
      matchedCanon.clusterSize += 1;
      struckOut.push({
        id: item.id,
        ...(item.pageNumber !== undefined ? { pageNumber: item.pageNumber } : {}),
        ...(item.numberLabel ? { numberLabel: item.numberLabel } : {}),
        stemPreview: stemPreview(item.stem),
        bucket: 'skip_redundant',
        priorityScore: 0,
        keepReason: null,
        strikeReason: `与代表题 ${matchedCanon.item.numberLabel ?? matchedCanon.item.id} 高度同构（相似度 ${(bestSim * 100).toFixed(0)}%），属于重复刷题克隆。`,
        duplicateOfId: matchedCanon.item.id,
        similarity: Number(bestSim.toFixed(3)),
        clusterSize: 1,
        errataFlags: [],
      });
      continue;
    }

    if (isAllSteady(item.kcIds ?? [], mastery)) {
      struckOut.push({
        id: item.id,
        ...(item.pageNumber !== undefined ? { pageNumber: item.pageNumber } : {}),
        ...(item.numberLabel ? { numberLabel: item.numberLabel } : {}),
        stemPreview: stemPreview(item.stem),
        bucket: 'skip_redundant',
        priorityScore: 0,
        keepReason: null,
        strikeReason: '关联考点在 cognition@6.1 已稳定掌握（r_now ≥ 0.85 且独立样本 ≥ 2），无需低效重复刷。',
        duplicateOfId: null,
        similarity: null,
        clusterSize: 1,
        errataFlags: [],
      });
      continue;
    }

    canonicals.push({ item, clusterSize: 1 });
  }

  const inScopeSet = new Set((input.examSpec?.syllabusInScope ?? []).map(s => s.toLowerCase()));
  const scored = canonicals.map(({ item, clusterSize }) => {
    const minR = minRetentionOf(item.kcIds ?? [], mastery);
    const faultBonus = item.faultPatternMatched ? 3 : 0;
    const retentionGap = (1 - minR) * 2.5;
    const specBonus = (item.topicTags ?? []).some(tag => inScopeSet.has(tag.toLowerCase())) ? 1.2 : 0.4;
    const diffBonus = item.difficulty === 'challenge' ? 1.1 : item.difficulty === 'standard' ? 0.6 : 0.2;
    const clusterBonus = Math.min(1.5, (clusterSize - 1) * 0.45);
    const priorityScore = Number((faultBonus + retentionGap + specBonus + diffBonus + clusterBonus).toFixed(3));
    const reasons: string[] = [];
    if (item.faultPatternMatched) reasons.push('直击个人高频错因');
    if (minR < 0.75) reasons.push(`薄弱考点（当前保持率 ${Math.round(minR * 100)}%）`);
    if (clusterSize > 1) reasons.push(`1 道顶 ${clusterSize} 道同型题`);
    if (specBonus > 1) reasons.push('命中地区考纲高频主干');
    if (reasons.length === 0) reasons.push('代表性结构核心题，信息增益居全卷前列');
    return { item, clusterSize, priorityScore, keepReason: reasons.join(' · ') };
  });

  scored.sort((a, b) => b.priorityScore - a.priorityScore);
  const maxKeptForRatio = input.items.length >= 12
    ? Math.max(targetMin, Math.floor(input.items.length * 0.35))
    : input.items.length;
  const mustDoLimit = Math.min(targetMax, maxKeptForRatio, scored.length);
  const selectiveLimit = Math.min(2, Math.max(0, maxKeptForRatio - mustDoLimit));

  const mustDo: TriagedPacketItem[] = [];
  const selective: TriagedPacketItem[] = [];
  for (let idx = 0; idx < scored.length; idx += 1) {
    const entry = scored[idx]!;
    const base = {
      id: entry.item.id,
      ...(entry.item.pageNumber !== undefined ? { pageNumber: entry.item.pageNumber } : {}),
      ...(entry.item.numberLabel ? { numberLabel: entry.item.numberLabel } : {}),
      stemPreview: stemPreview(entry.item.stem),
      priorityScore: entry.priorityScore,
      duplicateOfId: null,
      similarity: null,
      clusterSize: entry.clusterSize,
      errataFlags: [] as readonly ErrataFlag[],
    };
    if (idx < mustDoLimit) {
      mustDo.push({ ...base, bucket: 'must_do', keepReason: entry.keepReason, strikeReason: null });
    } else if (idx < mustDoLimit + selectiveLimit) {
      selective.push({ ...base, bucket: 'selective', keepReason: `可选加练：${entry.keepReason}`, strikeReason: null });
    } else {
      struckOut.push({
        ...base,
        bucket: 'skip_redundant',
        keepReason: null,
        strikeReason: '为守住瘦身预算（聚焦 Top 真骨头），此题次优已折叠，可一键捞回。',
      });
    }
  }

  const totalCount = input.items.length;
  const keptCount = mustDo.length + selective.length;
  const struckCount = struckOut.length + errataMines.length;
  const cutRatio = totalCount === 0 ? 0 : Number((struckCount / totalCount).toFixed(4));
  return {
    methodVersion: PACKET_TRIAGE_VERSION,
    packetId: input.packetId,
    title: input.title,
    totalCount,
    keptCount,
    struckCount,
    cutRatio,
    mustDo,
    selective,
    struckOut,
    errataMines,
    errataAudit,
  };
}

/** Applies 1-click user keep/skip/restore overrides purely with zero modal friction. */
export function applyTriageUserOverrides(
  result: PacketTriageResult,
  overrides: Readonly<Record<string, 'keep' | 'skip'>>,
): PacketTriageResult {
  const all = [...result.mustDo, ...result.selective, ...result.struckOut, ...result.errataMines];
  const mustDo: TriagedPacketItem[] = [];
  const selective: TriagedPacketItem[] = [];
  const struckOut: TriagedPacketItem[] = [];
  const errataMines: TriagedPacketItem[] = [];

  for (const item of all) {
    const decision = overrides[item.id];
    if (decision === 'keep') {
      mustDo.push({
        ...item,
        bucket: 'must_do',
        keepReason: item.keepReason ?? '已由学习者一键捞回保留。',
        userOverride: 'keep',
      });
    } else if (decision === 'skip') {
      const next = { ...item, userOverride: 'skip' as const };
      if (item.errataFlags.length > 0) errataMines.push({ ...next, bucket: 'out_of_spec_mine' });
      else struckOut.push({ ...next, bucket: 'skip_redundant', strikeReason: item.strikeReason ?? '已由学习者手动划掉。' });
    } else if (item.bucket === 'must_do') {
      mustDo.push(item);
    } else if (item.bucket === 'selective') {
      selective.push(item);
    } else if (item.bucket === 'out_of_spec_mine') {
      errataMines.push(item);
    } else {
      struckOut.push(item);
    }
  }

  const totalCount = all.length;
  const keptCount = mustDo.length + selective.length;
  const struckCount = struckOut.length + errataMines.length;
  const cutRatio = totalCount === 0 ? 0 : Number((struckCount / totalCount).toFixed(4));
  return { ...result, totalCount, keptCount, struckCount, cutRatio, mustDo, selective, struckOut, errataMines };
}
