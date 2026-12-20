import {
  listFactsStatus, listLiveFactRows, manifestFactInputs, parseManifest,
  revalidateSnapshotManifest, turnOnlyPurpose,
  type LiveFactRow, type Manifest, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { type BanditActionKind } from '@mangekyo/python-deriver';
import { workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { claimType, parseRefusalClaim } from '@mangekyo/module-companion/views/claim';
import { surfaceActivityType } from '@mangekyo/module-companion/views/surface-activity';
import { assetType, textbookPageType } from '@mangekyo/module-content/views/asset-contract';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { alignmentDecisionType } from '@mangekyo/module-plan/views/strategic-alignment';
import { asRecord, trimmedStr } from '@mangekyo/module-plan/views/validation';
import { ulidExact } from '../core/identity.ts';

export const OFFERING_FACT_TYPE = 'companion.offering';
export const CAPTURE_SOURCE_TYPE = 'capture.source';
export const TEXT_MATERIAL_TYPE = 'activity.textMaterial';
const TURN_ONLY_PREFIX = turnOnlyPurpose('');

const ACTION_KINDS: readonly BanditActionKind[] = [
  'micro_practice', 'counterexample_card', 'minefield_block',
  'targeted_lesson', 'deep_inquiry', 'wait',
];
const INACTIVE_STATUSES = new Set([
  'archived', 'merged', 'deleted', 'revoked', 'retracted', 'withdrawn', 'disabled', 'inactive', 'superseded',
]);

export type LongHorizonPrivacyAudit = Readonly<{
  readonly excludedHeldCount: number;
  readonly excludedTombstonedCount: number;
  readonly excludedCuriosityCount: number;
  readonly excludedTurnOnlyCount: number;
  readonly excludedPurposeCount: number;
}>;

export type PrivacyCounters = {
  excludedHeldCount: number;
  excludedTombstonedCount: number;
  excludedCuriosityCount: number;
  excludedTurnOnlyCount: number;
  excludedPurposeCount: number;
};

export function emptyPrivacyAudit(): LongHorizonPrivacyAudit {
  return {
    excludedHeldCount: 0,
    excludedTombstonedCount: 0,
    excludedCuriosityCount: 0,
    excludedTurnOnlyCount: 0,
    excludedPurposeCount: 0,
  };
}

export function actionKindFromString(raw: unknown): BanditActionKind | null {
  const s = trimmedStr(raw);
  return (ACTION_KINDS as readonly string[]).includes(s) ? (s as BanditActionKind) : null;
}

export function isTurnOnlyRow(row: LiveFactRow): boolean {
  if (row.purpose.some(p => p === 'turn_only' || p === 'turn-only' || p.startsWith(TURN_ONLY_PREFIX))) {
    return true;
  }
  const d = asRecord(row.data);
  return d.turnOnly === true || d.retention === 'turn_only' || d.retention === 'ephemeral';
}

export function isInactiveFactData(row: LiveFactRow): boolean {
  const d = asRecord(row.data);
  if (Object.keys(d).length === 0) return true;
  if (d.archived === true || d.deleted === true || d.revoked === true || d.retracted === true
    || d.withdrawn === true || d.withdrawn === 'true' || d.merged === true
    || d.disabled === true || d.enabled === false || d.active === false) {
    return true;
  }
  if (d.mergedInto != null || d.merged_into != null || d.mergedIntoId != null) return true;
  for (const field of [d.status, d.state, d.lifecycle]) {
    const val = trimmedStr(field).toLowerCase();
    if (val && INACTIVE_STATUSES.has(val)) return true;
  }
  if (row.type === 'content.knowledgeEdge') {
    const body = asRecord(d.edge);
    const bodyStatus = trimmedStr(body.status).toLowerCase();
    if (bodyStatus && INACTIVE_STATUSES.has(bodyStatus)) return true;
    if (body.revoked === true || body.retracted === true || body.active === false) return true;
  }
  return false;
}

export function isRevokedOfferingData(row: LiveFactRow): boolean {
  const d = asRecord(row.data);
  if (Object.keys(d).length === 0) return true;
  if (d.deleted === true || d.revoked === true || d.retracted === true) return true;
  for (const field of [d.status, d.state, d.lifecycle]) {
    const val = trimmedStr(field).toLowerCase();
    if (val === 'deleted' || val === 'revoked' || val === 'retracted') return true;
  }
  return false;
}

export function parseTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value.trim());
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

export function firstTimestampMs(obj: Record<string, unknown>, fields: readonly string[]): number | null {
  for (const key of fields) {
    const ms = parseTimestampMs(obj[key]);
    if (ms !== null) return ms;
  }
  return null;
}

export function isRowAfterAsOf(row: LiveFactRow, asOfMs: number): boolean {
  const d = asRecord(row.data);
  if (row.type === alignmentDecisionType) {
    const ms = parseTimestampMs(d.decidedAt);
    return ms !== null && ms > asOfMs;
  }
  if (row.type === surfaceActivityType) {
    const ms = parseTimestampMs(d.at);
    return ms !== null && ms > asOfMs;
  }
  if (row.type === claimType) {
    const belief = asRecord(d.belief);
    const ms = firstTimestampMs(d, [
      'managed_at', 'savedAt', 'createdAt', 'recordedAt', 'occurredAt',
      'at', 'decidedAt', 'valid_from', 'validFrom', 'updatedAt',
    ]) ?? firstTimestampMs(belief, ['managed_at', 'savedAt', 'createdAt', 'recordedAt', 'occurredAt', 'at']);
    return ms !== null && ms > asOfMs;
  }
  if (row.type === workbookAttemptType) {
    const ms = firstTimestampMs(d, ['submittedAt', 'occurredAt', 'createdAt', 'at']);
    return ms !== null && ms > asOfMs;
  }
  if (row.type === OFFERING_FACT_TYPE) {
    const artifact = asRecord(d.artifact);
    const ms = firstTimestampMs(d, ['validFrom', 'createdAt', 'recordedAt', 'preparedAt', 'at'])
      ?? parseTimestampMs(artifact.preparedAt);
    return ms !== null && ms > asOfMs;
  }
  if (row.type === 'learner.misconception' || row.type === 'learner.misconceptionPattern') {
    const ms = firstTimestampMs(d, [
      'createdAt', 'recordedAt', 'occurredAt', 'observedAt', 'detectedAt', 'at', 'lastSeenAt', 'updatedAt',
    ]);
    return ms !== null && ms > asOfMs;
  }
  const ms = firstTimestampMs(d, ['createdAt', 'recordedAt', 'occurredAt', 'ingestedAt', 'savedAt', 'at'])
    ?? parseTimestampMs(d.updatedAt);
  return ms !== null && ms > asOfMs;
}

export function allowFact(
  row: LiveFactRow,
  held: ReadonlySet<string>,
  tombstoned: ReadonlySet<string>,
  requireTeaching: boolean,
  counters?: PrivacyCounters,
): boolean {
  if (held.has(row.id)) {
    if (counters) counters.excludedHeldCount += 1;
    return false;
  }
  if (tombstoned.has(row.id)) {
    if (counters) counters.excludedTombstonedCount += 1;
    return false;
  }
  if (isTurnOnlyRow(row)) {
    if (counters) counters.excludedTurnOnlyCount += 1;
    return false;
  }
  if (isCuriosityIsolated({ type: row.type, purpose: row.purpose, value: row.data })) {
    if (counters) counters.excludedCuriosityCount += 1;
    return false;
  }
  if (requireTeaching && !row.purpose.includes('teaching') && !row.purpose.includes('all')) {
    if (counters) counters.excludedPurposeCount += 1;
    return false;
  }
  return true;
}

export function refIdOf(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  const obj = asRecord(value);
  const inner = asRecord(obj.sourceUse ?? obj.fact);
  return trimmedStr(inner.id) || trimmedStr(obj.id) || trimmedStr(obj.factId)
    || trimmedStr(obj.materialId) || trimmedStr(obj.sourceId);
}

export function collectRefIds(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    const s = value.trim();
    if (s) out.add(s);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectRefIds(item, out);
    return;
  }
  if (value && typeof value === 'object') {
    const id = refIdOf(value);
    if (id) out.add(id);
  }
}

