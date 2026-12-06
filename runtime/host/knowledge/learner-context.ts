import { createHash } from 'node:crypto';
import { readCurrentSlotOutcome } from '../../../kernel/src/derivations/revalidate.ts';
import {
  listLiveFactRows,
  readAvailable,
  snapshotFactReaders,
  SURFACE_BLOCK_MASKS,
  type AssembleLearnerContextInput,
  type AssembledLearnerContext,
  type ContextBlockId,
  type ContextSurface,
  type Db,
  type FactId,
  type FactSnapshot,
  type Json,
  type LearnerContextAssemblerPort,
  type LiveFactRow,
  type OmissionLedgerEntry,
  type PrivacyProfile,
  type ReadTransaction,
  type Revision,
  type StalenessWatermarkCheck,
  type Tick,
} from '../../../kernel/src/host-api.ts';
import { applySurfaceMask, type ContextCandidateItem } from '../../../modules/companion/learner-context-assembler.ts';
import { formatPersonaPrompt } from '../../../modules/companion/persona.ts';
import { inferConclusionTier } from '../../../modules/companion/understanding.ts';
import {
  interventionLiftType,
  playbookLiftMethod,
  playbookLiftSlotKey,
  statusFromLift,
  type PlaybookPolarity,
} from '../../../modules/learner/playbook.ts';
import { witness } from '../../../modules/learner/views/memory-evidence.ts';
import { studioLearner, ulidExact } from '../core/identity.ts';
import { listMemoryHolds } from '../research/research-reads.ts';

const CONTEXT_FACT_TYPES = [
  'companion.carePause',
  'companion.persona',
  'companion.claim',
  'companion.mistakeCrystal',
  'companion.memoryAssertion',
  'learner.preference',
  'learner.playbook',
  'plan.goal',
  'activity.studyGoal',
  'plan.rule',
  'content.disciplineContext',
  'content.studyMethodTemplate',
  'content.externalSource',
] as const;

const WATERMARK_RAW_TYPES = new Set(['activity.studyTurn', 'activity.workbookAttempt', 'learner.preference', 'companion.claim']);
const WATERMARK_CONSOLIDATED_TYPES = new Set(['companion.memoryAssertion', 'companion.mistakeCrystal']);
const WATERMARK_ALL_TYPES = [...WATERMARK_RAW_TYPES, ...WATERMARK_CONSOLIDATED_TYPES] as const;

const STATIC_BLOCKS: Partial<Record<string, ContextBlockId>> = {
  'companion.persona': 'B1',
  'learner.preference': 'B2',
  'plan.goal': 'B3',
  'activity.studyGoal': 'B3',
  'plan.rule': 'B3',
  'content.disciplineContext': 'B3',
  'learner.playbook': 'B5',
  'content.studyMethodTemplate': 'B5',
  'content.externalSource': 'B8',
};

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const asRec = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const asStr = (v: unknown, max = 360) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const compareBigIntDesc = (a: string, b: string) => {
  const diff = BigInt(b) - BigInt(a);
  return diff === 0n ? 0 : diff > 0n ? 1 : -1;
};
const compareIdAsc = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function parseContextSurface(raw: string | null | undefined): ContextSurface {
  const candidate = (raw ?? 'copilot').trim();
  return Object.prototype.hasOwnProperty.call(SURFACE_BLOCK_MASKS, candidate) ? (candidate as ContextSurface) : 'copilot';
}

const toSnapshot = (tx: ReadTransaction, row: LiveFactRow): FactSnapshot => ({
  ref: { learner: tx.learner, id: row.id, rev: row.currentRev as Revision },
  type: row.type,
  value: row.data as Json,
  purpose: row.purpose,
  accessEpoch: row.accessEpoch as Tick,
});

function isExpired(data: Record<string, unknown>, nowMs: number): boolean {
  const validUntil = typeof data.valid_until === 'string' ? data.valid_until : typeof data.ttl === 'string' ? data.ttl : undefined;
  if (!validUntil) return false;
  const parsed = Date.parse(validUntil);
  return Number.isFinite(parsed) && parsed <= nowMs;
}

