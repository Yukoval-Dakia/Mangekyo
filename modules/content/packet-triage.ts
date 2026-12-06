import { defineCommand, defineFact, factId, isFactNotFound, type FactWrite, type Json } from '@mangekyo/kernel';
import { pushMapValue } from './views/content-guard.ts';
import { isTopicOutOfSyllabus, type ExamSpecFreshness, type ExamSpecProfile } from './exam-spec.ts';
import { compact } from './views/parse.ts';

export const PACKET_TRIAGE_VERSION = 'packet_triage@1' as const;
export const SOURCE_ERRATA_AUDIT_VERSION = 'source_errata_audit@1' as const;

export type TriageBucket = 'must_do' | 'selective' | 'skip_redundant' | 'out_of_spec_mine';
export type ErrataFlagKind = 'wrong_reference_answer' | 'out_of_syllabus' | 'missing_condition';
export type PacketKcMastery = { readonly kcId: string } & (
  | { readonly state: 'observed'; readonly r_now: number; readonly n_indep: number }
  | { readonly state: 'unknown'; readonly r_now?: number; readonly n_indep?: number }
);
export type PacketQuestionItem = {
  readonly id: string; readonly pageNumber?: number | undefined; readonly numberLabel?: string | undefined;
  readonly stem: string; readonly referenceAnswer?: string | undefined;
  readonly topicTags?: readonly string[] | undefined; readonly kcIds?: readonly string[] | undefined;
  readonly embedding?: readonly number[] | undefined;
  readonly difficulty?: 'foundation' | 'standard' | 'challenge' | undefined;
  readonly faultPatternMatched?: boolean | undefined;
};
export type ErrataVerifierResult = {
  readonly verifiedAnswer?: string | undefined; readonly matchesReference?: boolean | undefined;
  readonly missingCondition?: boolean | undefined; readonly evidenceTrace: string;
};
export type ErrataFlag = { readonly itemId: string; readonly kind: ErrataFlagKind; readonly label: string; readonly message: string; readonly evidenceTrace: string };
export type SourceErrataAuditResult = {
  readonly methodVersion: typeof SOURCE_ERRATA_AUDIT_VERSION; readonly flags: readonly ErrataFlag[];
  readonly byItemId: Readonly<Record<string, readonly ErrataFlag[]>>;
};
export type TriagedPacketItem = {
  readonly id: string; readonly pageNumber?: number | undefined; readonly numberLabel?: string | undefined;
  readonly stemPreview: string; readonly bucket: TriageBucket; readonly priorityScore: number;
  readonly keepReason: string | null; readonly strikeReason: string | null;
  readonly duplicateOfId: string | null; readonly similarity: number | null;
  readonly clusterSize: number; readonly errataFlags: readonly ErrataFlag[];
  readonly userOverride?: 'keep' | 'skip' | undefined;
};
export type PacketTriageInput = {
  readonly packetId: string; readonly title: string; readonly items: readonly PacketQuestionItem[];
  readonly kcMastery?: Readonly<Record<string, PacketKcMastery>> | undefined;
  readonly examSpec?: ExamSpecProfile | null | undefined;
  readonly verifierResults?: ReadonlyMap<string, ErrataVerifierResult> | Readonly<Record<string, ErrataVerifierResult>> | undefined;
  readonly targetMustDoMin?: number | undefined; readonly targetMustDoMax?: number | undefined;
  readonly shingleThreshold?: number | undefined; readonly embeddingThreshold?: number | undefined;
};
export type PacketTriageResult = {
  readonly methodVersion: typeof PACKET_TRIAGE_VERSION; readonly packetId: string; readonly title: string;
  readonly totalCount: number; readonly keptCount: number; readonly struckCount: number; readonly cutRatio: number;
  readonly mustDo: readonly TriagedPacketItem[]; readonly selective: readonly TriagedPacketItem[];
  readonly struckOut: readonly TriagedPacketItem[]; readonly errataMines: readonly TriagedPacketItem[];
  readonly errataAudit: SourceErrataAuditResult;
};

