import { createHash } from 'node:crypto';
import type { CompletionTransport, TeachingProvider } from '@mangekyo/executor-llm-transport';
import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import { invokeBackgroundCompletion } from '../../../executors/teaching/authoring-shared.ts';
import { exportLearnerArchive } from '../../../kernel/src/export-archive.ts';
import {
  commandId, createLearnerHost, isRecord, listLiveFactRows, type CommandHooks, type Db, type Json, type LearnerId, type LiveFactRow,
} from '../../../kernel/src/host-api.ts';
import { deletionState, deletionWatermark } from '../../../kernel/src/lifecycle.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { claimType, manageClaimCommand } from '../../../modules/companion/claim.ts';
import { manageMemoryAssertionCommand, memoryAssertionType } from '../../../modules/companion/memory-assertion.ts';
import { manageStandingDirectiveCommand, standingDirectiveType } from '../../../modules/companion/standing-directive.ts';
import { isExtractedUnderstanding } from '../../../modules/companion/understanding.ts';
import { playbookType } from '../../../modules/learner/playbook.ts';
import { learnerPreferenceType, retractPreferenceCommand } from '../../../modules/learner/preference-values.ts';
import {
  buildDualLayerMindCapsule, canonicalCapsuleDigestPayload, planSeasonMolt, verifyMindCapsuleReplay,
  type DualLayerMindCapsule, type MindCapsuleMilestone, type SeasonMoltBelief, type SeasonMoltPlaybook,
} from '../../../modules/learner/season-molt.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { clientRequest, requestError } from '../core/endpoint-kit.ts';
import { stableId, studioLearner, studioModule } from '../core/identity.ts';
import { loadSettings as defaultLoadSettings } from '../core/settings.ts';
import { retentionComparisonWork, type openRetentionComparison } from './retention.ts';
import { listSatisfiedShadowComparisonKeys, readShadowCalibrationPkFromKeys } from './shadow-pk.ts';

export type ResolvedTestDriveProvider = TeachingProvider & { readonly id: string; readonly label: string; readonly model: string };
export type SovereigntyDeps = {
  readonly db: Db; readonly learnerId?: LearnerId; readonly loadSettings?: () => Promise<ProviderSettings>;
  readonly providerOf?: (settings: ProviderSettings, id: string) => ResolvedTestDriveProvider | undefined;
  readonly assembleContext?: (prompt: string) => Promise<string>;
  readonly retentionComparison?: ReturnType<typeof openRetentionComparison>;
  readonly learner?: LoadedModule; readonly companion?: LoadedModule;
  readonly hooks?: CommandHooks; readonly transport?: CompletionTransport; };
const MOLT_TYPES = [memoryAssertionType, claimType, standingDirectiveType, learnerPreferenceType, playbookType] as const;
const sha256Hex = (text: string) => createHash('sha256').update(text).digest('hex');
const textOf = (v: unknown, max = 400) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : '');
function scopeText(d: Record<string, unknown>): string | undefined {
  if (typeof d.scope === 'string' && d.scope.trim()) return d.scope.trim();
  if (isRecord(d.scope)) {
    const parts = [d.scope.subject, d.scope.context, d.scope.activity, d.scope.object, d.scope.kind]
      .filter((x): x is string => typeof x === 'string' && Boolean(x.trim()));
    if (parts.length) return parts.join(' ');
  }
  const kw = isRecord(d.match) ? textOf(d.match.keyword) : '';
  return kw || (Array.isArray(d.tags) ? d.tags.filter((t): t is string => typeof t === 'string').join(' ') : undefined);
}
function toMoltPlaybook(id: string, data: unknown, sticky: boolean): SeasonMoltPlaybook {
  const d = isRecord(data) ? data : {}, gov = isRecord(d.governance) ? d.governance : {}, lift = isRecord(d.lift) ? d.lift : {};
  const rawSteps = Array.isArray(d.action_how) ? d.action_how : Array.isArray(d.strategy_steps) ? d.strategy_steps : [];
  const actionHow = rawSteps.filter((s): s is string => typeof s === 'string' && Boolean(s.trim()));
  const status = typeof d.status === 'string' ? d.status : undefined;
  const verifiedStatus = lift.verdict === 'verified' ? 'verified' : status;
  return {
    id, actionHow, ...(typeof d.strategyId === 'string' ? { strategyId: d.strategyId, title: actionHow[0] ?? d.strategyId } : {}),
    ...(status ? { status } : {}), ...(verifiedStatus ? { verifiedStatus } : {}), ...(sticky || gov.sticky ? { sticky: true } : {}),
    ...(typeof d.polarity === 'string' ? { polarity: d.polarity } : {}), ...(gov.learnerPin ? { learnerPin: true } : {}),
    ...(typeof lift.muHat === 'number' ? { liftMuHat: lift.muHat } : {}),
    ...(typeof lift.probPositive === 'number' ? { liftProbPositive: lift.probPositive } : {}), }; }