function blockIdForFact(row: Pick<LiveFactRow, 'type' | 'data'>): ContextBlockId | null {
  const mapped = STATIC_BLOCKS[row.type];
  if (mapped) return mapped;
  const d = asRec(row.data);
  if (row.type === 'companion.carePause') return d.active === false || d.resumedAt ? null : 'B0';
  if (row.type === 'companion.claim')
    return d.action === 'forget' ? null : d.category === 'refusal' ? 'B0' : d.authority === 'directive' ? 'B2' : 'B6';
  if (row.type === 'companion.mistakeCrystal') return d.withdrawn || d.cognitive_state === 'resolved' ? null : 'B6';
  if (row.type === 'companion.memoryAssertion') return asRec(d.belief).forgotten === true || d.cognitive_state === 'resolved' ? null : 'B7';
  return null;
}

function candidateFromFact(row: LiveFactRow, blockId: ContextBlockId): ContextCandidateItem | null {
  const d = asRec(row.data);
  const mk = (
    provenance: ContextCandidateItem['provenance'],
    text: string,
    sourceLabel: string,
    priority: number,
    extra: Partial<ContextCandidateItem> = {},
  ): ContextCandidateItem | null =>
    text
      ? {
          blockId,
          factId: row.id,
          rev: row.currentRev,
          epoch: String(row.accessEpoch),
          factType: row.type,
          mode: 'following',
          provenance,
          text,
          sourceLabel,
          priority,
          ...extra,
        }
      : null;

  switch (row.type) {
    case 'companion.carePause':
      return mk('system_guard', asStr(d.reason) || '学习者处于关怀暂停状态，请保持温和并暂缓推送催促。', '关怀暂停', 1);
    case 'companion.persona': {
      let text = '';
      if ('addressAs' in d || 'strictness' in d || 'hintPacing' in d || 'note' in d) {
        try {
          text = formatPersonaPrompt(d);
        } catch {
          text = '';
        }
      }
      const voice = text ? '' : asStr(d.voice) || asStr(d.tone) || asStr(d.name) || asStr(d.summary) || asStr(d.text);
      return mk('learner_declared', text || (voice ? `${voice}(仅调表达,不改防剧透与安全红线)` : ''), '同伴人格', 10, {
        conclusionTier: 'explicit',
      });
    }
    case 'learner.preference': {
      const text = asStr(d.text);
      const scope = asRec(d.scope);
      const hint = [scope.subject, scope.activity, scope.context]
        .filter((x): x is string => typeof x === 'string' && Boolean(x.trim()))
        .join('/');
      const onboarding = Array.isArray(d.tags) && d.tags.includes('onboarding');
      return mk('learner_declared', text ? (hint ? `[${hint}] ${text}` : text) : '', onboarding ? '引导偏好' : '学习偏好', 12, {
        conclusionTier: 'explicit',
        isStyleOnly: true,
      });
    }
    case 'companion.claim': {
      const text = asStr(d.text);
      if (blockId === 'B0') return mk('learner_declared', text, '明确拒绝边界', 2, { conclusionTier: 'explicit' });
      if (blockId === 'B2') return mk('turn_confirmed', text, '对话指令', 14, { conclusionTier: 'explicit', isStyleOnly: false });
      return mk('system_inferred', text, '认知假设', 35, { conclusionTier: 'inductive' });
    }
    case 'plan.goal':
    case 'activity.studyGoal': {
      const title = asStr(d.title) || asStr(d.goal) || asStr(d.name) || asStr(d.target);
      const deadline = asStr(d.deadline) || asStr(d.targetDate);
      return mk('learner_declared', title ? (deadline ? `${title}（截止 ${deadline}）` : title) : '', '学习目标', 20);
    }
    case 'plan.rule':
      return mk('learner_declared', asStr(d.text) || asStr(d.rule) || asStr(d.title) || asStr(d.summary), '计划规则', 22);
    case 'content.disciplineContext':
      return mk(
        'learner_declared',
        [asStr(d.title) || asStr(d.subject) || asStr(d.name), asStr(d.examSpec) || asStr(d.rubric) || asStr(d.summary) || asStr(d.body)]
          .filter(Boolean)
          .join('：'),
        '考纲与评分规则',
        19,
        { isLocalRubricOverlay: true },
      );
    case 'content.studyMethodTemplate': {
      const steps = Array.isArray(d.steps)
        ? d.steps
            .map(s => asStr(asRec(s).title || s, 80))
            .filter(Boolean)
            .slice(0, 4)
        : [];
      return mk('learner_declared', [asStr(d.name) || asStr(d.title), steps.join(' → ')].filter(Boolean).join('：'), '具名学法模板', 30);
    }
    case 'companion.mistakeCrystal':
      return mk('system_inferred', asStr(d.rule) || asStr(d.summary) || asStr(d.text), '错因结晶', 32, { conclusionTier: 'deductive' });
    case 'companion.memoryAssertion': {
      const text = asStr(d.text);
      if (!text) return null;
      const tier = inferConclusionTier({
        kind: typeof d.kind === 'string' ? d.kind : 'observation',
        sticky: d.sticky === true,
        ...(Array.isArray(d.evidence_refs) ? { evidence_refs: d.evidence_refs as { direction?: string }[] } : {}),
        ...(typeof d.conclusion_tier === 'string'
          ? { conclusion_tier: d.conclusion_tier as 'explicit' | 'deductive' | 'inductive' | 'contradiction' }
          : {}),
      });
      return mk('system_inferred', text, tier === 'contradiction' ? '待核验冲突' : '片段记忆', 42, { conclusionTier: tier });
    }
    case 'content.externalSource':
      return mk(
        'external_source',
        [asStr(d.title) || asStr(d.name), asStr(d.summary) || asStr(d.excerpt)].filter(Boolean).join('：'),
        '外部学习来源',
        46,
      );
    default:
      return null;
  }
}

