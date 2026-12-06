import { createHash } from 'node:crypto';
import {
  SURFACE_BLOCK_MASKS,
  readAvailable,
  snapshotFactReaders,
  type AssembleLearnerContextInput,
  type AssembledLearnerContext,
  type ContextBlockId,
  type ContextSurface,
  type Db,
  type FactId,
  type FactSnapshot,
  type Json,
  type LearnerContextAssemblerPort,
  type OmissionLedgerEntry,
  type PrivacyProfile,
  type ReadTransaction,
  type Revision,
  type StalenessWatermarkCheck,
  type Tick,
} from '../../kernel/src/host-api.ts';
import {
  applySurfaceMask,
  type ContextCandidateItem,
} from '../../modules/companion/learner-context-assembler.ts';
import { listMemoryHolds } from '../../modules/companion/memory-keypoints.ts';
import { formatPersonaPrompt } from '../../modules/companion/persona.ts';
import { inferConclusionTier } from '../../modules/companion/understanding.ts';
import { studioLearner } from '../host-core/identity.ts';
import { pickPlaybookRecall, readPlaybookRecall } from './playbook-recall.ts';

type RawContextFactRow = {
  id: string;
  type: string;
  rev: number;
  access_epoch: string;
  purpose: string[];
  data: unknown;
  created_tick: string;
};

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

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

const asRec = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const asStr = (value: unknown, max = 360): string =>
  typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';

function isSurface(value: string): value is ContextSurface {
  return Object.prototype.hasOwnProperty.call(SURFACE_BLOCK_MASKS, value);
}

export function parseContextSurface(raw: string | null | undefined): ContextSurface {
  const candidate = (raw ?? 'copilot').trim();
  return isSurface(candidate) ? candidate : 'copilot';
}

const AUTHORIZED_FACT_JOIN = `FROM facts f JOIN fact_revs r ON (r.learner_id, r.fact_id, r.rev) = (f.learner_id, f.id, f.current_rev)`;
const NOT_TOMBSTONED = `NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id = f.learner_id AND t.kind = 'fact' AND t.id = f.id)`;
const FACT_SELECT = `SELECT f.id, f.type, f.current_rev AS rev, f.access_epoch::text AS access_epoch, f.purpose, r.data, f.created_tick::text AS created_tick ${AUTHORIZED_FACT_JOIN}`;
const authorizedWhere = (purposeParam: string) =>
  `f.learner_id = $1 AND f.retracted_rev IS NULL AND f.purpose && ${purposeParam}::text[] AND r.purpose && ${purposeParam}::text[] AND r.kind = 'value' AND ${NOT_TOMBSTONED}`;

function toSnapshot(tx: ReadTransaction, row: RawContextFactRow): FactSnapshot {
  return {
    ref: {
      learner: tx.learner,
      id: row.id as FactId,
      rev: row.rev as Revision,
    },
    type: row.type,
    value: row.data as Json,
    purpose: row.purpose,
    accessEpoch: String(row.access_epoch) as Tick,
  };
}

function isExpired(data: Record<string, unknown>, nowMs: number): boolean {
  const validUntil = typeof data.valid_until === 'string' ? data.valid_until : typeof data.ttl === 'string' ? data.ttl : undefined;
  if (!validUntil) return false;
  const parsed = Date.parse(validUntil);
  return Number.isFinite(parsed) && parsed <= nowMs;
}

function blockIdForFact(row: RawContextFactRow): ContextBlockId | null {
  const d = asRec(row.data);
  switch (row.type) {
    case 'companion.carePause':
      return d.active === false || d.resumedAt ? null : 'B0';
    case 'companion.persona':
      return 'B1';
    case 'learner.preference':
      return 'B2';
    case 'companion.claim': {
      if (d.action === 'forget') return null;
      if (d.category === 'refusal') return 'B0';
      if (d.authority === 'directive') return 'B2';
      return 'B6';
    }
    case 'plan.goal':
    case 'activity.studyGoal':
    case 'plan.rule':
    case 'content.disciplineContext':
      return 'B3';
    case 'learner.playbook':
    case 'content.studyMethodTemplate':
      return 'B5';
    case 'companion.mistakeCrystal':
      return d.withdrawn || d.cognitive_state === 'resolved' ? null : 'B6';
    case 'companion.memoryAssertion': {
      const belief = asRec(d.belief);
      if (belief.forgotten === true || d.cognitive_state === 'resolved') return null;
      return 'B7';
    }
    case 'content.externalSource':
      return 'B8';
    default:
      return null;
  }
}