function toMoltBelief(row: LiveFactRow, stickyFlag: boolean): SeasonMoltBelief | null {
  const d = isRecord(row.data) ? row.data : {}, scope = scopeText(d), text = textOf(d.text) || row.id;
  const base = { id: row.id, rev: row.currentRev, text, sticky: stickyFlag || d.sticky === true, ...(scope ? { scope } : {}) };
  if (row.type === memoryAssertionType) {
    const belief = isRecord(d.belief) ? d.belief : undefined;
    if (belief?.forgotten === true) return null;
    const validUntil = textOf(d.ttl) || textOf(d.valid_until) || (isRecord(d.scope) ? textOf(d.scope.validUntil) : '') || null;
    const recordedAt = textOf(d.recordedAt) || textOf(d.recorded_at) || undefined;
    const status = textOf(d.status) || textOf(d.cognitive_state) || undefined;
    return { ...base, kind: belief ? 'hypothesis' : 'assumption', validUntil,
      ...(recordedAt ? { recordedAt } : {}), ...(status ? { status } : {}) };
  }
  if (row.type === learnerPreferenceType) return { ...base, kind: 'preference', sticky: stickyFlag };
  if (row.type === standingDirectiveType && d.status !== 'cancelled') return { ...base, kind: 'directive' };
  if (row.type === claimType && d.action !== 'forget') {
    return { ...base, kind: d.authority === 'directive' ? 'directive' : 'assumption', validUntil: textOf(d.valid_until) || null };
  }
  return null; }
function retireCommandFor(row: LiveFactRow, reqId: string): { readonly type: string; readonly input: Json } | null {
  const d = isRecord(row.data) ? row.data : {};
  if (row.type === memoryAssertionType) {
    if (!isExtractedUnderstanding(row.data))
      return { type: manageMemoryAssertionCommand, input: { action: 'retract', id: row.id, expectedRev: row.currentRev } };
    const action = isRecord(d.belief) && !d.belief.forgotten ? 'forget-hypothesis' : 'forget-extracted';
    return { type: manageMemoryAssertionCommand, input: { action, id: row.id, rev: row.currentRev, accessEpoch: row.accessEpoch } };
  }
  if (row.type === learnerPreferenceType) return { type: retractPreferenceCommand, input: { id: row.id, expectedRev: row.currentRev } };
  if (row.type === standingDirectiveType)
    return { type: manageStandingDirectiveCommand, input: { action: 'cancel', id: row.id, expectedRev: row.currentRev } };
  if (row.type !== claimType) return null;
  return { type: manageClaimCommand, input: {
    id: stableId('season-molt-forget', reqId, row.id),
    data: { action: 'forget', category: typeof d.category === 'string' ? d.category : 'preference', origin: 'learner',
      scope: isRecord(d.scope) ? d.scope : { kind: 'general' }, valid_until: null, evidence_refs: [],
      ...(d.authority === 'directive' ? { authority: 'directive' } : {}), ...(d.refusal ? { refusal: d.refusal } : {}),
      supersedes: { id: row.id, rev: row.currentRev, accessEpoch: row.accessEpoch } },
  } as unknown as Json }; }
function defaultProviderOf(s: ProviderSettings, id: string): ResolvedTestDriveProvider | undefined {
  const p = s.providers.find(item => item.id === id);
  const src = p?.baseUrl.trim() ? p : id === s.activeProviderId && s.baseUrl.trim() ? { ...s, id, label: s.model || id } : undefined;
  return src && { id: src.id, label: src.label || src.model || src.id, baseUrl: src.baseUrl, protocol: src.protocol, model: src.model,
    ...(src.apiKey ? { apiKey: src.apiKey } : {}), ...(src.reasoningEffort ? { reasoningEffort: src.reasoningEffort } : {}) }; }