async function listAuthorizedRows(tx: ReadTransaction, types: readonly string[], purposes: readonly string[]): Promise<LiveFactRow[]> {
  const uniquePurposes = purposes.length ? [...new Set(purposes)] : ['teaching'];
  const batches = await Promise.all(uniquePurposes.map(purpose => listLiveFactRows(tx, { types, purpose, order: 'changed_desc' })));
  const byId = new Map<string, LiveFactRow>();
  for (const batch of batches) for (const row of batch) if (!byId.has(row.id)) byId.set(row.id, row);
  return [...byId.values()].sort((a, b) => compareBigIntDesc(a.changedTick, b.changedTick) || compareIdAsc(a.id, b.id));
}

export function createLearnerContextAssembler(tx: ReadTransaction): LearnerContextAssemblerPort {
  return {
    async assemble(input: AssembleLearnerContextInput): Promise<AssembledLearnerContext> {
      const heldFactIds = await listMemoryHolds(tx);
      const nowMs = Date.parse(input.now) || Date.now();
      const mask = SURFACE_BLOCK_MASKS[input.surface];
      const effectivePurposeMask = input.purposeMask.length ? input.purposeMask : mask.defaultPurposeMask;

      const [authorized, allLive, watermarkRows] = await Promise.all([
        listAuthorizedRows(tx, CONTEXT_FACT_TYPES, effectivePurposeMask),
        listLiveFactRows(tx, { types: [...CONTEXT_FACT_TYPES] }),
        listAuthorizedRows(tx, WATERMARK_ALL_TYPES, effectivePurposeMask),
      ]);
      const authorizedIds = new Set(authorized.map(r => r.id));
      const rows = authorized.slice(0, 160);

      const omissionCounts = new Map<string, { blockId: ContextBlockId; cause: 'save_only' | 'purpose_denied'; count: number }>();
      for (const row of allLive) {
        if (authorizedIds.has(row.id) || isExpired(asRec(row.data), nowMs)) continue;
        const blockId = blockIdForFact(row);
        if (!blockId) continue;
        const cause = row.purpose.length === 1 && row.purpose[0] === 'storage' ? 'save_only' : 'purpose_denied';
        const key = `${blockId}:${cause}`;
        const prev = omissionCounts.get(key);
        if (prev) prev.count += 1;
        else omissionCounts.set(key, { blockId, cause, count: 1 });
      }

      const candidates: ContextCandidateItem[] = [];
      const preOmissions: OmissionLedgerEntry[] = [...omissionCounts.values()];
      const playbooks: (ContextCandidateItem & { antiPattern: boolean; pinned: boolean; legacy: boolean })[] = [];
      const factReaders = snapshotFactReaders(tx);

      for (const row of rows) {
        const blockId = blockIdForFact(row);
        if (!blockId) continue;
        const data = asRec(row.data);
        if (isExpired(data, nowMs)) continue;
        if (row.type === 'plan.rule') {
          const examMs = data.kind === 'exam' && typeof data.date === 'string' ? Date.parse(`${data.date}T23:59:59.999Z`) : NaN;
          if (Number.isFinite(examMs) && (examMs < nowMs || examMs - nowMs > 14 * 86_400_000)) continue;
          const expMs = data.kind === 'session' && typeof data.expiresAt === 'string' ? Date.parse(data.expiresAt) : NaN;
          if (Number.isFinite(expMs) && expMs <= nowMs) continue;
        }
        const snapshot = toSnapshot(tx, row);
        if (!(await input.recipientCheck(snapshot))) {
          preOmissions.push({ cause: 'purpose_denied', blockId, count: 1 });
          continue;
        }
        if (row.type === 'learner.playbook') {
          if (heldFactIds.has(row.id)) {
            preOmissions.push({ cause: 'held', blockId, count: 1 });
            continue;
          }
          const recall = await readPlaybookRecall(
            snapshot,
            nowMs,
            async ref => {
              if (heldFactIds.has(ref.id)) return;
              for (const p of effectivePurposeMask) {
                const fact = await readAvailable(() => factReaders(p, () => true).reopen({ ...ref, mode: 'following' }));
                if (fact && (await input.recipientCheck(fact))) return fact;
              }
              return undefined;
            },
            tx,
          );
          if (!recall) {
            preOmissions.push({ cause: 'purpose_denied', blockId, count: 1 });
            continue;
          }
          const { title, steps, counters, basis, antiPattern, pinned, legacy, verified } = recall;
          playbooks.push({
            blockId,
            factId: row.id,
            rev: row.currentRev,
            epoch: String(row.accessEpoch),
            factType: row.type,
            provenance: 'system_inferred',
            basis: basis.map(f => ({ id: f.ref.id, rev: f.ref.rev, epoch: f.accessEpoch, type: f.type, mode: 'following' })),
            text: [asStr(title, 64), steps.slice(0, 3).join('；'), counters.length ? `反例注意：${counters.slice(0, 2).join('；')}` : '']
              .filter(Boolean)
              .join(' · '),
            sourceLabel: pinned ? '你的偏好' : antiPattern ? '避坑经验' : verified ? '已验证学法' : '历史学法',
            conclusionTier: 'deductive',
            isAntiPattern: antiPattern,
            priority: antiPattern ? 23 : 28,
            antiPattern,
            pinned,
            legacy,
          });
          continue;
        }
        const candidate = candidateFromFact(row, blockId);
        if (candidate) candidates.push(candidate);
      }
      const selected = pickPlaybookRecall(playbooks);
      if (selected.length < playbooks.length)
        preOmissions.push({ cause: 'budget', blockId: 'B5', count: playbooks.length - selected.length });
      candidates.push(...selected);

      if (input.currentObject) {
        candidates.push({
          blockId: 'B4',
          provenance: 'learner_declared',
          factId: input.currentObject.id,
          rev: input.currentObject.rev,
          text: `当前学习对象（${input.currentObject.kind} · ${input.currentObject.id}@v${input.currentObject.rev}）`,
          sourceLabel: '当前对象',
          priority: 5,
        });
      }

      if (input.anchorIds?.length) {
        let matched = 0;
        for (const rawId of new Set(input.anchorIds)) {
          if (matched >= 8) break;
          if (!ulidExact.test(rawId)) continue;
          let fact: FactSnapshot | undefined;
          for (const p of effectivePurposeMask) {
            fact = await readAvailable(() => factReaders(p, () => true).fact(rawId as FactId, { mode: 'following' }));
            if (fact) break;
          }
          if (!fact) continue;
          matched += 1;
          if (!(await input.recipientCheck(fact))) continue;
          const d = asRec(fact.value);
          candidates.push({
            blockId: 'B4',
            provenance: 'learner_declared',
            factId: fact.ref.id,
            rev: fact.ref.rev,
            epoch: String(fact.accessEpoch),
            factType: fact.type,
            text: asStr(d.title) || asStr(d.name) || asStr(d.text, 120) || fact.ref.id,
            sourceLabel: '锚定对象',
            priority: 6,
          });
        }
      }

      let rawMax = 0n;
      let consolidatedMax = 0n;
      for (const r of watermarkRows) {
        const t = BigInt(r.createdTick);
        if (WATERMARK_RAW_TYPES.has(r.type) && t > rawMax) rawMax = t;
        if (WATERMARK_CONSOLIDATED_TYPES.has(r.type) && t > consolidatedMax) consolidatedMax = t;
      }
      const staleFallbackUsed = rawMax > consolidatedMax && rawMax > 0n;
      const watermark: readonly StalenessWatermarkCheck[] = [
        {
          scopeKey: 'learner_memory',
          consolidatedTick: String(consolidatedMax),
          latestRawTick: String(rawMax),
          stale: staleFallbackUsed,
        },
      ];

      if (staleFallbackUsed) {
        const freshRaw = watermarkRows
          .filter(
            r => (r.type === 'activity.studyTurn' || r.type === 'activity.workbookAttempt') && BigInt(r.createdTick) > consolidatedMax,
          )
          .sort((a, b) => compareBigIntDesc(a.createdTick, b.createdTick) || compareIdAsc(a.id, b.id))
          .slice(0, 3);
        for (const rRow of freshRaw) {
          if (heldFactIds.has(rRow.id) || !(await input.recipientCheck(toSnapshot(tx, rRow)))) continue;
          const rd = asRec(rRow.data);
          const rawText =
            rRow.type === 'activity.studyTurn'
              ? asStr(rd.answer, 140)
              : Array.isArray(rd.feedback)
                ? rd.feedback
                    .filter(f => asRec(f).result === 'incorrect' || asRec(f).result === 'partial')
                    .map(f => asStr(asRec(f).note || asRec(f).questionId, 60))
                    .filter(Boolean)
                    .slice(0, 2)
                    .join('；')
                : '';
          if (rawText) {
            candidates.push({
              blockId: 'B7',
              provenance: 'learner_declared',
              factId: rRow.id,
              rev: rRow.currentRev,
              epoch: String(rRow.accessEpoch),
              factType: rRow.type,
              text: rawText,
              sourceLabel: '最新原始证据（巩固未追平直读）',
              conclusionTier: 'explicit',
              priority: 36,
            });
          }
        }
      }

      return applySurfaceMask(input.surface, input.privacyProfile, candidates, {
        heldFactIds,
        preOmissions,
        watermark,
        staleFallbackUsed,
        hashFn: sha256,
        ...(input.tokenBudgetOverride !== undefined ? { tokenBudgetOverride: input.tokenBudgetOverride } : {}),
        ...(input.blindRehearsal !== undefined ? { blindRehearsal: input.blindRehearsal } : {}),
      });
    },
  };
}

