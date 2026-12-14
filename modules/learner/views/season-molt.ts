import { canonicalJsonString, createHmac, isRecord } from '@mangekyo/kernel';
export const MIND_CAPSULE_SCHEMA_VERSION = 'mangekyo.mind-capsule.v1' as const;
const STALE_STATUSES = new Set(['stale', 'stale_review', 'expired', 'demoted']);
export type SeasonMoltBelief = Readonly<{ id: string; rev?: number; text: string; scope?: string; sticky?: boolean;
  kind: 'hypothesis' | 'assumption' | 'directive' | 'preference' | 'playbook';
  status?: string; validUntil?: string | null; recordedAt?: string; }>;
export type SeasonMoltPlaybook = Readonly<{ id: string; title?: string; strategyId?: string; scope?: string;
  actionHow?: readonly string[]; verifiedStatus?: string; status?: string; polarity?: string;
  sticky?: boolean; learnerPin?: boolean; liftMuHat?: number; liftProbPositive?: number; }>;
export type MindCapsuleMilestone = Readonly<{ label: string; date: string; mastery?: number; note?: string }>;
export type MindCapsuleEvent = Readonly<{ seq: number; factId: string; type: string; rev: number;
  status: 'active' | 'retracted'; value: unknown; purpose: readonly string[]; recordedAt: string; }>;
export type DualLayerMindCapsule = ReturnType<typeof buildDualLayerMindCapsule> & { readonly sha256?: string };
type ArchiveFact = Readonly<{ id: string; type: string; currentRev: number; purpose: readonly string[]; sticky?: boolean;
  value: unknown; createdTick?: string; changedTick?: string;
  revisions?: readonly { rev: number; kind?: string; purpose: readonly string[]; tick?: string; data: unknown }[]; }>;
export const isEph = (p: readonly string[], v: unknown) =>
  p.includes('ephemeral_24h') || (isRecord(v) && (v.purposePreset === 'ephemeral_24h' || v.retention === 'ephemeral_24h'));
export const isTomb = (v: unknown) => isRecord(v) && Boolean(v.tombstoned || v.erased || v.permanentlyErased);
const esc = (s: string) => s.replace(/[\u0000-\u001f]/g, '')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
// 此摘要仅用于校验导出内容的完整性，不构成安全认证边界。
const hmac = (p: string) => createHmac('sha256', MIND_CAPSULE_SCHEMA_VERSION).update(p).digest('hex');
export const keepPb = (p: SeasonMoltPlaybook) => p.status !== 'demoted' && p.verifiedStatus !== 'demoted' && (
  p.verifiedStatus === 'verified' || p.status === 'verified' || Boolean(p.sticky || p.learnerPin)
  || (p.polarity !== 'anti_pattern' && (p.liftMuHat ?? 0) >= 0.08 && (p.liftProbPositive ?? 1) >= 0.7));
export function planSeasonMolt(input: Readonly<{ seasonLabel: string; retiredGradePrefix?: string; nowIso: string;
  beliefs: readonly SeasonMoltBelief[]; playbooks: readonly SeasonMoltPlaybook[]; }>) {
  const preservedPlaybooks = input.playbooks.filter(keepPb), keepIds = new Set(preservedPlaybooks.map(p => p.id));
  const prefix = input.retiredGradePrefix?.trim().toLowerCase() ?? '', nowMs = Date.parse(input.nowIso);
  const retireIds = [...new Set(input.beliefs.filter(b =>
    !b.sticky && b.kind !== 'playbook' && !keepIds.has(b.id) && b.status !== 'verified' && b.status !== 'pinned' && (
      (Boolean(prefix) && `${b.scope ?? ''} ${b.text}`.toLowerCase().includes(prefix))
      || Boolean(b.validUntil && b.validUntil <= input.nowIso) || Boolean(b.status && STALE_STATUSES.has(b.status))
      || ((b.kind === 'hypothesis' || b.kind === 'assumption') && Boolean(b.recordedAt)
        && Number.isFinite(nowMs) && nowMs - Date.parse(b.recordedAt!) > 120 * 86_400_000)
    )).map(b => b.id))];
  const summary = `季节蜕皮(${input.seasonLabel}): 退役 ${retireIds.length} 条, 保留 ${preservedPlaybooks.length} 条经验`;
  return { seasonLabel: input.seasonLabel, retireIds, preservedPlaybooks, summary }; }
