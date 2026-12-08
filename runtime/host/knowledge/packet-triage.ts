import { randomUUID } from 'node:crypto';
import { defineModule, factId, stableId, type Db, type Json } from '../../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { assessExamSpecFreshness } from '../../../modules/content/exam-spec.ts';
import {
  applyTriageUserOverrides,
  packetTriageFact,
  runPacketTriage,
  savePacketTriageCommand,
  type ErrataVerifierResult,
  type PacketQuestionItem,
  type PacketTriageInput,
} from '../../../modules/content/packet-triage.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { studioHost, ulidExact } from '../core/identity.ts';

export type PacketErrataVerifier = (items: readonly PacketQuestionItem[]) => Promise<ReadonlyMap<string, ErrataVerifierResult>>;
export type PacketTriageServiceDeps = {
  readonly errataVerifier?: PacketErrataVerifier | undefined;
  readonly now?: (() => string) | undefined;
  readonly db?: Db;
};

const packetHostModule: LoadedModule = {
  definition: defineModule({ name: 'content' }),
  facts: new Map([[packetTriageFact.type, packetTriageFact]]),
  commands: new Map([[savePacketTriageCommand.type, savePacketTriageCommand]]),
  slots: new Map(),
  derivers: new Map(),
};

export function openPacketTriageService(deps: PacketTriageServiceDeps = {}) {
  const host = deps.db ? studioHost(deps.db) : null;
  const submit = host?.boundHandler([packetHostModule], createStudioCommandHooks());
  const save = async (input: Parameters<typeof savePacketTriageCommand.write>[1]) => {
    if (!submit) throw new RequestError(503, '大包划题存储暂不可用。');
    return submit({ type: savePacketTriageCommand.type, input: input as unknown as Json, purpose: 'storage', requestId: randomUUID() });
  };
  const getPacketTriage = (id: string) => {
    if (!host || !ulidExact.test(id)) return null;
    return host.snapshot(async tx => {
      const fact = await host.readOrNull(tx, 'storage', factId(id), { mode: 'following' });
      if (fact?.type !== packetTriageFact.type) return null;
      const record = packetTriageFact.schema.parse(fact.value);
      const triage = applyTriageUserOverrides(record.base, record.overrides);
      return {
        id,
        triage,
        freshness: record.freshness,
        reconciliation: triage.reconciliation ?? null,
        preflight: triage.preflight ?? null,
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
