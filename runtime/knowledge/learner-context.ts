import { createHash } from 'node:crypto';
import {
  readAvailable, snapshotFactReaders, SURFACE_BLOCK_MASKS,
  type AssembleLearnerContextInput, type AssembledLearnerContext, type ContextBlockId,
  type ContextSurface, type Db, type FactId, type FactSnapshot, type Json,
  type LearnerContextAssemblerPort, type OmissionLedgerEntry, type PrivacyProfile,
  type ReadTransaction, type Revision, type StalenessWatermarkCheck, type Tick,
} from '../../kernel/src/host-api.ts';
import { applySurfaceMask, type ContextCandidateItem } from '../../modules/companion/learner-context-assembler.ts';
import { listMemoryHolds } from '../../modules/companion/memory-keypoints.ts';
import { formatPersonaPrompt } from '../../modules/companion/persona.ts';
import { inferConclusionTier } from '../../modules/companion/understanding.ts';
import { studioLearner, ulidExact } from '../host-core/identity.ts';
import { pickPlaybookRecall, readPlaybookRecall } from './playbook-recall.ts';

type RawContextFactRow = {
  id: string; type: string; rev: number; access_epoch: string;
  purpose: string[]; data: unknown; created_tick: string;
};

const CONTEXT_FACT_TYPES = [
  'companion.carePause', 'companion.persona', 'companion.claim', 'companion.mistakeCrystal',
  'companion.memoryAssertion', 'learner.preference', 'learner.playbook', 'plan.goal',
  'activity.studyGoal', 'plan.rule', 'content.disciplineContext', 'content.studyMethodTemplate',
  'content.externalSource',
] as const;

const STATIC_BLOCKS: Partial<Record<string, ContextBlockId>> = {
  'companion.persona': 'B1', 'learner.preference': 'B2', 'plan.goal': 'B3', 'activity.studyGoal': 'B3',
  'plan.rule': 'B3', 'content.disciplineContext': 'B3', 'learner.playbook': 'B5',
  'content.studyMethodTemplate': 'B5', 'content.externalSource': 'B8',
};

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const asRec = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const asStr = (v: unknown, max = 360) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

export function parseContextSurface(raw: string | null | undefined): ContextSurface {
  const candidate = (raw ?? 'copilot').trim();
  return Object.prototype.hasOwnProperty.call(SURFACE_BLOCK_MASKS, candidate) ? candidate as ContextSurface : 'copilot';
}

const AUTHORIZED_FACT_JOIN = `FROM facts f JOIN fact_revs r ON (r.learner_id, r.fact_id, r.rev) = (f.learner_id, f.id, f.current_rev)`;
const NOT_TOMBSTONED = `NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id = f.learner_id AND t.kind = 'fact' AND t.id = f.id)`;
const FACT_SELECT = `SELECT f.id, f.type, f.current_rev AS rev, f.access_epoch::text AS access_epoch, f.purpose, r.data, f.created_tick::text AS created_tick ${AUTHORIZED_FACT_JOIN}`;
const authorizedWhere = (purposeParam: string) =>
  `f.learner_id = $1 AND f.retracted_rev IS NULL AND f.purpose && ${purposeParam}::text[] AND r.purpose && ${purposeParam}::text[] AND r.kind = 'value' AND ${NOT_TOMBSTONED}`;

const toSnapshot = (tx: ReadTransaction, row: RawContextFactRow): FactSnapshot => ({
  ref: { learner: tx.learner, id: row.id as FactId, rev: row.rev as Revision },
  type: row.type, value: row.data as Json, purpose: row.purpose, accessEpoch: String(row.access_epoch) as Tick,
});

function isExpired(data: Record<string, unknown>, nowMs: number): boolean {
  const validUntil = typeof data.valid_until === 'string' ? data.valid_until : typeof data.ttl === 'string' ? data.ttl : undefined;
  if (!validUntil) return false;
  const parsed = Date.parse(validUntil);
  return Number.isFinite(parsed) && parsed <= nowMs;
}

function blockIdForFact(row: RawContextFactRow): ContextBlockId | null {
  const mapped = STATIC_BLOCKS[row.type];
  if (mapped) return mapped;
  const d = asRec(row.data);
  if (row.type === 'companion.carePause') return d.active === false || d.resumedAt ? null : 'B0';
  if (row.type === 'companion.claim') return d.action === 'forget' ? null : d.category === 'refusal' ? 'B0' : d.authority === 'directive' ? 'B2' : 'B6';
  if (row.type === 'companion.mistakeCrystal') return d.withdrawn || d.cognitive_state === 'resolved' ? null : 'B6';
  if (row.type === 'companion.memoryAssertion') return asRec(d.belief).forgotten === true || d.cognitive_state === 'resolved' ? null : 'B7';
  return null;
}