export const canonicalCapsuleDigestPayload = (c: { seasonLabel: string; deletionWatermark: string;
  preservedPlaybooks: readonly SeasonMoltPlaybook[]; replayStream: { schemaVersion: string; events: readonly MindCapsuleEvent[] }; }) =>
  canonicalJsonString({ schemaVersion: c.replayStream.schemaVersion, seasonLabel: c.seasonLabel,
    deletionWatermark: c.deletionWatermark, preservedPlaybookIds: c.preservedPlaybooks.map(p => p.id).sort(),
    events: c.replayStream.events });
export function buildDualLayerMindCapsule(input: Readonly<{ learnerLabel: string; seasonLabel: string; exportedAt: string;
  deletionWatermark: string; archive: { readonly facts: readonly ArchiveFact[] };
  preservedPlaybooks: readonly SeasonMoltPlaybook[]; milestones: readonly MindCapsuleMilestone[]; }>) {
  const { learnerLabel, seasonLabel, exportedAt, deletionWatermark, preservedPlaybooks, milestones } = input;
  const safe = input.archive.facts.filter(f => !isEph(f.purpose, f.value) && !isTomb(f.value));
  const rules = safe.flatMap(f => ((f.type === 'learner.preference' || f.type === 'companion.standingDirective' || f.sticky)
    && isRecord(f.value) && typeof f.value.text === 'string' && f.value.text.trim() ? [`- ${f.value.text.trim().slice(0, 180)}`] : []));
  const events: MindCapsuleEvent[] = safe.flatMap(f => (f.revisions?.length ? f.revisions : [{
    rev: f.currentRev, kind: 'value', purpose: f.purpose, tick: f.changedTick ?? f.createdTick, data: f.value,
  }]).filter(r => !isEph(r.purpose, r.data) && !isTomb(r.data)).map(r => ({
    factId: f.id, type: f.type, rev: r.rev, status: (r.kind === 'retract' ? 'retracted' : 'active') as 'active' | 'retracted',
    value: r.data, purpose: [...r.purpose], recordedAt: r.tick ?? exportedAt,
  }))).sort((a, b) => a.rev - b.rev || (a.factId < b.factId ? -1 : a.factId > b.factId ? 1 : 0))
    .map((ev, i) => ({ seq: i + 1, ...ev }));
  const pts = (milestones.length ? milestones.slice(0, 12)
    : [{ label: '起点', date: exportedAt, mastery: 0.3 }, { label: seasonLabel, date: exportedAt, mastery: 0.8 }]).map((m, i, a) => [
    64 + Math.round((i / Math.max(1, a.length - 1)) * 592),
    188 - Math.round(Math.max(0, Math.min(1, m.mastery ?? 0.4 + i * 0.08)) * 116), esc(m.label.slice(0, 14))] as const);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 720 260" role="img" aria-label="${esc(learnerLabel)}">`
    + `<rect width="720" height="260" rx="18" fill="#f7faf8"/><text x="32" y="34" font-size="15">${esc(learnerLabel)}</text>`
    + `<polyline fill="none" stroke="#255d43" stroke-width="3.5" points="${pts.map(p => `${p[0]},${p[1]}`).join(' ')}"/>`
    + pts.map(([x, y, l]) => `<circle cx="${x}" cy="${y}" r="5" fill="#2e6b4e"/><text x="${x}" y="${y - 10}">${l}</text>`).join('')
    + preservedPlaybooks.slice(0, 4).map((p, i) => `<rect x="${48 + i * 160}" y="216" width="148" height="24" rx="12" fill="#e6f2ec"/>`
      + `<text x="${60 + i * 160}" y="232">${esc((p.title ?? p.strategyId ?? '经验').slice(0, 12))}</text>`).join('') + '</svg>';
  const markdown = [`# ${learnerLabel} · 心智胶囊（${seasonLabel}）`, `- 导出：${exportedAt} | 水位：${deletionWatermark}`,
    '\n## 跨年可迁移经验 (Verified Playbooks)',
    ...(preservedPlaybooks.length
      ? preservedPlaybooks.map(p => `- **${p.title ?? p.strategyId ?? p.id}**：${p.actionHow?.[0] ?? '保留'}`) : ['- 暂无']),
    '\n## 六年成长里程碑 (Milestones)', ...(milestones.length ? milestones.map(m => `- ${m.date} · ${m.label}`) : ['- 暂无']),
    '\n## 学习者长期规则 (Learning Rules)', ...(rules.length ? rules.slice(0, 20) : ['- 暂无'])].join('\n');
  const base = { seasonLabel, learnerLabel, exportedAt, deletionWatermark, markdown, svg, preservedPlaybooks, milestones,
    replayStream: { schemaVersion: MIND_CAPSULE_SCHEMA_VERSION, exportedAt, deletionWatermark, events } };
  const canonicalDigestPayload = canonicalCapsuleDigestPayload(base);
  return { ...base, canonicalDigestPayload, integrityMac: hmac(canonicalDigestPayload) }; }