function candidateFromFact(row: RawContextFactRow, blockId: ContextBlockId): ContextCandidateItem | null {
  const d = asRec(row.data);
  const base = {
    blockId,
    factId: row.id,
    rev: row.rev,
    epoch: String(row.access_epoch),
    factType: row.type,
    mode: 'following' as const,
  };
  switch (row.type) {
    case 'companion.carePause': {
      const reason = asStr(d.reason) || '学习者处于关怀暂停状态，请保持温和并暂缓推送催促。';
      return { ...base, provenance: 'system_guard', text: reason, sourceLabel: '关怀暂停', priority: 1 };
    }
    case 'companion.persona': {
      let text = '';
      if ('addressAs' in d || 'strictness' in d || 'hintPacing' in d || 'note' in d) {
        try { text = formatPersonaPrompt(d); } catch { text = ''; }
      }
      if (!text) {
        const voice = asStr(d.voice) || asStr(d.tone) || asStr(d.name) || asStr(d.summary) || asStr(d.text);
        if (!voice) return null;
        text = `${voice}(仅调表达,不改防剧透与安全红线)`;
      }
      return { ...base, provenance: 'learner_declared', text, sourceLabel: '同伴人格', conclusionTier: 'explicit', priority: 10 };
    }
    case 'learner.preference': {
      const text = asStr(d.text);
      if (!text) return null;
      const tags = Array.isArray(d.tags) ? d.tags.filter((t): t is string => typeof t === 'string') : [];
      const scope = asRec(d.scope);
      const scopeHint = [scope.subject, scope.activity, scope.context].filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).join('/');
      return {
        ...base,
        provenance: 'learner_declared',
        text: scopeHint ? `[${scopeHint}] ${text}` : text,
        sourceLabel: tags.includes('onboarding') ? '引导偏好' : '学习偏好',
        conclusionTier: 'explicit',
        isStyleOnly: true,
        priority: 12,
      };
    }
    case 'companion.claim': {
      const text = asStr(d.text);
      if (!text) return null;
      if (blockId === 'B0') {
        return { ...base, provenance: 'learner_declared', text, sourceLabel: '明确拒绝边界', conclusionTier: 'explicit', priority: 2 };
      }
      if (blockId === 'B2') {
        return { ...base, provenance: 'turn_confirmed', text, sourceLabel: '对话指令', conclusionTier: 'explicit', isStyleOnly: false, priority: 14 };
      }
      return { ...base, provenance: 'system_inferred', text, sourceLabel: '认知假设', conclusionTier: 'inductive', priority: 35 };
    }
    case 'plan.goal':
    case 'activity.studyGoal': {
      const title = asStr(d.title) || asStr(d.goal) || asStr(d.name) || asStr(d.target);
      const deadline = asStr(d.deadline) || asStr(d.targetDate);
      if (!title) return null;
      return {
        ...base,
        provenance: 'learner_declared',
        text: deadline ? `${title}（截止 ${deadline}）` : title,
        sourceLabel: '学习目标',
        priority: 20,
      };
    }
    case 'plan.rule': {
      const text = asStr(d.text) || asStr(d.rule) || asStr(d.title) || asStr(d.summary);
      if (!text) return null;
      return { ...base, provenance: 'learner_declared', text, sourceLabel: '计划规则', priority: 22 };
    }
    case 'content.disciplineContext': {
      const title = asStr(d.title) || asStr(d.subject) || asStr(d.name);
      const spec = asStr(d.examSpec) || asStr(d.rubric) || asStr(d.summary) || asStr(d.body);
      const text = [title, spec].filter(Boolean).join('：');
      if (!text) return null;
      return { ...base, provenance: 'learner_declared', text, sourceLabel: '考纲与评分规则', isLocalRubricOverlay: true, priority: 19 };
    }
    case 'content.studyMethodTemplate': {
      const name = asStr(d.name) || asStr(d.title);
      const steps = Array.isArray(d.steps) ? d.steps.map(s => asStr(asRec(s).title || s, 80)).filter(Boolean).slice(0, 4) : [];
      if (!name && !steps.length) return null;
      return {
        ...base,
        provenance: 'learner_declared',
        text: [name, steps.join(' → ')].filter(Boolean).join('：'),
        sourceLabel: '具名学法模板',
        priority: 30,
      };
    }
    case 'companion.mistakeCrystal': {
      const rule = asStr(d.rule) || asStr(d.summary) || asStr(d.text);
      if (!rule) return null;
      return { ...base, provenance: 'system_inferred', text: rule, sourceLabel: '错因结晶', conclusionTier: 'deductive', priority: 32 };
    }
    case 'companion.memoryAssertion': {
      const text = asStr(d.text);
      if (!text) return null;
      const tier = inferConclusionTier({
        kind: typeof d.kind === 'string' ? d.kind : 'observation',
        sticky: d.sticky === true,
        ...(Array.isArray(d.evidence_refs) ? { evidence_refs: d.evidence_refs as { direction?: string }[] } : {}),
        ...(typeof d.conclusion_tier === 'string' ? { conclusion_tier: d.conclusion_tier as 'explicit' | 'deductive' | 'inductive' | 'contradiction' } : {}),
      });
      return { ...base, provenance: 'system_inferred', text, sourceLabel: tier === 'contradiction' ? '待核验冲突' : '片段记忆', conclusionTier: tier, priority: 42 };
    }
    case 'content.externalSource': {
      const title = asStr(d.title) || asStr(d.name);
      const excerpt = asStr(d.summary) || asStr(d.excerpt);
      const text = [title, excerpt].filter(Boolean).join('：');
      if (!text) return null;
      return { ...base, provenance: 'external_source', text, sourceLabel: '外部学习来源', priority: 46 };
    }
    default:
      return null;
  }
}