function candidateFromFact(row: RawContextFactRow, blockId: ContextBlockId): ContextCandidateItem | null {
  const d = asRec(row.data);
  const mk = (provenance: ContextCandidateItem['provenance'], text: string, sourceLabel: string, priority: number, extra: Partial<ContextCandidateItem> = {}): ContextCandidateItem | null =>
    text ? { blockId, factId: row.id, rev: row.rev, epoch: String(row.access_epoch), factType: row.type, mode: 'following', provenance, text, sourceLabel, priority, ...extra } : null;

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
      return mk('learner_declared', text || (voice ? `${voice}(仅调表达,不改防剧透与安全红线)` : ''), '同伴人格', 10, { conclusionTier: 'explicit' });
    }
    case 'learner.preference': {
      const text = asStr(d.text);
      const scope = asRec(d.scope);
      const hint = [scope.subject, scope.activity, scope.context].filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).join('/');
      const onboarding = Array.isArray(d.tags) && d.tags.includes('onboarding');
      return mk('learner_declared', text ? (hint ? `[${hint}] ${text}` : text) : '', onboarding ? '引导偏好' : '学习偏好', 12, { conclusionTier: 'explicit', isStyleOnly: true });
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
      return mk('learner_declared', [asStr(d.title) || asStr(d.subject) || asStr(d.name), asStr(d.examSpec) || asStr(d.rubric) || asStr(d.summary) || asStr(d.body)].filter(Boolean).join('：'), '考纲与评分规则', 19, { isLocalRubricOverlay: true });
    case 'content.studyMethodTemplate': {
      const steps = Array.isArray(d.steps) ? d.steps.map(s => asStr(asRec(s).title || s, 80)).filter(Boolean).slice(0, 4) : [];
      return mk('learner_declared', [asStr(d.name) || asStr(d.title), steps.join(' → ')].filter(Boolean).join('：'), '具名学法模板', 30);
    }
    case 'companion.mistakeCrystal':
      return mk('system_inferred', asStr(d.rule) || asStr(d.summary) || asStr(d.text), '错因结晶', 32, { conclusionTier: 'deductive' });
    case 'companion.memoryAssertion': {
      const text = asStr(d.text);
      if (!text) return null;
      const tier = inferConclusionTier({
        kind: typeof d.kind === 'string' ? d.kind : 'observation', sticky: d.sticky === true,
        ...(Array.isArray(d.evidence_refs) ? { evidence_refs: d.evidence_refs as { direction?: string }[] } : {}),
        ...(typeof d.conclusion_tier === 'string' ? { conclusion_tier: d.conclusion_tier as 'explicit' | 'deductive' | 'inductive' | 'contradiction' } : {}),
      });
      return mk('system_inferred', text, tier === 'contradiction' ? '待核验冲突' : '片段记忆', 42, { conclusionTier: tier });
    }
    case 'content.externalSource':
      return mk('external_source', [asStr(d.title) || asStr(d.name), asStr(d.summary) || asStr(d.excerpt)].filter(Boolean).join('：'), '外部学习来源', 46);
    default:
      return null;
  }
}