export function verifyMindCapsuleReplay(capsule: DualLayerMindCapsule, expectedSha256?: string) {
  const errors: string[] = [], payload = canonicalCapsuleDigestPayload(capsule);
  if (capsule.replayStream?.schemaVersion !== MIND_CAPSULE_SCHEMA_VERSION) errors.push('事件流版本不受支持。');
  if (/<script\b|javascript:|\son[a-z]+\s*=/i.test(capsule.svg ?? '')) errors.push('SVG 包含不安全脚本内容。');
  const shaOk = typeof capsule.sha256 === 'string' && /^[0-9a-f]{64}$/.test(capsule.sha256);
  const digestValid = (capsule.canonicalDigestPayload === undefined || capsule.canonicalDigestPayload === payload)
    && (capsule.integrityMac === undefined || capsule.integrityMac === hmac(payload))
    && (expectedSha256 !== undefined ? shaOk && capsule.sha256 === expectedSha256 : capsule.sha256 === undefined || shaOk);
  if (!digestValid) errors.push('心智胶囊摘要校验失败，内容可能已被篡改。');
  const active = new Map<string, MindCapsuleEvent>(), retracted = new Set<string>();
  let prev: MindCapsuleEvent | undefined;
  for (const [i, ev] of (capsule.replayStream?.events ?? []).entries()) {
    if (ev.seq !== i + 1) errors.push(`事件序号不连续(${i + 1})。`);
    if (prev && (ev.rev < prev.rev || (ev.rev === prev.rev && ev.factId <= prev.factId))) errors.push(`事件流非单调(${ev.seq})。`);
    if (isEph(ev.purpose ?? [], ev.value)) errors.push(`检测到 ephemeral_24h 泄漏(${ev.factId})。`);
    if (isTomb(ev.value) || retracted.has(ev.factId)) errors.push(`检测到已删除记录复活(${ev.factId})。`);
    if (ev.status === 'retracted') { active.delete(ev.factId); retracted.add(ev.factId); } else active.set(ev.factId, ev);
    prev = ev; }
  const activeFacts = [...active.values()], replayedFactCount = activeFacts.length;
  const preservedPlaybookCount = activeFacts.filter(e => e.type === 'learner.playbook').length || capsule.preservedPlaybooks.length;
  return { ok: !errors.length && digestValid, replayedFactCount, preservedPlaybookCount, digestValid, errors, activeFacts }; }