export function extractBriefGoalId(briefId: string): string {
  if (!briefId.startsWith('drift:')) return '';
  const parts = briefId.split(':');
  return parts[1] ?? '';
}

export function parseAlignmentTombstoneParts(d: Record<string, unknown>, fallbackId: string) {
  const tk = trimmedStr(d.tombstoneKey);
  const parts = tk ? tk.split(':') : [];
  const rawTarget = trimmedStr(d.tombstoneTargetId) || parts[1] || trimmedStr(d.briefId) || fallbackId;
  const rawIntent = trimmedStr(d.tombstoneIntentKey)
    || (parts.length > 2 ? parts.slice(2).join(':') : '')
    || 'alignment';
  return { tk, targetId: rawTarget, intentKey: rawIntent };
}

export function extractUpstreamIds(row: LiveFactRow): readonly string[] {
  const d = asRecord(row.data);
  const out = new Set<string>();
  if (row.type === workbookAttemptType) {
    collectRefIds(d.paperId, out);
    collectRefIds(d.sourceUse, out);
    collectRefIds(d.materialId, out);
    collectRefIds(d.basis, out);
    collectRefIds(d.conceptIds, out);
    const paper = asRecord(d.paper);
    collectRefIds(paper.materialId, out);
    collectRefIds(paper.sourceId, out);
    collectRefIds(paper.basis, out);
    if (Array.isArray(paper.questions)) {
      for (const rawQ of paper.questions) {
        const q = asRecord(rawQ);
        collectRefIds(q.sourceQuestionRef, out);
        collectRefIds(q.conceptIds, out);
        collectRefIds(q.sourceBasis, out);
        collectRefIds(q.intakeBasis, out);
        collectRefIds(q.sharedMaterials, out);
      }
    }
  } else if (row.type === assetType || row.type === textbookPageType
    || row.type === CAPTURE_SOURCE_TYPE || row.type === TEXT_MATERIAL_TYPE) {
    collectRefIds(d.sourceId, out);
    collectRefIds(d.paperId, out);
    collectRefIds(d.materialId, out);
    collectRefIds(d.sourceUse, out);
    collectRefIds(d.basis, out);
    collectRefIds(d.sourceUses, out);
    collectRefIds(d.sources, out);
    collectRefIds(d.conceptIds, out);
    collectRefIds(d.mergedInto, out);
    collectRefIds(d.merged_into, out);
    collectRefIds(d.mergedIntoId, out);
  } else if (row.type === 'learner.misconception' || row.type === 'learner.misconceptionPattern') {
    collectRefIds(d.conceptId, out);
    collectRefIds(d.kcId, out);
    collectRefIds(d.attemptId, out);
    collectRefIds(d.paperId, out);
    collectRefIds(d.sourceId, out);
    collectRefIds(d.turnId, out);
    collectRefIds(d.sourceRefs, out);
    collectRefIds(d.evidence, out);
    collectRefIds(d.sources, out);
    collectRefIds(d.basis, out);
    collectRefIds(d.attemptIds, out);
    collectRefIds(d.mergedIntoId, out);
    collectRefIds(d.mergedInto, out);
    collectRefIds(d.merged_into, out);
  } else if (row.type === OFFERING_FACT_TYPE) {
    collectRefIds(d.target, out);
    collectRefIds(d.sources, out);
    collectRefIds(asRecord(d.sources).facts, out);
    collectRefIds(d.basis, out);
    const goal = trimmedStr(d.goal);
    if (ulidExact.test(goal)) out.add(goal);
    if (d.manifest) {
      try {
        for (const inp of parseManifest(d.manifest).inputs) {
          if (inp.kind === 'fact') out.add(inp.id);
        }
      } catch {
        // Invalid embedded manifest is handled separately.
      }
    }
  } else if (row.type === 'content.knowledgeEdge') {
    const body = asRecord(d.edge ?? d);
    collectRefIds(body.from_ref ?? body.from, out);
    collectRefIds(body.to_ref ?? body.to, out);
    collectRefIds(body.sourceUses, out);
    collectRefIds(d.sourceUses, out);
    collectRefIds(d.basis, out);
  } else if (row.type === 'activity.workbookPaper') {
    collectRefIds(d.materialId, out);
    collectRefIds(d.sourceId, out);
    collectRefIds(d.basis, out);
    if (Array.isArray(d.questions)) {
      for (const rawQ of d.questions) {
        const q = asRecord(rawQ);
        collectRefIds(q.sourceQuestionRef, out);
        collectRefIds(q.conceptIds, out);
        collectRefIds(q.sourceBasis, out);
        collectRefIds(q.intakeBasis, out);
        collectRefIds(q.sharedMaterials, out);
      }
    }
  } else {
    collectRefIds(d.sourceId, out);
    collectRefIds(d.paperId, out);
    collectRefIds(d.materialId, out);
    collectRefIds(d.basis, out);
  }
  out.delete(row.id);
  return [...out];
}