export async function previewLearnerContext(
  db: Db,
  surfaceRaw: string | null | undefined,
  options?: { readonly privacyProfile?: PrivacyProfile; readonly query?: string },
): Promise<AssembledLearnerContext> {
  const surface = parseContextSurface(surfaceRaw);
  const mask = SURFACE_BLOCK_MASKS[surface];
  return db.snapshot({ learner: studioLearner }, tx =>
    createLearnerContextAssembler(tx).assemble({
      surface,
      privacyProfile: options?.privacyProfile ?? 'standard',
      purposeMask: mask.defaultPurposeMask,
      ...(options?.query ? { query: options.query } : {}),
      recipientCheck: async () => true,
      now: new Date().toISOString(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
      ...(mask.stripPersona ? { blindRehearsal: true } : {}),
    }),
  );
}

const recallTextList = (value: unknown) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())) : [];

export async function readPlaybookEvidence(tx: ReadTransaction, snapshot: FactSnapshot) {
  const data = asRec(snapshot.value);
  if (typeof data.version !== 'number') return;
  const slot = await readCurrentSlotOutcome<{
    playbookId: string;
    version: number;
    strategyId: string;
    polarity: unknown;
    summary?: unknown;
    verificationRefs?: unknown;
  }>(
    tx,
    { learner: tx.learner, type: interventionLiftType, key: playbookLiftSlotKey(snapshot.ref.id, data.version) },
    playbookLiftMethod,
    'background-research',
  );
  if (slot?.outcome.kind !== 'value') return;
  const v = slot.outcome.value;
  if (
    v.playbookId === snapshot.ref.id &&
    v.version === data.version &&
    v.strategyId === data.strategyId &&
    v.polarity === data.polarity &&
    v.summary &&
    Array.isArray(v.verificationRefs) &&
    v.verificationRefs.length
  ) {
    return { id: slot.id, summary: asRec(v.summary), verificationRefs: v.verificationRefs.map(witness) };
  }
  return undefined;
}

