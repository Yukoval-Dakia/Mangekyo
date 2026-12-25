import { randomUUID } from 'node:crypto';
import {
  commandId, factId, isRecord, readRecordedCommand, readable, snapshotFactReaders, stableId,
  type Db, type FactId, type Json, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { intakeDocument, intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { questionAsset, type AssetBasis } from '@mangekyo/module-content/views/asset-contract';
import {
  assetType, currentIntakeBasis, intakeQuestionId, materialType,
} from '@mangekyo/module-content/views/intake-question-bank';
import { wideMasteryInterval } from '@mangekyo/module-learner/views/mastery';
import {
  applyTriageUserOverrides, packetTriageType, parsePacketTriageRecord, runPacketTriage, savePacketTriageCommand,
  type ErrataVerifierResult, type PacketQuestionItem, type PacketKcMastery, type PacketTriageRecord, type PacketTriageResult,
  type SavePacketTriageInput,
} from '@mangekyo/module-content/views/packet-triage';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { intakeIdFor, studioHost, studioModule, teachingRead, ulidExact } from '../core/identity.ts';
import { verifyExternalSourceFact } from '../core/external-source-host.ts';
import { listMemoryHolds } from '../core/memory-holds.ts';
import { readMasterySnapshot } from './graph-mastery-read.ts';
import { questionBankSnapshot } from './iqdb-read.ts';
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
    const steady = item.userOverride !== 'keep' && item.bucket === 'selective' &&
      (item.duplicateOfId !== null || (item.observedRetention ?? 0) >= 0.85);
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

function invalidPacket(): never {
  throw new RequestError(400, '请核对材料编号、标题、题组、题号和题干。', 'invalid_packet');
}

export function parsePacketRequest(value: unknown) {
  const text = (v: unknown) => typeof v === 'string' && v.trim() ? v.trim() : invalidPacket();
  if (!isRecord(value) || !Array.isArray(value.items) || !value.items.length) invalidPacket();
  const packetId = text(value.packetId), title = text(value.title);
  const ids = new Set<string>(), numbers = new Set<string>();
  const items = value.items.map((row): PacketQuestionItem => {
    if (!isRecord(row)) invalidPacket();
    const id = text(row.id), stem = text(row.stem);
    if (ids.has(id)) invalidPacket();
    ids.add(id);
    const page = row.pageNumber;
    if (page !== undefined && (typeof page !== 'number' || !Number.isSafeInteger(page) || page <= 0)) invalidPacket();
    const numberLabel = row.numberLabel === undefined ? undefined : text(row.numberLabel);
    if (numberLabel) {
      const key = JSON.stringify([page, numberLabel]);
      if (numbers.has(key)) invalidPacket();
      numbers.add(key);
    }
    for (const list of [row.kcIds, row.topicTags]) {
      if (list !== undefined && (!Array.isArray(list) || !list.every(v => typeof v === 'string' && v.trim()))) invalidPacket();
    }
    if (row.faultPatternMatched !== undefined && typeof row.faultPatternMatched !== 'boolean') invalidPacket();
    if (row.embedding !== undefined && (!Array.isArray(row.embedding) || !row.embedding.every(Number.isFinite))) invalidPacket();
    if (row.difficulty !== undefined && !['foundation', 'standard', 'challenge'].includes(text(row.difficulty))) invalidPacket();
    return {
      id, stem, ...(numberLabel && { numberLabel }), ...(page !== undefined && { pageNumber: page }),
      ...(row.referenceAnswer !== undefined && { referenceAnswer: text(row.referenceAnswer) }),
    };
  });
  const fingerprint = stableId('packet-input', JSON.stringify([packetId, title, items]));
  const requestId = value.requestId === undefined ? fingerprint : text(value.requestId);
  return { packetId, title, items, fingerprint, requestId };
}

async function authorizedPacket(
  tx: ReadTransaction, packetId: string, items: PacketQuestionItem[], asOf: string, python: PacketTriageServiceDeps['pythonHost'],
) {
  const kcMastery: Record<string, PacketKcMastery> = {};
  const result = { items, kcMastery, teachingBasis: [] as AssetBasis[] };
  if (!ulidExact.test(packetId)) return result;
  const read = teachingRead(tx), held = await listMemoryHolds(tx);
  const material = factId(packetId), intake = intakeIdFor(material);
  if (held.has(material) || held.has(intake)) return result;
  const doc = await readable(() => read.fact(intake, { mode: 'following' }));
  if (doc?.type !== intakeFactType) return result;
  const value = intakeDocument(doc.value);
  if (value.materialId !== material || !value.extraction.drafts) return result;
  const bindings = new Map<number, FactId>();
  for (const [index, item] of items.entries()) {
    const candidates = value.extraction.drafts.questions.filter(q =>
      (item.id === q.draftId || item.id === `${packetId}:p${q.pageNumber}:q${q.questionNumber}`) &&
      item.stem === q.stem.trim() && (item.pageNumber === undefined || item.pageNumber === q.pageNumber) &&
      (!item.numberLabel || item.numberLabel === `第${q.questionNumber}题` || item.numberLabel === q.questionNumber));
    if (candidates.length === 1) bindings.set(index, await intakeQuestionId(material, candidates[0]!.draftId));
  }
  if (!bindings.size) return result;
  const directory = { questions: [...bindings.values()] };
  const { snapshots, links } = await questionBankSnapshot(tx, { purpose: 'teaching', directory }, held);
  const byQuestion = Map.groupBy(links, link => link.questionId);
  const concepts = new Set<FactId>(), dependencies = new Set<FactId>([material, intake]);
  for (const [index, id] of bindings) {
    const fact = snapshots.get(id);
    if (fact?.type !== assetType || held.has(id)) continue;
    const asset = questionAsset(fact.value);
    const basis = asset.basis ?? [];
    if (!asset.intakeConfirmed || !basis.some(b => b.type === materialType && b.id === material) ||
        !basis.some(b => b.id === intake && b.rev === doc.ref.rev) || !await currentIntakeBasis(read, basis, held)) continue;
    const matched = byQuestion.get(id)?.filter(link => link.questionRev === fact.ref.rev);
    if (!matched?.length) continue;
    items[index] = { ...items[index]!, kcIds: matched.map(link => link.conceptId) };
    dependencies.add(id);
    for (const link of matched) {
      concepts.add(link.conceptId);
      dependencies.add(link.edgeRef.id);
      dependencies.add(link.conceptId);
    }
  }
  if (!concepts.size) return result;
  const check = async (fact: typeof doc) => { await verifyExternalSourceFact(tx, fact, 'teaching'); };
  const snapshot = await readMasterySnapshot(tx, 'teaching', check, asOf, 'teaching', python, { held });
  for (const kcId of concepts) {
    const row = snapshot.mastery.get(kcId);
    if (row?.beliefState !== 'observed' || row.retrievability === null || row.reason || held.has(kcId)) continue;
    for (const ref of row.basisRefs) dependencies.add(ref.id);
    kcMastery[kcId] = {
      kcId, state: 'observed', r_now: row.retrievability, n_indep: row.independentCount,
      wideInterval: wideMasteryInterval(row.masteryInterval),
    };
  }
  for (const attempt of snapshot.attempts) {
    if (!kcMastery[attempt.conceptId]) continue;
    dependencies.add(attempt.submission.id);
    for (const ref of attempt.basisRefs) dependencies.add(ref.id);
  }
  await snapshot.read.preloadFollowing([...dependencies]);
  for (const id of dependencies) {
    const fact = await readable(() => snapshot.read.fact(id, { mode: 'following' }));
    if (!fact || held.has(id)) return { items: items.map(({ kcIds, ...item }) => item), kcMastery: {}, teachingBasis: [] };
    result.teachingBasis.push({ id, rev: fact.ref.rev, type: fact.type, epoch: fact.accessEpoch });
  }
  return result;
}

async function visiblePacket(tx: ReadTransaction, base: PacketTriageRecord['base']): Promise<PacketTriageResult> {
  if (!base.teachingBasis?.length) return base;
  const held = await listMemoryHolds(tx);
  const read = snapshotFactReaders(tx)('teaching', fact => !held.has(fact.ref.id));
  await read.preloadFollowing(base.teachingBasis.map(w => w.id));
  if (await currentIntakeBasis(read, base.teachingBasis, held)) return base;
  // 保留原题、核验和本人取舍，不再按已失权的观察值安排学习。
  const selective = [...base.mustDo, ...base.selective].map(({ observedRetention, ...item }) => ({
    ...item, bucket: 'selective' as const, keepReason: '学习依据已变化，请重新划题。',
  }));
  return { ...base, mustDo: [], selective, preflight: null };
}

export type PacketTriageServiceDeps = {
  readonly pythonHost?: Parameters<typeof readMasterySnapshot>[5];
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
      const triage = applyTriageUserOverrides(await visiblePacket(tx, record.base), record.overrides);
      return {
        id, triage, freshness: record.freshness, reconciliation: triage.reconciliation ?? null,
        preflight: triage.preflight ?? null, paperRouteSummary: formatPaperRouteSummary(triage),
      };
    });
  };
  return {
    async triagePacket(input: unknown) {
      const { packetId, title, items, fingerprint, requestId } = parsePacketRequest(input);
      if (!host) throw new RequestError(503, '大包划题存储暂不可用。');
      const id = stableId('packet-triage', packetId);
      const key = commandId(stableId('packet-triage-request', requestId));
      const content = await studioModule('content');
      await host.lockedTx(async tx => {
        const prior = await readRecordedCommand(tx, key);
        if (prior) {
          if (!isRecord(prior.input) || !isRecord(prior.input.input) || prior.input.input.fingerprint !== fingerprint) {
            throw new RequestError(409, '本次划题请求号已用于其他内容。', 'packet_request_conflict');
          }
          return;
        }
        const nowIso = deps.now?.() ?? new Date().toISOString();
        const verified = await authorizedPacket(tx, packetId, items, nowIso, deps.pythonHost);
        const verifierResults = await deps.errataVerifier?.(items);
        const { teachingBasis, ...evidence } = verified;
        const triage = runPacketTriage({ packetId, title, ...evidence, verifierResults, nowIso });
        const base = teachingBasis.length ? { ...triage, teachingBasis } : triage;
        const change = { id, base, freshness: base.examSpecFreshness ?? null, fingerprint };
        await host.boundHandler([content], createStudioCommandHooks(), tx)({
          type: savePacketTriageCommand, input: change as unknown as Json, purpose: 'storage', id: key,
        });
      });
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