async function readStalenessWatermark(
  tx: ReadTransaction, allowedPurposes: readonly string[] = ['teaching', 'all'],
): Promise<{ readonly watermark: readonly StalenessWatermarkCheck[]; readonly staleFallbackUsed: boolean }> {
  const purposes = allowedPurposes.length ? [...new Set([...allowedPurposes, 'all'])] : ['teaching', 'all'];
  const guard = authorizedWhere('$2');
  const { rows: [ticks] } = await tx.query<{ raw_tick: string | null; consolidated_tick: string | null }>(
    `SELECT
       (SELECT MAX(f.created_tick)::text ${AUTHORIZED_FACT_JOIN} WHERE ${guard} AND f.type IN ('activity.studyTurn','activity.workbookAttempt','learner.preference','companion.claim')) AS raw_tick,
       (SELECT MAX(f.created_tick)::text ${AUTHORIZED_FACT_JOIN} WHERE ${guard} AND f.type IN ('companion.memoryAssertion','companion.mistakeCrystal')) AS consolidated_tick`,
    [tx.learner, purposes],
  );
  const latestRawTick = ticks?.raw_tick ?? '0';
  const consolidatedTick = ticks?.consolidated_tick ?? '0';
  const stale = BigInt(latestRawTick) > BigInt(consolidatedTick) && BigInt(latestRawTick) > 0n;
  return { watermark: [{ scopeKey: 'learner_memory', consolidatedTick, latestRawTick, stale }], staleFallbackUsed: stale };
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
        `${FACT_SELECT} WHERE ${authorizedWhere('$3')} AND f.type = ANY($2::text[]) ORDER BY r.tick DESC, f.id ASC LIMIT 160`,
        [tx.learner, [...CONTEXT_FACT_TYPES], allowedPurposes],
      );

      const { rows: omittedRows } = await tx.query<{ block_id: ContextBlockId | null; cause: 'save_only' | 'purpose_denied'; cnt: number }>(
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
        .filter((r): r is { block_id: ContextBlockId; cause: 'save_only' | 'purpose_denied'; cnt: number } => Boolean(r.block_id) && r.cnt > 0)
        .map(r => ({ cause: r.cause, blockId: r.block_id, count: r.cnt }));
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
          const recall = await readPlaybookRecall(snapshot, nowMs, async ref => {
            if (heldFactIds.has(ref.id)) return;
            for (const p of effectivePurposeMask) {
              const fact = await readAvailable(() => factReaders(p, () => true).reopen({ ...ref, mode: 'following' }));
              if (fact && await input.recipientCheck(fact)) return fact;
            }
            return undefined;
          }, tx);
          if (!recall) {
            preOmissions.push({ cause: 'purpose_denied', blockId, count: 1 });
            continue;
          }
          const { title, steps, counters, basis, antiPattern, pinned, legacy, verified } = recall;
          playbooks.push({
            blockId, factId: row.id, rev: row.rev, epoch: row.access_epoch, factType: row.type, provenance: 'system_inferred',
            basis: basis.map(f => ({ id: f.ref.id, rev: f.ref.rev, epoch: f.accessEpoch, type: f.type, mode: 'following' })),
            text: [asStr(title, 64), steps.slice(0, 3).join('；'), counters.length ? `反例注意：${counters.slice(0, 2).join('；')}` : ''].filter(Boolean).join(' · '),
            sourceLabel: pinned ? '你的偏好' : antiPattern ? '避坑经验' : verified ? '已验证学法' : '历史学法',
            conclusionTier: 'deductive', isAntiPattern: antiPattern, priority: antiPattern ? 23 : 28, antiPattern, pinned, legacy,
          });
          continue;
        }
        const candidate = candidateFromFact(row, blockId);
        if (candidate) candidates.push(candidate);
      }
      const selected = pickPlaybookRecall(playbooks);
      if (selected.length < playbooks.length) preOmissions.push({ cause: 'budget', blockId: 'B5', count: playbooks.length - selected.length });
      candidates.push(...selected);

      if (input.currentObject) {
        candidates.push({
          blockId: 'B4', provenance: 'learner_declared', factId: input.currentObject.id, rev: input.currentObject.rev,
          text: `当前学习对象（${input.currentObject.kind} · ${input.currentObject.id}@v${input.currentObject.rev}）`, sourceLabel: '当前对象', priority: 5,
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
            blockId: 'B4', provenance: 'learner_declared', factId: fact.ref.id, rev: fact.ref.rev, epoch: String(fact.accessEpoch), factType: fact.type,
            text: asStr(d.title) || asStr(d.name) || asStr(d.text, 120) || fact.ref.id, sourceLabel: '锚定对象', priority: 6,
          });
        }
      }

      const { watermark, staleFallbackUsed } = await readStalenessWatermark(tx, allowedPurposes);
      if (staleFallbackUsed && watermark[0]) {
        const { rows: freshRaw } = await tx.query<RawContextFactRow>(
          `${FACT_SELECT} WHERE ${authorizedWhere('$3')} AND f.type IN ('activity.studyTurn', 'activity.workbookAttempt') AND f.created_tick > $2::bigint ORDER BY f.created_tick DESC, f.id ASC LIMIT 3`,
          [tx.learner, watermark[0].consolidatedTick, allowedPurposes],
        );
        for (const rRow of freshRaw) {
          if (heldFactIds.has(rRow.id) || !(await input.recipientCheck(toSnapshot(tx, rRow)))) continue;
          const rd = asRec(rRow.data);
          const rawText = rRow.type === 'activity.studyTurn'
            ? asStr(rd.answer, 140)
            : Array.isArray(rd.feedback)
              ? rd.feedback.filter(f => asRec(f).result === 'incorrect' || asRec(f).result === 'partial').map(f => asStr(asRec(f).note || asRec(f).questionId, 60)).filter(Boolean).slice(0, 2).join('；')
              : '';
          if (rawText) {
            candidates.push({
              blockId: 'B7', provenance: 'learner_declared', factId: rRow.id, rev: rRow.rev, epoch: String(rRow.access_epoch), factType: rRow.type,
              text: rawText, sourceLabel: '最新原始证据（巩固未追平直读）', conclusionTier: 'explicit', priority: 36,
            });
          }
        }
      }

      return applySurfaceMask(input.surface, input.privacyProfile, candidates, {
        heldFactIds, preOmissions, watermark, staleFallbackUsed, hashFn: sha256,
        ...(input.tokenBudgetOverride !== undefined ? { tokenBudgetOverride: input.tokenBudgetOverride } : {}),
        ...(input.blindRehearsal !== undefined ? { blindRehearsal: input.blindRehearsal } : {}),
      });
    },
  };
}

export async function previewLearnerContext(
  db: Db, surfaceRaw: string | null | undefined, options?: { readonly privacyProfile?: PrivacyProfile; readonly query?: string },
): Promise<AssembledLearnerContext> {
  const surface = parseContextSurface(surfaceRaw);
  const mask = SURFACE_BLOCK_MASKS[surface];
  return db.snapshot({ learner: studioLearner }, tx =>
    createLearnerContextAssembler(tx).assemble({
      surface, privacyProfile: options?.privacyProfile ?? 'standard', purposeMask: mask.defaultPurposeMask,
      ...(options?.query ? { query: options.query } : {}), recipientCheck: async () => true, now: new Date().toISOString(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
      ...(mask.stripPersona ? { blindRehearsal: true } : {}),
    }),
  );
}