const ERRATA_LABELS: Readonly<Record<ErrataFlagKind, string>> = {
  wrong_reference_answer: '参考答案算错', out_of_syllabus: '旧考纲已删超纲题', missing_condition: '印漏条件',
};
const own = <V>(map: Readonly<Record<string, V>> | undefined, key: string): V | undefined =>
  map && Object.hasOwn(map, key) ? map[key] : undefined;

export function auditSourceErrata(
  items: readonly PacketQuestionItem[],
  options: { readonly examSpec?: ExamSpecProfile | null | undefined; readonly verifierResults?: PacketTriageInput['verifierResults'] } = {},
): SourceErrataAuditResult {
  const flags: ErrataFlag[] = [];
  const byItemId = new Map<string, ErrataFlag[]>();
  const add = (itemId: string, kind: ErrataFlagKind, message: string, evidenceTrace: string) => {
    const flag: ErrataFlag = { itemId, kind, label: ERRATA_LABELS[kind], message, evidenceTrace };
    flags.push(flag);
    pushMapValue(byItemId, itemId, flag);
  };
  const { examSpec, verifierResults } = options;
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
      const refAns = item.referenceAnswer?.trim();
      const verAns = verifier.verifiedAnswer?.trim();
      add(item.id, 'wrong_reference_answer',
        verAns && refAns ? `独立验算结果为「${verAns}」，与原资料参考答案「${refAns}」冲突。` : '独立验算与教辅参考答案不一致，请先核验勿盲信答案。',
        verifier.evidenceTrace);
    }
  }
  return { methodVersion: SOURCE_ERRATA_AUDIT_VERSION, flags, byItemId: Object.fromEntries(byItemId) };
}

function minObservedRetention(kcIds: readonly string[], mastery: Readonly<Record<string, PacketKcMastery>>): number | null {
  if (!kcIds.length) return null;
  let minimum = 1;
  for (const id of kcIds) {
    const row = mastery[id];
    if (row?.state !== 'observed' || !Number.isSafeInteger(row.n_indep) || row.n_indep < 2 || !Number.isFinite(row.r_now) || row.r_now < 0 || row.r_now > 1) return null;
    minimum = Math.min(minimum, row.r_now);
  }
  return minimum;
}

function buildTriageResult(
  header: Pick<PacketTriageResult, 'packetId' | 'title' | 'errataAudit'>,
  buckets: Pick<PacketTriageResult, 'mustDo' | 'selective' | 'struckOut' | 'errataMines'>,
): PacketTriageResult {
  const keptCount = buckets.mustDo.length + buckets.selective.length;
  const struckCount = buckets.struckOut.length + buckets.errataMines.length;
  const totalCount = keptCount + struckCount;
  return {
    methodVersion: PACKET_TRIAGE_VERSION, ...header, totalCount, keptCount, struckCount,
    cutRatio: totalCount === 0 ? 0 : Number((struckCount / totalCount).toFixed(4)), ...buckets,
  };
}

export function runPacketTriage(input: PacketTriageInput): PacketTriageResult {
  const errataAudit = auditSourceErrata(input.items, { examSpec: input.examSpec, verifierResults: input.verifierResults });
  const mustDo: TriagedPacketItem[] = [];
  const selective: TriagedPacketItem[] = [];
  const errataMines: TriagedPacketItem[] = [];
  const firstByStem = new Map<string, PacketQuestionItem>();
  for (const item of input.items) {
    const flags = own(errataAudit.byItemId, item.id) ?? [];
    const cleanStem = item.stem.replace(/\s+/gu, ' ').trim();
    const base = compact({
      id: item.id, pageNumber: item.pageNumber, numberLabel: item.numberLabel || undefined,
      stemPreview: cleanStem.length <= 96 ? cleanStem : `${cleanStem.slice(0, 95)}…`,
      priorityScore: 0, keepReason: null as string | null, strikeReason: null as string | null,
      duplicateOfId: null as string | null, similarity: null as number | null, clusterSize: 1, errataFlags: flags,
    });
    if (flags.length) {
      errataMines.push({ ...base, bucket: 'out_of_spec_mine', strikeReason: flags.map(f => `${f.label}：${f.message}`).join('；') });
      continue;
    }
    const stem = item.stem.trim();
    const prior = stem ? firstByStem.get(stem) : undefined;
    if (stem && !prior) firstByStem.set(stem, item);
    const retention = minObservedRetention(item.kcIds ?? [], input.kcMastery ?? {});
    const keepReason = [
      item.faultPatternMatched ? '已关联个人错因' : null,
      retention === null ? '考点保持率未知' : `关联考点最低保持率 ${Math.round(retention * 100)}%`,
      prior ? `题干文字与 ${prior.numberLabel ?? prior.id} 相同，请核对原件` : null,
    ].filter(Boolean).join(' · ');
    const entry = { ...base, keepReason, duplicateOfId: prior?.id ?? null, similarity: prior ? 1 : null };
    if (!prior && (item.faultPatternMatched || (retention !== null && retention < 0.75))) mustDo.push({ ...entry, bucket: 'must_do' });
    else selective.push({ ...entry, bucket: 'selective' });
  }
  return buildTriageResult({ packetId: input.packetId, title: input.title, errataAudit }, { mustDo, selective, struckOut: [], errataMines });
}