async function readStalenessWatermark(
  tx: ReadTransaction,
  allowedPurposes: readonly string[] = ['teaching', 'all'],
): Promise<{ readonly watermark: readonly StalenessWatermarkCheck[]; readonly staleFallbackUsed: boolean }> {
  const purposes = allowedPurposes.length ? [...new Set([...allowedPurposes, 'all'])] : ['teaching', 'all'];
  const guard = authorizedWhere('$2');
  const { rows: [ticks] } = await tx.query<{ raw_tick: string | null; consolidated_tick: string | null }>(
    `SELECT
       (SELECT MAX(f.created_tick)::text ${AUTHORIZED_FACT_JOIN}
        WHERE ${guard} AND f.type IN ('activity.studyTurn','activity.workbookAttempt','learner.preference','companion.claim')) AS raw_tick,
       (SELECT MAX(f.created_tick)::text ${AUTHORIZED_FACT_JOIN}
        WHERE ${guard} AND f.type IN ('companion.memoryAssertion','companion.mistakeCrystal')) AS consolidated_tick`,
    [tx.learner, purposes],
  );
  const latestRawTick = ticks?.raw_tick ?? '0';
  const consolidatedTick = ticks?.consolidated_tick ?? '0';
  const stale = BigInt(latestRawTick) > BigInt(consolidatedTick) && BigInt(latestRawTick) > 0n;
  return {
    watermark: [{ scopeKey: 'learner_memory', consolidatedTick, latestRawTick, stale }],
    staleFallbackUsed: stale,
  };
}