export function extractUndoCommandTargets(
  cmd: { readonly input: unknown; readonly receipt: unknown },
  undoneOriginals?: ReadonlyMap<string, { readonly input: unknown }>,
): readonly string[] {
  const out = new Set<string>();
  const env = asRecord(cmd.input);
  const inp = asRecord(env.input ?? cmd.input);
  collectRefIds(inp.id, out);
  collectRefIds(inp.targetId, out);
  const receipt = asRecord(cmd.receipt);
  if (Array.isArray(receipt.wrote)) {
    for (const w of receipt.wrote) collectRefIds(asRecord(w).id, out);
  }
  const origCmdId = trimmedStr(inp.commandId) || trimmedStr(asRecord(receipt.output).undoneCommandId);
  if (origCmdId && undoneOriginals) {
    const orig = undoneOriginals.get(origCmdId);
    if (orig) {
      const origEnv = asRecord(orig.input);
      const origInp = asRecord(origEnv.input ?? orig.input);
      const origVal = asRecord(origInp.value);
      const origData = asRecord(origInp.data);
      collectRefIds(origInp.target, out);
      collectRefIds(origInp.targetId, out);
      collectRefIds(origVal.target, out);
      collectRefIds(origVal.targetId, out);
      collectRefIds(origData.activityId, out);
    }
  }
  return [...out];
}