/** Applies 1-click user keep/skip/restore overrides purely with zero modal friction. */
export function applyTriageUserOverrides(result: PacketTriageResult, overrides: Readonly<Record<string, 'keep' | 'skip'>>): PacketTriageResult {
  const byBucket: Record<TriageBucket, TriagedPacketItem[]> = { must_do: [], selective: [], skip_redundant: [], out_of_spec_mine: [] };
  for (const item of [...result.mustDo, ...result.selective, ...result.struckOut, ...result.errataMines]) {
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
  return buildTriageResult(
    { packetId: result.packetId, title: result.title, errataAudit: result.errataAudit },
    { mustDo: byBucket.must_do, selective: byBucket.selective, struckOut: byBucket.skip_redundant, errataMines: byBucket.out_of_spec_mine },
  );
}

export type PacketTriageRecord = {
  readonly base: PacketTriageResult; readonly freshness: ExamSpecFreshness | null;
  readonly overrides: Readonly<Record<string, 'keep' | 'skip'>>;
};

export const packetTriageFact = defineFact({
  type: 'content.packetTriage',
  schema: { parse(value: unknown): PacketTriageRecord {
    const rec = value as Partial<PacketTriageRecord> | null;
    if (rec?.base?.methodVersion !== PACKET_TRIAGE_VERSION || !rec.overrides || rec.freshness === undefined) throw new Error('大包划题记录无效。');
    return rec as PacketTriageRecord;
  } },
});

type SaveTriage = { readonly id: string } & (Pick<PacketTriageRecord, 'base' | 'freshness'> | { readonly itemId: string; readonly decision: 'keep' | 'skip' });

export const savePacketTriageCommand = defineCommand({
  type: 'content.savePacketTriage', requiredPurpose: 'storage', destructive: true,
  schema: { parse(input: unknown): SaveTriage {
    const change = input as SaveTriage;
    factId(change.id);
    if ('base' in change) packetTriageFact.schema.parse({ ...change, overrides: {} });
    else if (!change.itemId || (change.decision !== 'keep' && change.decision !== 'skip')) throw new Error('划题选择无效。');
    return change;
  } },
  async write(ctx, change): Promise<readonly FactWrite[]> {
    const id = factId(change.id);
    const fact = await ctx.read.fact(id, { mode: 'following' }).catch(error => {
      if (isFactNotFound(error)) return null;
      throw error;
    });
    if (fact && fact.type !== packetTriageFact.type) throw new Error('划题记录类型无效。');
    const previous = fact ? packetTriageFact.schema.parse(fact.value) : null;
    let next: PacketTriageRecord;
    if ('base' in change) {
      next = { base: change.base, freshness: change.freshness, overrides: previous?.overrides ?? {} };
    } else {
      if (!previous || ![previous.base.mustDo, previous.base.selective, previous.base.struckOut, previous.base.errataMines]
        .some(items => items.some(item => item.id === change.itemId))) return [];
      next = { ...previous, overrides: { ...previous.overrides, [change.itemId]: change.decision } };
    }
    const data = next as unknown as Json;
    return fact ? [{ kind: 'correct', id, expectedRev: fact.ref.rev, data }]
      : [{ kind: 'create', id, factType: packetTriageFact.type, purpose: ['storage'], data }];
  },
});
