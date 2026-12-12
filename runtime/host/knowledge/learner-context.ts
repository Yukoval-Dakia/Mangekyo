import { createHash } from 'node:crypto';
import { readCurrentSlotOutcome, readCurrentValueDerivations } from '@mangekyo/kernel/host-api';
import {
  listLiveFactRows, manifestFactInputs, parseManifest, readAvailable, revalidateManifest, snapshotFactReaders,
  SURFACE_BLOCK_MASKS, type AssembleLearnerContextInput, type AssembledLearnerContext, type ContextBlockId,
  type ContextSurface, type Db, type FactId, type FactSnapshot, type Json, type LearnerContextAssemblerPort,
  type LiveFactRow, type OmissionLedgerEntry, type PrivacyProfile, type ReadTransaction, type Revision,
  type StalenessWatermarkCheck, type Tick,
} from '@mangekyo/kernel/host-api';
import { workspaceInput } from '@mangekyo/module-activity/views/workspace-entry-values';
import { applySurfaceMask, type ContextCandidateItem } from '@mangekyo/module-companion/views/learner-context-assembler';
import { readMistakeCrystals } from '@mangekyo/module-companion/views/mistake-crystal-read';
import { formatPersonaPrompt } from '@mangekyo/module-companion/views/persona';
import { inferConclusionTier } from '@mangekyo/module-companion/views/understanding';
import {
  interventionLiftType, pickPlaybookRecall, playbookLiftMethod, playbookLiftSlotKey, statusFromLift, type PlaybookPolarity,
} from '@mangekyo/module-learner/views/playbook';
import {
  buildAuthoringBasis, mistakeCrystalBasisInputs, type AuthoringBasisInput,
} from '@mangekyo/module-learner/views/authoring-basis';
import { witness } from '@mangekyo/module-learner/views/memory-evidence';
import { collectSupersededClaimIds } from '@mangekyo/module-companion/views/memory-claims';
import { assertionSupport } from './assertion-evidence.ts';
import { activeClaimSupport } from './claim-evidence.ts';
import { studioLearner, toWitness, ulidExact } from '../core/identity.ts';
import { purposeAllows } from '../core/read-support.ts';
import { loadAuthorizedRecordFlowSnapshot } from '../core/record-flow.ts';
import { listMemoryHolds } from './memory-holds.ts';

const CONTEXT_FACT_TYPES = new Set([
  'companion.carePause', 'companion.persona', 'companion.claim', 'companion.mistakeCrystal', 'companion.memoryAssertion',
  'learner.preference', 'learner.playbook', 'plan.goal', 'activity.studyGoal', 'plan.rule',
  'content.disciplineContext', 'content.studyMethodTemplate', 'content.externalSource',
]);

const WATERMARK_RAW_TYPES = new Set(['activity.studyTurn', 'activity.workbookAttempt', 'learner.preference', 'companion.claim']);
const WATERMARK_CONSOLIDATED_TYPES = new Set(['companion.memoryAssertion', 'companion.mistakeCrystal']);
const ASSEMBLY_TYPES = [...new Set([...CONTEXT_FACT_TYPES, ...WATERMARK_RAW_TYPES, ...WATERMARK_CONSOLIDATED_TYPES])];