export function extractUndoCommandMeta(
  cmd: { readonly input: unknown; readonly receipt: unknown },
  undoneOriginals: ReadonlyMap<string, { readonly input: unknown }>,
) {
  const env = asRecord(cmd.input);
  const inp = asRecord(env.input ?? cmd.input);
  const receipt = asRecord(cmd.receipt);
  const origCmdId = trimmedStr(inp.commandId) || trimmedStr(asRecord(receipt.output).undoneCommandId);
  if (!origCmdId) return undefined;
  const orig = undoneOriginals.get(origCmdId);
  if (!orig) return undefined;
  const origEnv = asRecord(orig.input);
  const origInp = asRecord(origEnv.input ?? orig.input);
  const origVal = asRecord(origInp.value);
  const intentKey = trimmedStr(origVal.intentKey) || trimmedStr(origVal.intent)
    || trimmedStr(origInp.intentKey) || trimmedStr(origInp.intent) || undefined;
  const actionKind = actionKindFromString(origVal.actionKind ?? origInp.actionKind) ?? undefined;
  return { intentKey, actionKind };
}

export function isUndoCommandAfterAsOf(
  cmd: { readonly input: unknown; readonly receipt: unknown },
  asOfMs: number,
): boolean {
  const env = asRecord(cmd.input);
  const inp = asRecord(env.input ?? cmd.input);
  const receipt = asRecord(cmd.receipt);
  const ms = firstTimestampMs(inp, ['now', 'at', 'undoneAt', 'createdAt', 'recordedAt'])
    ?? firstTimestampMs(env, ['now', 'at', 'createdAt'])
    ?? firstTimestampMs(receipt, ['at', 'createdAt', 'recordedAt']);
  return ms !== null && ms > asOfMs;
}

export function extractFeedbackAndPlanTargetIds(
  planRows: readonly LiveFactRow[],
  feedbackRows: readonly LiveFactRow[],
  undoCommands: readonly { readonly input: unknown; readonly receipt: unknown }[],
  undoneOriginals: ReadonlyMap<string, { readonly input: unknown }>,
  asOfMs: number,
): readonly string[] {
  const out = new Set<string>();
  for (const row of planRows) {
    if (row.type !== alignmentDecisionType) continue;
    const d = asRecord(row.data);
    const { targetId } = parseAlignmentTombstoneParts(d, row.id);
    if (targetId) out.add(targetId);
    const goalId = extractBriefGoalId(trimmedStr(d.briefId));
    if (goalId) out.add(goalId);
    if (Array.isArray(d.appliedTargets)) {
      for (const t of d.appliedTargets) collectRefIds(asRecord(t).factId, out);
    }
  }
  for (const row of feedbackRows) {
    const d = asRecord(row.data);
    if (row.type === surfaceActivityType) {
      collectRefIds(d.id, out);
      collectRefIds(d.directiveId, out);
    } else if (row.type === claimType) {
      const parsed = parseRefusalClaim(row.data, asOfMs);
      for (const tid of parsed.targetIds) out.add(tid);
      if (parsed.goal) out.add(parsed.goal);
      const scope = asRecord(d.scope);
      collectRefIds(scope.object, out);
      collectRefIds(scope.basis, out);
      collectRefIds(d.evidence_refs, out);
      collectRefIds(d.supersedes, out);
    }
  }
  for (const cmd of undoCommands) {
    for (const id of extractUndoCommandTargets(cmd, undoneOriginals)) out.add(id);
  }
  return [...out];
}