export function openSovereigntyService(deps: SovereigntyDeps) {
  const host = createLearnerHost(deps.db, deps.learnerId ?? studioLearner);
  const loadSettings = deps.loadSettings ?? defaultLoadSettings, providerOf = deps.providerOf ?? defaultProviderOf;
  const hooks = deps.hooks ?? createStudioCommandHooks();
  let activePriorBundle: 'shipped' | 'builtin' = 'shipped';
  async function runSeasonMolt(raw: Record<string, unknown>) {
    const seasonLabel = textOf(raw.seasonLabel, 80) || `${new Date().getUTCFullYear()}-换季`;
    const retiredGradePrefix = textOf(raw.retiredGradePrefix, 80) || undefined, dryRun = raw.dryRun === true;
    const reqId = dryRun ? (textOf(raw.requestId, 120) || 'dry-run') : clientRequest(raw.requestId);
    const { rows, stickyIds, watermark } = await host.snapshot(async tx => {
      const [all, sticky, wm] = await Promise.all([
        listLiveFactRows(tx, { types: [...MOLT_TYPES], limit: 256 }),
        listLiveFactRows(tx, { types: [...MOLT_TYPES], stickyOnly: true, limit: 256 }), deletionWatermark(tx),
      ]);
      return { rows: all, stickyIds: new Set<string>(sticky.map(r => r.id)), watermark: wm };
    });
    const playbooks: SeasonMoltPlaybook[] = [], beliefs: SeasonMoltBelief[] = [], byId = new Map<string, LiveFactRow>();
    for (const row of rows) {
      byId.set(row.id, row);
      if (row.type === playbookType) playbooks.push(toMoltPlaybook(row.id, row.data, stickyIds.has(row.id)));
      else { const b = toMoltBelief(row, stickyIds.has(row.id)); if (b) beliefs.push(b); }
    }
    const plan = planSeasonMolt({
      seasonLabel, beliefs, playbooks, nowIso: new Date().toISOString(), ...(retiredGradePrefix ? { retiredGradePrefix } : {}),
    });
    const retiredIds: string[] = [], undoCommandIds: string[] = [];
    if (!dryRun && plan.retireIds.length) {
      const modules = [deps.learner ?? (await studioModule('learner')), deps.companion ?? (await studioModule('companion'))];
      const dispatch = host.boundHandler(modules, hooks);
      for (const id of plan.retireIds) {
        const cmd = byId.get(id) ? retireCommandFor(byId.get(id)!, reqId) : null;
        if (!cmd) continue;
        const cmdId = commandId(stableId('season-molt', reqId, id));
        await dispatch({ actor: 'learner', purpose: 'storage', id: cmdId, deletionWatermark: watermark, type: cmd.type, input: cmd.input });
        retiredIds.push(id);
        undoCommandIds.push(cmdId);
      }
    }
    const finalRetired = dryRun ? plan.retireIds : retiredIds;
    return { seasonLabel, dryRun, retiredCount: finalRetired.length, preservedPlaybookCount: plan.preservedPlaybooks.length,
      retiredIds: finalRetired, preservedPlaybooks: plan.preservedPlaybooks, undoCommandIds, summary: plan.summary }; }
  async function exportMindCapsule(options: { readonly seasonLabel?: string } = {}) {
    const seasonLabel = textOf(options.seasonLabel, 80) || `${new Date().getUTCFullYear()}-六年归档`;
    const archive = await host.snapshot(tx => exportLearnerArchive(tx, { learnerId: host.learner }));
    const playbooks = archive.facts.filter(f => f.type === playbookType).map(f => toMoltPlaybook(f.id, f.value, f.sticky));
    const { preservedPlaybooks } = planSeasonMolt({ seasonLabel, beliefs: [], playbooks, nowIso: archive.exportedAt });
    const milestones: MindCapsuleMilestone[] = archive.derivations.filter(d => d.lifecycle === 'effective').slice(0, 12).map((d, idx) => ({
      label: `${d.slotType.split('.').pop() ?? '里程碑'} #${idx + 1}`, date: archive.exportedAt.slice(0, 10),
      ...(isRecord(d.value) && typeof d.value.probability === 'number' ? { mastery: d.value.probability } : {}) }));
    const capsule = buildDualLayerMindCapsule({
      learnerLabel: 'Mangekyō 学习者', seasonLabel, exportedAt: archive.exportedAt,
      deletionWatermark: archive.deletionWatermark, archive, preservedPlaybooks, milestones });
    return { ...capsule, sha256: sha256Hex(capsule.canonicalDigestPayload) }; }
  async function verifyCapsuleReplay(raw: Record<string, unknown>) {
    const candidate = (isRecord(raw.capsule) ? raw.capsule : raw) as unknown as DualLayerMindCapsule;
    if (!isRecord(candidate) || !isRecord(candidate.replayStream)) throw requestError(400, '缺少有效的心智胶囊载荷。');
    const replay = verifyMindCapsuleReplay(candidate, sha256Hex(canonicalCapsuleDigestPayload(candidate)));
    const { watermark, tombstones } = await host.snapshot(async tx => ({
      watermark: await deletionWatermark(tx), tombstones: (await deletionState(tx)).tombstones }));
    const wmErrors: string[] = [];
    const capWm = String(candidate.replayStream.deletionWatermark ?? candidate.deletionWatermark ?? '');
    let watermarkSafe = /^\d+$/.test(capWm) && BigInt(capWm) >= BigInt(watermark);
    if (!watermarkSafe) wmErrors.push(`胶囊删除水位(${capWm || '空'})落后于本机最新水位(${watermark})。`);
    const burned = new Set(tombstones.map(t => t.id));
    for (const ev of candidate.replayStream.events ?? []) {
      if (burned.has(ev.factId)) { watermarkSafe = false; wmErrors.push(`胶囊包含已永久删除记录(${ev.factId})。`); }
    }
    return { ok: replay.ok && watermarkSafe, replayedFactCount: replay.replayedFactCount,
      preservedPlaybookCount: replay.preservedPlaybookCount, digestValid: replay.digestValid,
      watermarkSafe, errors: [...replay.errors, ...wmErrors] }; }
  async function runDualModelTestDrive(raw: Record<string, unknown>) {
    const prompt = textOf(raw.prompt, 2000), providerAId = textOf(raw.providerAId, 120), providerBId = textOf(raw.providerBId, 120);
    if (!prompt) throw requestError(400, '请输入用于对比试驾的问题。');
    if (!providerAId || !providerBId) throw requestError(400, '请选择两位已配置的模型。');
    const settings = await loadSettings(), provA = providerOf(settings, providerAId), provB = providerOf(settings, providerBId);
    if (!provA || !provB) throw requestError(400, '所选模型配置不存在或缺少接口地址。');
    const contextText = deps.assembleContext ? await deps.assembleContext(prompt) : await host.snapshot(async tx => {
      const types = [playbookType, learnerPreferenceType, memoryAssertionType];
      const rows = await listLiveFactRows(tx, { types, purpose: 'teaching', limit: 12 });
      const lines = rows.map(r => `[${r.type}] ${textOf(isRecord(r.data) ? r.data.text ?? r.data.strategyId : '', 160)}`);
      return lines.join('\n') || '无教学记忆。'; });
    const messages = [
      { role: 'system' as const, content: `你是学习同伴。仅基于以下只读上下文回答，不写记忆：\n${contextText}` },
      { role: 'user' as const, content: prompt }];
    const runOne = async (p: ResolvedTestDriveProvider) => {
      const t0 = Date.now();
      try {
        const res = await invokeBackgroundCompletion(p, messages, {
          requestPrefix: 'dual-test-drive', maxTokens: 512, timeoutMs: 20_000,
          ...(deps.transport ? { transport: deps.transport } : {}),
        });
        return { providerId: p.id, label: p.label, model: res.reportedModel ?? res.model,
          reply: res.content, latencyMs: Date.now() - t0, ok: true };
      } catch (error) {
        return { providerId: p.id, label: p.label, model: p.model, reply: '', latencyMs: Date.now() - t0, ok: false,
          error: error instanceof Error ? error.message : '模型调用失败。' };
      } };
    return { prompt, contextDigest: sha256Hex(contextText), runs: await Promise.all([runOne(provA), runOne(provB)]) }; }
  async function runCognitionShadowReplay(raw: Record<string, unknown> = {}) {
    if (raw.priorBundle !== undefined && raw.priorBundle !== 'shipped' && raw.priorBundle !== 'builtin')
      throw requestError(400, '先验包仅支持 shipped 或 builtin。');
    if (raw.priorBundle) activePriorBundle = raw.priorBundle;
    const targetMethod = raw.method === 'cognition@6' ? 'cognition@6' : 'cognition@6.1';
    const keys = Array.isArray(raw.keys) ? raw.keys.filter((k): k is string => typeof k === 'string' && Boolean(k.trim())) : [];
    const reqId = textOf(raw.requestId, 120) || stableId('cognition-shadow', targetMethod, activePriorBundle, String(Date.now()));
    const triggered = deps.retentionComparison && keys.length
      ? await deps.retentionComparison.start({ method: targetMethod, keys, requestId: reqId }) : null;
    const satisfied = deps.retentionComparison
      ? await host.snapshot(tx => listSatisfiedShadowComparisonKeys(tx, retentionComparisonWork)) : [];
    const comparison = deps.retentionComparison
      ? await readShadowCalibrationPkFromKeys(satisfied, key => deps.retentionComparison!.get(key)) : null;
    return { activePriorBundle, targetMethod, baselineMethod: targetMethod === 'cognition@6.1' ? 'cognition@6' : 'cognition@6.1',
      liveMasteryUntouched: true, triggered, comparison }; }
  return { runSeasonMolt, exportMindCapsule, verifyCapsuleReplay, runDualModelTestDrive, runCognitionShadowReplay };
}
