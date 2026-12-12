import { randomUUID } from 'node:crypto';
import { factId, stableId, type Db, type Json } from '@mangekyo/kernel/host-api';
import { assessExamSpecFreshness } from '@mangekyo/module-content/views/exam-spec';
import {
  applyTriageUserOverrides, packetTriageType, parsePacketTriageRecord, runPacketTriage, savePacketTriageCommand,
  type ErrataVerifierResult, type PacketQuestionItem, type PacketTriageInput, type PacketTriageResult, type SavePacketTriageInput,
} from '@mangekyo/module-content/views/packet-triage';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { studioHost, studioModule, ulidExact } from '../core/identity.ts';
import type { LearnerHost } from '../core/learner-host.ts';

export type PaperPageRouteSummaryItem = {
  readonly pageNumber: number; readonly mustDoItems: readonly string[];
  readonly skippedItems: readonly string[]; readonly summary: string;
};
export function buildPaperPageRouteSummary(triage: PacketTriageResult): readonly PaperPageRouteSummaryItem[] {
  const byPage = new Map<number, { mustDo: string[]; skipped: string[] }>();
  for (const item of [...triage.mustDo, ...triage.selective, ...triage.struckOut, ...triage.errataMines]) {
    if (typeof item.pageNumber !== 'number' || !Number.isSafeInteger(item.pageNumber)) continue;
    const label = (item.numberLabel || item.id).replace(/^第\s*|\s*题$/g, '').trim() || item.id;
    const steady = item.bucket === 'selective' && (item.duplicateOfId !== null || /(?:8[5-9]|9\d|100)%/.test(item.keepReason ?? ''));
    const entry = byPage.get(item.pageNumber) ?? { mustDo: [], skipped: [] };
    (item.bucket === 'skip_redundant' || item.bucket === 'out_of_spec_mine' || steady ? entry.skipped : entry.mustDo).push(label);
    byPage.set(item.pageNumber, entry);
  }
  const fmt = (xs: readonly string[]) => `第${xs.join('、')}题`;
  return [...byPage.entries()].sort((a, b) => a[0] - b[0]).map(([pageNumber, { mustDo, skipped }]) => ({
    pageNumber, mustDoItems: mustDo, skippedItems: skipped,
    summary: mustDo.length && skipped.length ? `P${pageNumber}: 做 ${fmt(mustDo)}（跳过 ${fmt(skipped)}）`
      : mustDo.length ? `P${pageNumber}: 做 ${fmt(mustDo)}` : `P${pageNumber}: 跳过 ${fmt(skipped)}`,
  }));
}
export const formatPaperRouteSummary = (triage: PacketTriageResult): string =>
  buildPaperPageRouteSummary(triage).map(item => item.summary).join('；');

export type PacketErrataVerifier = (items: readonly PacketQuestionItem[]) => Promise<ReadonlyMap<string, ErrataVerifierResult>>;
export type PacketTriageServiceDeps = {
  readonly errataVerifier?: PacketErrataVerifier | undefined; readonly now?: (() => string) | undefined; readonly db?: Db;
};

export function openPacketTriageService(deps: PacketTriageServiceDeps = {}) {
  const host = deps.db ? studioHost(deps.db) : null;
  let submit: ReturnType<LearnerHost['boundHandler']> | undefined;
  const save = async (input: SavePacketTriageInput) => {
    if (!host) throw new RequestError(503, '大包划题存储暂不可用。');
    const content = await studioModule('content');
    submit ??= host.boundHandler([content], createStudioCommandHooks());
    return submit({ type: savePacketTriageCommand, input: input as unknown as Json, purpose: 'storage', requestId: randomUUID() });
  };
  const getPacketTriage = (id: string) => {
    if (!host || !ulidExact.test(id)) return null;
    return host.snapshot(async tx => {
      const fact = await host.readOrNull(tx, 'storage', factId(id), { mode: 'following' });
      if (fact?.type !== packetTriageType) return null;
      const record = parsePacketTriageRecord(fact.value);
      const triage = applyTriageUserOverrides(record.base, record.overrides);
      return {
        id, triage, freshness: record.freshness, reconciliation: triage.reconciliation ?? null,
        preflight: triage.preflight ?? null, paperRouteSummary: formatPaperRouteSummary(triage),
      };
    });
  };
  return {
    async triagePacket(input: PacketTriageInput) {
      const verifierResults = input.verifierResults ?? (deps.errataVerifier ? await deps.errataVerifier(input.items) : undefined);
      const id = stableId('packet-triage', input.packetId);
      const nowIso = deps.now?.() ?? input.nowIso ?? new Date().toISOString();
      const base = runPacketTriage({ ...input, verifierResults, nowIso });
      const freshness = base.examSpecFreshness ?? (input.examSpec ? assessExamSpecFreshness(input.examSpec, nowIso) : null);
      await save({ id, base, freshness });
      return getPacketTriage(id);
    },
    getPacketTriage,
    async restorePacketItem(id: string, input: { readonly itemId: string; readonly decision?: 'keep' | 'skip' | undefined }) {
      if (!host || !ulidExact.test(id)) return null;
      if (input.itemId) await save({ id, itemId: input.itemId, decision: input.decision ?? 'keep' });
      return getPacketTriage(id);
    },
  };
}