export async function readPlaybookRecall(
  snapshot: FactSnapshot,
  nowMs: number,
  reopen: (ref: ReturnType<typeof witness>) => Promise<FactSnapshot | undefined>,
  tx?: ReadTransaction,
  trialConcepts: readonly string[] = [],
) {
  const data = asRec(snapshot.value);
  const governance = asRec(data.governance);
  const legacy = data.polarity === undefined;
  const pinned = governance.learnerPin === true;
  const expires = typeof governance.ttlUntil === 'string' ? Date.parse(governance.ttlUntil) : Infinity;
  if (
    data.withdrawn === true ||
    (legacy && data.status === 'demoted') ||
    data.status === 'disputed' ||
    data.status === 'retired' ||
    (!pinned && governance.sticky !== true && !(expires > nowMs))
  )
    return;
  const counters = recallTextList(data.counterexamples);
  const steps = recallTextList(data.action_how ?? data.strategy_steps);
  const antiPattern = data.polarity === 'anti_pattern' || (legacy && counters.length > 0);
  if (!legacy && data.polarity !== 'anti_pattern' && data.polarity !== 'effective') return;
  const evidence = !legacy && tx ? await readPlaybookEvidence(tx, snapshot) : undefined;
  const status = legacy ? data.status : statusFromLift(data.polarity as PlaybookPolarity, evidence?.summary.verdict);
  const verified = status === 'verified';
  const trial =
    !antiPattern &&
    status === 'candidate' &&
    (data.status === 'candidate' || data.status === undefined) &&
    ['system_distilled', 'merged'].includes(String(asRec(data.dedup_meta).origin)) &&
    recallTextList(asRec(data.scope).triggerConcepts).some(concept => trialConcepts.includes(concept));
  if ((!legacy && !pinned && !verified && !trial) || (!steps.length && !counters.length)) return;
  const refs = asRec(data.reflection).evidence_refs ?? data.evidence_refs;
  if (!legacy && (!Array.isArray(refs) || !refs.length)) return;
  const basis: FactSnapshot[] = [];
  for (const raw of [...(Array.isArray(refs) ? refs : []), ...(evidence?.verificationRefs ?? [])]) {
    let ref: ReturnType<typeof witness>;
    try {
      ref = witness(raw);
    } catch {
      return;
    }
    const fact = await readAvailable(() => reopen(ref));
    if (!fact || fact.ref.rev !== ref.rev || fact.accessEpoch !== ref.accessEpoch) return;
    basis.push(fact);
  }
  const title = typeof data.strategyId === 'string' ? data.strategyId.trim() : '';
  return { title, steps, counters, basis, antiPattern, verified, pinned, legacy, status, trial: trial && !pinned };
}

export function pickPlaybookRecall<T extends { antiPattern: boolean; pinned: boolean; legacy: boolean; trial?: boolean }>(
  entries: readonly T[],
): T[] {
  const prioritized = entries.filter(entry => !entry.trial).sort((a, b) => Number(b.pinned) - Number(a.pinned));
  const trial = entries.find(entry => entry.trial);
  if (trial && prioritized.filter(entry => !entry.antiPattern && entry.pinned).length < 3) {
    const index = prioritized.findIndex(entry => !entry.pinned);
    prioritized.splice(index < 0 ? prioritized.length : index, 0, trial);
  }
  if (prioritized.every(entry => entry.legacy)) return prioritized.slice(0, 5);
  return [...prioritized.filter(entry => entry.antiPattern).slice(0, 2), ...prioritized.filter(entry => !entry.antiPattern).slice(0, 3)];
}