const STATIC_BLOCKS: Partial<Record<string, ContextBlockId>> = {
  'companion.persona': 'B1', 'learner.preference': 'B2', 'plan.goal': 'B3', 'activity.studyGoal': 'B3', 'plan.rule': 'B3',
  'content.disciplineContext': 'B3', 'learner.playbook': 'B5', 'content.studyMethodTemplate': 'B5', 'content.externalSource': 'B8',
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
  type: row.type, value: row.data as Json, purpose: row.purpose, accessEpoch: row.accessEpoch as Tick,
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
    provenance: ContextCandidateItem['provenance'], text: string, sourceLabel: string, priority: number,
    extra: Partial<ContextCandidateItem> = {},
  ): ContextCandidateItem | null =>
    text
      ? {
          blockId, factId: row.id, rev: row.currentRev, epoch: String(row.accessEpoch), factType: row.type,
          mode: 'following', provenance, text, sourceLabel, priority, ...extra,
        }
      : null;

  switch (row.type) {
    case 'companion.carePause':
      return mk('system_guard', asStr(d.reason) || '学习者处于关怀暂停状态，请保持温和并暂缓推送催促。', '关怀暂停', 1);
    case 'companion.persona': {
      let text = '';
      if ('addressAs' in d || 'strictness' in d || 'hintPacing' in d || 'note' in d) {
        try { text = formatPersonaPrompt(d); } catch { text = ''; }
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
        .filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).join('/');
      const onboarding = Array.isArray(d.tags) && d.tags.includes('onboarding');
      return mk('learner_declared', text ? (hint ? `[${hint}] ${text}` : text) : '', onboarding ? '引导偏好' : '学习偏好', 12, {
        conclusionTier: 'explicit', isStyleOnly: true,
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
          .filter(Boolean).join('：'),
        '考纲与评分规则', 19, { isLocalRubricOverlay: true },
      );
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
      const extText = [asStr(d.title) || asStr(d.name), asStr(d.summary) || asStr(d.excerpt)].filter(Boolean).join('：');
      return mk('external_source', extText, '外部学习来源', 46);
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

export function createLearnerContextAssembler(
  tx: ReadTransaction, options: {
    readonly candidates?: readonly ContextCandidateItem[];
    readonly alreadyInPrompt?: readonly (AssembledLearnerContext['witnesses'][number] & { readonly text: string })[];
  } = {},
): LearnerContextAssemblerPort {
  return {
    async assemble(input: AssembleLearnerContextInput): Promise<AssembledLearnerContext> {
      const heldFactIds = await listMemoryHolds(tx);
      const nowMs = Date.parse(input.now) || Date.now();
      const mask = SURFACE_BLOCK_MASKS[input.surface];
      const effectivePurposeMask = input.purposeMask.length ? input.purposeMask : mask.defaultPurposeMask;

      const [authorized, allLive] = await Promise.all([
        listAuthorizedRows(tx, ASSEMBLY_TYPES, effectivePurposeMask),
        listLiveFactRows(tx, { types: [...CONTEXT_FACT_TYPES] }),
      ]);
      const authorizedIds = new Set(authorized.map(r => r.id));
      // Raw turns must not displace context facts. The watermark still covers the full authorized history.
      const superseded = collectSupersededClaimIds(allLive);
      // A claim's raw source must not re-enter B7 when the claim is forgotten, held, expired or corrected.
      const claimTurns = new Set<string>();
      for (const row of allLive) {
        if (row.type !== 'companion.claim') continue;
        const data = asRec(row.data);
        const source = Array.isArray(data.evidence_refs) ? data.evidence_refs[0] : data.source;
        const id = asRec(source).id;
        if (typeof id === 'string') claimTurns.add(id);
      }
      const rows = authorized.filter(row => CONTEXT_FACT_TYPES.has(row.type) && !superseded.get(row.type)?.has(row.id)).slice(0, 160);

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
        if (row.type === 'companion.memoryAssertion') {
          const assertion = candidateFromFact(row, blockId);
          if (!assertion) continue;
          let admitted = false;
          for (const purpose of effectivePurposeMask) {
            if (!purposeAllows(row.purpose, purpose)) continue;
            const basis = await assertionSupport(tx, snapshot, purpose, input.currentObject?.id, input.now);
            if (!basis?.length || basis.some(ref => heldFactIds.has(ref.id))) continue;
            const reader = factReaders(purpose, () => true);
            const opened = await Promise.all(basis.map(ref => readAvailable(() =>
              reader.reopen({ ...workspaceInput(ref), type: ref.type }),
            )));
            if (!(await Promise.all(opened.map(f => f && input.recipientCheck(f)))).every(Boolean)) continue;
            candidates.push({ ...assertion, basis });
            admitted = true;
            break;
          }
          if (!admitted) preOmissions.push({ cause: 'purpose_denied', blockId, count: 1 });
          continue;
        }
        if (row.type === 'companion.claim') {
          const support = await activeClaimSupport(tx, snapshot, nowMs, input.currentObject?.id, heldFactIds);
          if (!support || !effectivePurposeMask.some(p => [snapshot, ...support].every(f => purposeAllows(f.purpose, p))) ||
              !(await Promise.all(support.map(f => input.recipientCheck(f)))).every(Boolean)) {
            preOmissions.push({ cause: 'purpose_denied', blockId, count: 1 });
            continue;
          }
          const claim = candidateFromFact(row, blockId);
          if (claim) candidates.push({ ...claim, basis: support.map(f => toWitness(f, 'following')) });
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
              if (fact && (await input.recipientCheck(fact))) return fact;
            }
            return undefined;
          }, tx);
          if (!recall) {
            preOmissions.push({ cause: 'purpose_denied', blockId, count: 1 });
            continue;
          }
          const { title, steps, counters, basis, antiPattern, pinned, legacy, verified } = recall;
          playbooks.push({
            blockId, factId: row.id, rev: row.currentRev, epoch: String(row.accessEpoch), factType: row.type,
            provenance: 'system_inferred', conclusionTier: 'deductive', isAntiPattern: antiPattern, priority: antiPattern ? 23 : 28,
            basis: basis.map(f => ({ id: f.ref.id, rev: f.ref.rev, epoch: f.accessEpoch, type: f.type, mode: 'following' })),
            text: [asStr(title, 64), steps.slice(0, 3).join('；'), counters.length ? `反例注意：${counters.slice(0, 2).join('；')}` : '']
              .filter(Boolean).join(' · '),
            sourceLabel: pinned ? '你的偏好' : antiPattern ? '避坑经验' : verified ? '已验证学法' : '历史学法',
            antiPattern, pinned, legacy,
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
          blockId: 'B4', provenance: 'learner_declared', factId: input.currentObject.id, rev: input.currentObject.rev,
          text: `当前学习对象（${input.currentObject.kind} · ${input.currentObject.id}@v${input.currentObject.rev}）`,
          sourceLabel: '当前对象', priority: 5,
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
          if (fact.type === 'companion.claim' || fact.type === 'companion.memoryAssertion') continue;
          matched += 1;
          if (!(await input.recipientCheck(fact))) continue;
          const d = asRec(fact.value);
          candidates.push({
            blockId: 'B4', provenance: 'learner_declared', factId: fact.ref.id, rev: fact.ref.rev,
            epoch: String(fact.accessEpoch), factType: fact.type,
            text: asStr(d.title) || asStr(d.name) || asStr(d.text, 120) || fact.ref.id, sourceLabel: '锚定对象', priority: 6,
          });
        }
      }

      let [rawMax, consolidatedMax] = [0n, 0n];
      for (const r of authorized) {
        if (!WATERMARK_RAW_TYPES.has(r.type) && !WATERMARK_CONSOLIDATED_TYPES.has(r.type)) continue;
        const t = BigInt(r.createdTick);
        if (WATERMARK_RAW_TYPES.has(r.type) && t > rawMax) rawMax = t;
        if (WATERMARK_CONSOLIDATED_TYPES.has(r.type) && t > consolidatedMax) consolidatedMax = t;
      }
      const staleFallbackUsed = rawMax > consolidatedMax && rawMax > 0n;
      const watermark: readonly StalenessWatermarkCheck[] = [{
        scopeKey: 'learner_memory', consolidatedTick: String(consolidatedMax), latestRawTick: String(rawMax), stale: staleFallbackUsed,
      }];

      if (staleFallbackUsed) {
        const freshRaw = authorized
          .filter(
            r => (r.type === 'activity.studyTurn' || r.type === 'activity.workbookAttempt') &&
              !claimTurns.has(r.id) && BigInt(r.createdTick) > consolidatedMax,
          )
          .sort((a, b) => compareBigIntDesc(a.createdTick, b.createdTick) || compareIdAsc(a.id, b.id))
          .slice(0, 3);
        for (const rRow of freshRaw) {
          if (heldFactIds.has(rRow.id) || !(await input.recipientCheck(toSnapshot(tx, rRow)))) continue;
          const rd = asRec(rRow.data);
          const rawText = rRow.type === 'activity.studyTurn'
            ? asStr(rd.answer, 140)
            : Array.isArray(rd.feedback)
              ? rd.feedback
                  .filter(f => asRec(f).result === 'incorrect' || asRec(f).result === 'partial')
                  .map(f => asStr(asRec(f).note || asRec(f).questionId, 60)).filter(Boolean).slice(0, 2).join('；')
              : '';
          if (rawText) {
            candidates.push({
              blockId: 'B7', provenance: 'learner_declared', factId: rRow.id, rev: rRow.currentRev, epoch: String(rRow.accessEpoch),
              factType: rRow.type, text: rawText, sourceLabel: '最新原始证据（巩固未追平直读）', conclusionTier: 'explicit', priority: 36,
            });
          }
        }
      }

      if (input.privacyProfile !== 'turn_only') {
        const cog = await collectCognitionB6Signals(tx, {
          effectivePurposeMask, heldFactIds, factReaders, recipientCheck: input.recipientCheck,
          focusIds: new Set([...(input.currentObject ? [input.currentObject.id] : []), ...(input.anchorIds ?? [])]),
        });
        preOmissions.push(...cog.omissions);
        candidates.push(...cog.items);
      }

      candidates.push(...(options.candidates ?? []));

      // Compare whole entries before budgeting. A shared phrase, stale revision, or supporting witness is insufficient.
      const unique = candidates.filter(item => {
        if (item.blockId !== 'B2' && !(item.blockId === 'B7' && item.factType === 'activity.studyTurn')) return true;
        return !options.alreadyInPrompt?.some(w =>
          w.id === item.factId && w.rev === item.rev && w.epoch === item.epoch &&
          w.type === item.factType && w.mode === 'following' && w.text === item.text,
        );
      });
      return applySurfaceMask(input.surface, input.privacyProfile, unique, {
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
      ...(options?.query ? { query: options.query } : {}), recipientCheck: async () => true,
      now: new Date().toISOString(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
      ...(mask.stripPersona ? { blindRehearsal: true } : {}),
    }),
  );
}

export type LoadAuthoringBasisInput = AuthoringBasisInput & { readonly surface?: ContextSurface; readonly includeCraftPlaybooks?: boolean };

export const assembleTeachingContext = (
  tx: ReadTransaction, surface: ContextSurface, maySend: (fact: FactSnapshot) => boolean,
  options: { readonly query?: string; readonly anchorIds?: readonly string[] },
) => createLearnerContextAssembler(tx).assemble({
  surface, privacyProfile: 'standard', purposeMask: ['teaching'],
  ...(options.query ? { query: options.query } : {}), ...(options.anchorIds?.length ? { anchorIds: options.anchorIds } : {}),
  recipientCheck: async fact => maySend(fact), now: new Date().toISOString(),
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
});

export async function loadAuthoringBasis(
  tx: ReadTransaction, input: LoadAuthoringBasisInput, maySend: (fact: FactSnapshot) => boolean,
) {
  const anchorIds = [...new Set([...(input.conceptId ? [input.conceptId] : []), ...(input.conceptIds ?? [])])];
  const [{ snap, snapshots }, heldFactIds, assembledContext, { crystals }, craft] = await Promise.all([
    loadAuthorizedRecordFlowSnapshot(tx, { purpose: 'teaching', maySend }),
    listMemoryHolds(tx),
    assembleTeachingContext(tx, input.surface ?? 'copilot', maySend, { ...(input.topic ? { query: input.topic } : {}), anchorIds }),
    readMistakeCrystals(tx, maySend, input.conceptIds),
    input.includeCraftPlaybooks ? collectCraftPlaybookSignals(tx, 'teaching', maySend, anchorIds) : Promise.resolve({ playbooks: [], facts: [] }),
  ]);
  const context = buildAuthoringBasis({
    ...input, snap, heldFactIds, mistakeCrystals: mistakeCrystalBasisInputs(crystals, heldFactIds),
    ...(assembledContext ? { assembledContext } : {}),
  });
  const witnessIds = new Set(context.witnessFactIds);
  const basisFacts = [...snapshots, ...crystals.map(({ fact }) => [fact.ref.id, fact] as const)]
    .filter(([id]) => snapshots.has(id) || witnessIds.has(id));
  return { context, snapshots: new Map([...basisFacts, ...craft.facts.map(f => [f.ref.id, f] as const)]), craftPlaybooks: craft.playbooks };
}

const recallTextList = (value: unknown) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())) : [];

export async function readPlaybookEvidence(tx: ReadTransaction, snapshot: FactSnapshot) {
  const data = asRec(snapshot.value);
  if (typeof data.version !== 'number') return;
  const slot = await readCurrentSlotOutcome<{
    playbookId: string; version: number; strategyId: string; polarity: unknown; summary?: unknown; verificationRefs?: unknown;
  }>(
    tx, { learner: tx.learner, type: interventionLiftType, key: playbookLiftSlotKey(snapshot.ref.id, data.version) },
    playbookLiftMethod, 'background-research',
  );
  if (slot?.outcome.kind !== 'value') return;
  const v = slot.outcome.value;
  if (
    v.playbookId === snapshot.ref.id && v.version === data.version && v.strategyId === data.strategyId &&
    v.polarity === data.polarity && v.summary && Array.isArray(v.verificationRefs) && v.verificationRefs.length
  ) {
    return { id: slot.id, summary: asRec(v.summary), verificationRefs: v.verificationRefs.map(witness) };
  }
  return undefined;
}

export async function readPlaybookRecall(
  snapshot: FactSnapshot, nowMs: number,
  reopen: (ref: ReturnType<typeof witness>) => Promise<FactSnapshot | undefined>,
  tx?: ReadTransaction, trialConcepts: readonly string[] = [],
) {
  const data = asRec(snapshot.value);
  const governance = asRec(data.governance);
  const legacy = data.polarity === undefined;
  const pinned = governance.learnerPin === true;
  const expires = typeof governance.ttlUntil === 'string' ? Date.parse(governance.ttlUntil) : Infinity;
  if (
    data.withdrawn === true || (legacy && data.status === 'demoted') || data.status === 'disputed' ||
    data.status === 'retired' || (!pinned && governance.sticky !== true && !(expires > nowMs))
  ) return;
  const counters = recallTextList(data.counterexamples);
  const steps = recallTextList(data.action_how ?? data.strategy_steps);
  const antiPattern = data.polarity === 'anti_pattern' || (legacy && counters.length > 0);
  if (!legacy && data.polarity !== 'anti_pattern' && data.polarity !== 'effective') return;
  const evidence = !legacy && tx ? await readPlaybookEvidence(tx, snapshot) : undefined;
  const status = legacy ? data.status : statusFromLift(data.polarity as PlaybookPolarity, evidence?.summary.verdict);
  const verified = status === 'verified';
  const trial = !antiPattern && status === 'candidate' && (data.status === 'candidate' || data.status === undefined) &&
    ['system_distilled', 'merged'].includes(String(asRec(data.dedup_meta).origin)) &&
    recallTextList(asRec(data.scope).triggerConcepts).some(concept => trialConcepts.includes(concept));
  if ((!legacy && !pinned && !verified && !trial) || (!steps.length && !counters.length)) return;
  const refs = asRec(data.reflection).evidence_refs ?? data.evidence_refs;
  if (!legacy && (!Array.isArray(refs) || !refs.length)) return;
  const basis: FactSnapshot[] = [];
  for (const raw of [...(Array.isArray(refs) ? refs : []), ...(evidence?.verificationRefs ?? [])]) {
    let ref: ReturnType<typeof witness>;
    try { ref = witness(raw); } catch { return; }
    const fact = await readAvailable(() => reopen(ref));
    if (!fact || fact.ref.rev !== ref.rev || fact.accessEpoch !== ref.accessEpoch) return;
    basis.push(fact);
  }
  const title = typeof data.strategyId === 'string' ? data.strategyId.trim() : '';
  const triggers = recallTextList(data.trigger_when);
  return { title, triggers, steps, counters, basis, antiPattern, verified, pinned, legacy, status, trial: trial && !pinned };
}

export async function collectCraftPlaybookSignals(
  tx: ReadTransaction, purpose: string, maySend: (fact: FactSnapshot) => boolean, trialConcepts: readonly string[] = [],
) {
  const held = await listMemoryHolds(tx);
  const read = snapshotFactReaders(tx)(purpose, maySend);
  const rows = await listLiveFactRows(tx, { types: ['learner.playbook'], purpose, order: 'changed_desc' });
  const items: {
    id: string; polarity: 'effective' | 'anti_pattern'; verified: boolean; pinned: boolean; legacy: boolean; trial: boolean;
    antiPattern: boolean; title: string; triggerWhen: readonly string[]; actionHow: readonly string[];
    counterexamples: readonly string[]; basis: readonly FactSnapshot[];
  }[] = [];
  for (const row of rows.slice(0, 32)) {
    if (held.has(row.id)) continue;
    const snap = toSnapshot(tx, row);
    if (!maySend(snap)) continue;
    const recall = await readPlaybookRecall(
      snap, Date.now(), ref => (held.has(ref.id) ? Promise.resolve(undefined) : readAvailable(() => read.reopen({ ...ref, mode: 'following' }))),
      tx, trialConcepts,
    );
    if (!recall) continue;
    items.push({
      id: row.id, polarity: recall.antiPattern ? 'anti_pattern' : 'effective', verified: recall.verified,
      pinned: recall.pinned, legacy: recall.legacy, trial: recall.trial, antiPattern: recall.antiPattern,
      title: recall.title || row.id, triggerWhen: recall.triggers, actionHow: recall.steps,
      counterexamples: recall.counters, basis: [snap, ...recall.basis],
    });
  }
  const picked = pickPlaybookRecall(items);
  return {
    playbooks: picked.map(({ id, polarity, verified, title, triggerWhen, actionHow, counterexamples }) => ({
      id, polarity, verified, title, triggerWhen, actionHow, ...(counterexamples.length ? { counterexamples } : {}),
    })),
    facts: picked.flatMap(i => i.basis),
  };
}

const ENV_ACTION_PRIORITY: Readonly<Record<string, number>> = {
  counterexample: 5, representation_shift: 4, retrieval_cue: 3, micro_etude: 2, neutral_probe: 1, silent: 0,
};

async function collectCognitionB6Signals(
  tx: ReadTransaction,
  ctx: {
    readonly effectivePurposeMask: readonly string[]; readonly heldFactIds: ReadonlySet<string>;
    readonly factReaders: ReturnType<typeof snapshotFactReaders>;
    readonly recipientCheck: AssembleLearnerContextInput['recipientCheck']; readonly focusIds: ReadonlySet<string>;
  },
): Promise<{ readonly items: readonly ContextCandidateItem[]; readonly omissions: readonly OmissionLedgerEntry[] }> {
  const [forecasts, rawCognition] = await Promise.all([
    readCurrentValueDerivations<unknown>(tx, 'predict.forecast', 24).catch(() => []),
    readCurrentValueDerivations<unknown>(tx, 'learner.cognition', 8).catch(() => []),
  ]);
  const merged = [...forecasts, ...rawCognition].sort(
    (a, b) => compareBigIntDesc(a.effective_tick, b.effective_tick) || compareIdAsc(a.id, b.id),
  );
  if (!merged.length) return { items: [], omissions: [] };
  const omissions: OmissionLedgerEntry[] = [];
  type BasisEntry = NonNullable<ContextCandidateItem['basis']>[number];
  type PolicyEntry = {
    readonly kcId: string; readonly action: string; readonly scale: string; readonly micro: string;
    readonly depth?: string; readonly shift: boolean; readonly basis: readonly BasisEntry[];
  };
  let stopping: {
    readonly stop: boolean; readonly reason: string; readonly due: number;
    readonly unc: number; readonly exam: number; readonly basis: readonly BasisEntry[];
  } | undefined;
  const crammingByKc = new Map<string, readonly BasisEntry[]>();
  const stageByKc = new Map<string, { readonly stage: string; readonly basis: readonly BasisEntry[] }>();
  const policyByKc = new Map<string, PolicyEntry>();
  const seenKc = new Set<string>();
  for (const row of merged) {
    if (row.value.kind !== 'value') continue;
    const val = asRec(row.value.value);
    const method = asRec(val.method);
    const isProjected = method.id === 'cognition' && (method.version === '6.1' || method.version === '6');
    const isRaw = val.method_version === 'cognition@6.1' || val.method_version === 'cognition@6';
    if (!isProjected && !isRaw) continue;
    let manifest: ReturnType<typeof parseManifest>;
    try { manifest = parseManifest(row.manifest); } catch { continue; }
    let validPurpose: string | undefined;
    for (const p of ctx.effectivePurposeMask) {
      if ((await revalidateManifest(tx, manifest, p)).kind === 'valid') { validPurpose = p; break; }
    }
    if (!validPurpose) { omissions.push({ cause: 'purpose_denied', blockId: 'B6', count: 1 }); continue; }
    const factInputs = await manifestFactInputs(tx, manifest.inputs);
    if (factInputs.some(bi => ctx.heldFactIds.has(bi.id))) { omissions.push({ cause: 'held', blockId: 'B6', count: 1 }); continue; }
    const basis: BasisEntry[] = [];
    let basisOk = true;
    for (const bi of factInputs) {
      const opened = await readAvailable(() =>
        ctx.factReaders(validPurpose!, () => true).reopen({ id: bi.id, rev: bi.rev, accessEpoch: bi.accessEpoch, mode: bi.mode }),
      );
      if (!opened || !(await ctx.recipientCheck(opened))) { basisOk = false; break; }
      basis.push({ id: opened.ref.id, rev: opened.ref.rev, epoch: opened.accessEpoch, type: opened.type, mode: bi.mode });
    }
    if (!basisOk) { omissions.push({ cause: 'purpose_denied', blockId: 'B6', count: 1 }); continue; }
    const recordStopping = (raw: unknown) => {
      if (stopping) return;
      const s = asRec(raw);
      const reason = asStr(s.reason, 40);
      if (typeof s.stop_recommended !== 'boolean' || !reason) return;
      stopping = {
        stop: s.stop_recommended, reason, due: Number(s.due_count) || 0,
        unc: Number(s.high_uncertainty_count) || 0, exam: Number(s.exam_urgent_count) || 0, basis,
      };
    };
    const recordKc = (kcId: string, ctrlRaw: unknown, envRaw: unknown) => {
      if (!kcId || seenKc.has(kcId)) return;
      if (ctx.heldFactIds.has(kcId)) {
        omissions.push({ cause: 'held', blockId: 'B6', count: 1 });
        return;
      }
      seenKc.add(kcId);
      const [ctrl, env] = [asRec(ctrlRaw), asRec(envRaw)];
      if (ctrl.cramming_risk === true) crammingByKc.set(kcId, basis);
      const stage = asStr(ctrl.dominant_error_stage, 24);
      if (stage) stageByKc.set(kcId, { stage, basis });
      const [action, scale, micro] = [asStr(env.action, 28), asStr(env.local_scale, 20), asStr(env.micro_response, 20)];
      if (action || scale || micro) {
        const depth = asStr(env.explanation_depth, 24) || undefined;
        policyByKc.set(kcId, {
          kcId, action: action || 'neutral_probe', scale: scale || 'expanded', micro: micro || 'fast_lane',
          ...(depth ? { depth } : {}), shift: env.representation_shift === true, basis,
        });
      }
    };
    if (isProjected) {
      const est = asRec(val.estimate);
      recordStopping(est.stoppingSignal);
      const dimKc = asStr(asRec(asRec(asRec(val.input).target).dimensions).kcId);
      recordKc(dimKc || asStr(asRec(est.bucket).kcId), est.controlState, est.envPolicy);
    } else {
      recordStopping(val.stopping_signal);
      for (const raw of Array.isArray(val.beliefs_v2) ? val.beliefs_v2 : []) {
        const b = asRec(raw);
        recordKc(asStr(b.kc_id, 64), b.control_state, b.env_policy);
      }
    }
  }
  const labels = new Map<string, string>();
  const resolveLabel = async (kcId: string) => {
    const cached = labels.get(kcId);
    if (cached) return cached;
    let label = kcId.slice(0, 12);
    if (ulidExact.test(kcId) && !ctx.heldFactIds.has(kcId)) {
      for (const p of ctx.effectivePurposeMask) {
        const snap = await readAvailable(() => ctx.factReaders(p, () => true).fact(kcId as FactId, { mode: 'following' }));
        if (snap && (await ctx.recipientCheck(snap))) {
          const title = asStr(asRec(snap.value).title, 20) || asStr(asRec(snap.value).canonicalName, 20);
          if (title) label = title;
          break;
        }
      }
    }
    labels.set(kcId, label);
    return label;
  };
  const items: ContextCandidateItem[] = [];
  const pushB6 = (sourceLabel: string, priority: number, text: string, basis: readonly BasisEntry[]) =>
    items.push({ blockId: 'B6', provenance: 'system_inferred', sourceLabel, conclusionTier: 'deductive', priority, text, basis });
  if (stopping && (stopping.stop || stopping.reason !== 'no_observed_kcs')) {
    const counts = `(d=${stopping.due} u=${stopping.unc} e=${stopping.exam})`;
    const text = stopping.reason === 'fatigue_early_stop' ? `fatigue_early_stop 疲惫早停: 建议收工 ${counts}`
      : stopping.stop ? `建议收工(${stopping.reason}) ${counts}` : `节奏(${stopping.reason}) ${counts}`;
    pushB6('早停信号', 25, text, stopping.basis);
  }
  if (crammingByKc.size) {
    const kcs = [...crammingByKc.keys()].slice(0, 3);
    const names = await Promise.all(kcs.map(resolveLabel));
    pushB6('防伪熟练', 26, `cramming_risk: ${names.join('、')} 伪熟练,换表征/复测`, crammingByKc.get(kcs[0]!) ?? []);
  }
  if (stageByKc.size) {
    const entries = [...stageByKc.entries()].slice(0, 3);
    const pairs = await Promise.all(entries.map(async ([kcId, v]) => `${await resolveLabel(kcId)}=${v.stage}`));
    pushB6('主错因', 27, `dominant_error_stage: ${pairs.join(';')}`, entries[0]![1].basis);
  }
  if (policyByKc.size) {
    const chosen = [...policyByKc.values()].sort((a, b) =>
      (Number(ctx.focusIds.has(b.kcId)) - Number(ctx.focusIds.has(a.kcId)))
      || ((ENV_ACTION_PRIORITY[b.action] ?? 0) - (ENV_ACTION_PRIORITY[a.action] ?? 0)) || compareIdAsc(a.kcId, b.kcId),
    )[0]!;
    const parts = [chosen.action, chosen.scale, chosen.micro, ...(chosen.depth ? [chosen.depth] : [])];
    pushB6('交互策略', 28, `env_policy(${await resolveLabel(chosen.kcId)}): ${parts.join('/')}${chosen.shift ? ' shift=1' : ''}`, chosen.basis);
  }
  return { items, omissions };
}