export function createLearnerContextAssembler(tx: ReadTransaction): LearnerContextAssemblerPort {
  return {
    async assemble(input: AssembleLearnerContextInput): Promise<AssembledLearnerContext> {
      const heldFactIds = await listMemoryHolds(tx);
      const nowMs = Date.parse(input.now) || Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const mask = SURFACE_BLOCK_MASKS[input.surface];
      const effectivePurposeMask = input.purposeMask.length ? input.purposeMask : mask.defaultPurposeMask;
      const allowedPurposes = [...new Set([...effectivePurposeMask, 'all'])];

      const { rows } = await tx.query<RawContextFactRow>(
        `${FACT_SELECT}
         WHERE ${authorizedWhere('$3')} AND f.type = ANY($2::text[])
         ORDER BY r.tick DESC, f.id ASC
         LIMIT 160`,
        [tx.learner, [...CONTEXT_FACT_TYPES], allowedPurposes],
      );

      const { rows: omittedRows } = await tx.query<{
        block_id: ContextBlockId | null;
        cause: 'save_only' | 'purpose_denied';
        cnt: number;
      }>(
        `SELECT
           CASE
             WHEN f.type = 'companion.carePause' THEN CASE WHEN COALESCE(r.data->>'active', 'true') = 'false' OR NULLIF(COALESCE(r.data->>'resumedAt', ''), '') IS NOT NULL THEN NULL ELSE 'B0' END
             WHEN f.type = 'companion.persona' THEN 'B1'
             WHEN f.type = 'learner.preference' THEN 'B2'
             WHEN f.type = 'companion.claim' THEN CASE WHEN r.data->>'action' = 'forget' THEN NULL WHEN r.data->>'category' = 'refusal' THEN 'B0' WHEN r.data->>'authority' = 'directive' THEN 'B2' ELSE 'B6' END
             WHEN f.type IN ('plan.goal', 'activity.studyGoal', 'plan.rule', 'content.disciplineContext') THEN 'B3'
             WHEN f.type IN ('learner.playbook', 'content.studyMethodTemplate') THEN 'B5'
             WHEN f.type = 'companion.mistakeCrystal' THEN CASE WHEN r.data->>'withdrawn' = 'true' OR r.data->>'cognitive_state' = 'resolved' THEN NULL ELSE 'B6' END
             WHEN f.type = 'companion.memoryAssertion' THEN CASE WHEN r.data->'belief'->>'forgotten' = 'true' OR r.data->>'cognitive_state' = 'resolved' THEN NULL ELSE 'B7' END
             WHEN f.type = 'content.externalSource' THEN 'B8'
           END AS block_id,
           CASE WHEN f.purpose = ARRAY['storage']::text[] THEN 'save_only' ELSE 'purpose_denied' END AS cause,
           count(*)::int AS cnt
         ${AUTHORIZED_FACT_JOIN}
         WHERE f.learner_id = $1 AND f.retracted_rev IS NULL AND f.type = ANY($2::text[]) AND r.kind = 'value'
           AND NOT (f.purpose && $3::text[] AND r.purpose && $3::text[]) AND ${NOT_TOMBSTONED}
           AND NOT (COALESCE(r.data->>'valid_until', r.data->>'ttl') IS NOT NULL
             AND pg_input_is_valid(COALESCE(r.data->>'valid_until', r.data->>'ttl'), 'timestamptz')
             AND COALESCE(r.data->>'valid_until', r.data->>'ttl')::timestamptz <= $4::timestamptz)
         GROUP BY 1, 2`,
        [tx.learner, [...CONTEXT_FACT_TYPES], allowedPurposes, nowIso],
      );

      const candidates: ContextCandidateItem[] = [];
      const preOmissions: OmissionLedgerEntry[] = omittedRows
        .filter((row): row is { block_id: ContextBlockId; cause: 'save_only' | 'purpose_denied'; cnt: number } => Boolean(row.block_id) && row.cnt > 0)
        .map(row => ({ cause: row.cause, blockId: row.block_id, count: row.cnt }));
      const playbooks: (ContextCandidateItem & { antiPattern: boolean; pinned: boolean; legacy: boolean })[] = [];
      const factReaders = snapshotFactReaders(tx);

      for (const row of rows) {
        const blockId = blockIdForFact(row);
        if (!blockId) continue;
        const data = asRec(row.data);
        if (isExpired(data, nowMs)) continue;
        if (row.type === 'plan.rule' && data.kind === 'exam' && typeof data.date === 'string') {
          const examMs = Date.parse(`${data.date}T23:59:59.999Z`);
          if (Number.isFinite(examMs) && (examMs < nowMs || examMs - nowMs > 14 * 86_400_000)) continue;
        }
        if (row.type === 'plan.rule' && data.kind === 'session' && typeof data.expiresAt === 'string') {
          const expMs = Date.parse(data.expiresAt);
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
          const recall = await readPlaybookRecall(snapshot, nowMs, async ref => {
            if (heldFactIds.has(ref.id)) return;
            for (const purpose of effectivePurposeMask) {
              const fact = await readAvailable(() => factReaders(purpose, () => true).reopen({ ...ref, mode: 'following' }));
              if (fact && await input.recipientCheck(fact)) return fact;
            }
            return undefined;
          }, tx);
          if (!recall) {
            preOmissions.push({ cause: 'purpose_denied', blockId, count: 1 });
            continue;
          }
          const { title, steps, counters, basis, antiPattern, pinned, legacy, verified } = recall;
          const text = [asStr(title, 64), steps.slice(0, 3).join('；'), counters.length ? `反例注意：${counters.slice(0, 2).join('；')}` : '']
            .filter(Boolean).join(' · ');
          playbooks.push({
            blockId, factId: row.id, rev: row.rev, epoch: row.access_epoch, factType: row.type,
            basis: basis.map(fact => ({ id: fact.ref.id, rev: fact.ref.rev, epoch: fact.accessEpoch, type: fact.type, mode: 'following' })),
            provenance: 'system_inferred', text,
            sourceLabel: pinned ? '你的偏好' : antiPattern ? '避坑经验' : verified ? '已验证学法' : '历史学法',
            conclusionTier: 'deductive', isAntiPattern: antiPattern,
            priority: antiPattern ? 23 : 28, antiPattern, pinned, legacy,
          });
          continue;
        }

        const candidate = candidateFromFact(row, blockId);
        if (candidate) candidates.push(candidate);
      }
      const selected = pickPlaybookRecall(playbooks);
      if (selected.length < playbooks.length) preOmissions.push({ cause: 'budget', blockId: 'B5', count: playbooks.length - selected.length });
      candidates.push(...selected);

      // Optional B4 live anchor / currentObject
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
        const { rows: anchorRows } = await tx.query<RawContextFactRow>(
          `${FACT_SELECT} WHERE ${authorizedWhere('$3')} AND f.id = ANY($2::text[]) LIMIT 8`,
          [tx.learner, [...input.anchorIds], allowedPurposes],
        );
        for (const aRow of anchorRows) {
          if (!(await input.recipientCheck(toSnapshot(tx, aRow)))) continue;
          const d = asRec(aRow.data);
          const title = asStr(d.title) || asStr(d.name) || asStr(d.text, 120) || aRow.id;
          candidates.push({
            blockId: 'B4',
            provenance: 'learner_declared',
            factId: aRow.id,
            rev: aRow.rev,
            epoch: String(aRow.access_epoch),
            factType: aRow.type,
            text: title,
            sourceLabel: '锚定对象',
            priority: 6,
          });
        }
      }

      const { watermark, staleFallbackUsed } = await readStalenessWatermark(tx, allowedPurposes);
      if (staleFallbackUsed && watermark[0]) {
        const consolidatedTick = watermark[0].consolidatedTick;
        const { rows: freshRaw } = await tx.query<RawContextFactRow>(
          `${FACT_SELECT}
           WHERE ${authorizedWhere('$3')} AND f.type IN ('activity.studyTurn', 'activity.workbookAttempt') AND f.created_tick > $2::bigint
           ORDER BY f.created_tick DESC, f.id ASC
           LIMIT 3`,
          [tx.learner, consolidatedTick, allowedPurposes],
        );
        for (const rRow of freshRaw) {
          if (heldFactIds.has(rRow.id)) continue;
          if (!(await input.recipientCheck(toSnapshot(tx, rRow)))) continue;
          const rd = asRec(rRow.data);
          const rawText = rRow.type === 'activity.studyTurn'
            ? asStr(rd.answer, 140)
            : (Array.isArray(rd.feedback)
              ? rd.feedback.filter(f => asRec(f).result === 'incorrect' || asRec(f).result === 'partial').map(f => asStr(asRec(f).note || asRec(f).questionId, 60)).filter(Boolean).slice(0, 2).join('；')
              : '');
          if (!rawText) continue;
          candidates.push({
            blockId: 'B7', provenance: 'learner_declared', factId: rRow.id, rev: rRow.rev,
            epoch: String(rRow.access_epoch), factType: rRow.type, text: rawText,
            sourceLabel: '最新原始证据（巩固未追平直读）', conclusionTier: 'explicit', priority: 36,
          });
        }
      }

      return applySurfaceMask(input.surface, input.privacyProfile, candidates, {
        heldFactIds,
        preOmissions,
        ...(input.tokenBudgetOverride !== undefined ? { tokenBudgetOverride: input.tokenBudgetOverride } : {}),
        ...(input.blindRehearsal !== undefined ? { blindRehearsal: input.blindRehearsal } : {}),
        watermark,
        staleFallbackUsed,
        hashFn: sha256,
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
  const privacyProfile: PrivacyProfile = options?.privacyProfile ?? 'standard';
  return db.snapshot({ learner: studioLearner }, tx =>
    createLearnerContextAssembler(tx).assemble({
      surface,
      privacyProfile,
      purposeMask: mask.defaultPurposeMask,
      ...(options?.query ? { query: options.query } : {}),
      recipientCheck: async () => true,
      now: new Date().toISOString(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
      ...(mask.stripPersona ? { blindRehearsal: true } : {}),
    }),
  );
}