export function derivationValueTimestampMs(val: Record<string, unknown>): number | null {
  const summary = asRecord(val.summary);
  return firstTimestampMs(val, [
    'as_of', 'asOf', 'computedAt', 'generatedAt', 'evaluatedAt', 'recordedAt', 'createdAt', 'at',
  ]) ?? firstTimestampMs(summary, ['as_of', 'asOf', 'computedAt', 'evaluatedAt', 'at']);
}

function isPurposeAllowedForDerivation(purpose: string): boolean {
  if (purpose === 'curiosity' || purpose === 'turn_only' || purpose === 'turn-only') return false;
  if (purpose.startsWith(TURN_ONLY_PREFIX)) return false;
  return purpose === 'teaching' || purpose === 'all';
}

export async function batchLoadLiveFacts(
  tx: ReadTransaction,
  ids: readonly string[],
): Promise<Map<string, LiveFactRow>> {
  const ulids = [...new Set(ids.filter(id => ulidExact.test(id)))];
  const map = new Map<string, LiveFactRow>();
  for (let i = 0; i < ulids.length; i += 512) {
    const rows = await listLiveFactRows(tx, { ids: ulids.slice(i, i + 512) });
    for (const row of rows) map.set(row.id, row);
  }
  return map;
}

export async function batchLoadRetractedIds(
  tx: ReadTransaction,
  ids: readonly string[],
): Promise<Set<string>> {
  const ulids = [...new Set(ids.filter(id => ulidExact.test(id)))];
  const retracted = new Set<string>();
  for (let i = 0; i < ulids.length; i += 512) {
    const statuses = await listFactsStatus(tx, ulids.slice(i, i + 512));
    for (const st of statuses) {
      if (st.retractedRev !== null) retracted.add(st.id);
    }
  }
  return retracted;
}

export async function verifyDerivations<Row extends { readonly value: unknown; readonly manifest: unknown }>(
  tx: ReadTransaction,
  rows: readonly Row[],
  asOfMs: number,
  held: ReadonlySet<string>,
  tombstoned: ReadonlySet<string>,
  taintedIds: ReadonlySet<string>,
  futureIds: ReadonlySet<string>,
  liveRowById: ReadonlyMap<string, LiveFactRow>,
  counters: PrivacyCounters,
): Promise<readonly Row[]> {
  const verified: Row[] = [];
  for (const row of rows) {
    const outcome = asRecord(row.value);
    if (outcome.kind !== 'value') continue;
    const val = asRecord(outcome.value);
    const valTs = derivationValueTimestampMs(val);
    if (valTs !== null && valTs > asOfMs) continue;
    let manifest: Manifest;
    try {
      manifest = parseManifest(row.manifest);
    } catch {
      continue;
    }
    if (!isPurposeAllowedForDerivation(manifest.purpose)) continue;
    const verdict = await revalidateSnapshotManifest(tx, manifest, 'teaching');
    if (verdict.kind !== 'valid') continue;
    const factInputs = await manifestFactInputs(tx, manifest.inputs);
    if (factInputs.length === 0) continue;
    let ok = true;
    for (const fi of factInputs) {
      if (held.has(fi.id) || tombstoned.has(fi.id) || taintedIds.has(fi.id) || futureIds.has(fi.id)) {
        ok = false;
        break;
      }
      const live = liveRowById.get(fi.id);
      if (!live || !allowFact(live, held, tombstoned, true, counters)
        || isInactiveFactData(live) || isRowAfterAsOf(live, asOfMs)) {
        ok = false;
        break;
      }
    }
    if (ok) verified.push(row);
  }
  return verified;
}
