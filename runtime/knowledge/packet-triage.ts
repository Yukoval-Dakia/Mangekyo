import { randomUUID } from 'node:crypto';
import { defineModule, factId, stableId, type Db, type Json } from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { createStudioCommandHooks } from '../host-core/command-hooks.ts';
import { RequestError } from '../host-core/endpoint-kit.ts';
import { studioHost, ulidExact } from '../host-core/identity.ts';
import {
  BUILTIN_EXAM_SPEC_PROFILES,
  assessExamSpecFreshness,
  parseExamSpecProfile,
  reconcileExamSpecSources,
  type ExamSpecProfile,
} from '../../modules/content/exam-spec.ts';
import {
  applyTriageUserOverrides,
  packetTriageFact,
  runPacketTriage,
  savePacketTriageCommand,
  type ErrataVerifierResult,
  type PacketQuestionItem,
  type PacketTriageInput,
  type PacketTriageRecord,
} from '../../modules/content/packet-triage.ts';
import { buildReadingPreflight, type ReadingPreflightInput, type ReadingPreflightSheet } from '../../modules/content/reading-preflight.ts';
import { reconcileChapterSources, type ChapterSourceMaterial, type SourceReconciliationResult } from '../../modules/content/source-reconciler.ts';
import { resolveExamSpecIntel, type ExamSpecIntelQuery, type ExternalSearchProvider } from '../../executors/teaching/skills/exam-spec-intel.ts';
import {
  composeGroundedReadingQuestion,
  fetchGroundedPassage,
  type CorpusFetchProvider,
  type GroundedCorpusQuery,
  type GroundedReadingPartInput,
  type GroundedReadingQuestionPayload,
} from '../../executors/teaching/skills/grounded-corpus.ts';

export type PacketErrataVerifier = (items: readonly PacketQuestionItem[]) => Promise<ReadonlyMap<string, ErrataVerifierResult>>;

export type PacketTriageServiceDeps = {
  readonly searchProvider?: ExternalSearchProvider | undefined;
  readonly corpusProvider?: CorpusFetchProvider | undefined;
  readonly errataVerifier?: PacketErrataVerifier | undefined;
  readonly now?: (() => string) | undefined;
  readonly db?: Db;
};

// Bind the packet declarations here while the existing materials endpoints own their transport.
const packetHostModule: LoadedModule = {
  definition: defineModule({ name: 'content' }),
  facts: new Map([[packetTriageFact.type, packetTriageFact]]),
  commands: new Map([[savePacketTriageCommand.type, savePacketTriageCommand]]),
  slots: new Map(),
  derivers: new Map(),
};

export function openPacketTriageService(deps: PacketTriageServiceDeps = {}) {
  const nowIso = () => deps.now?.() ?? new Date().toISOString();
  const specs = new Map<string, ExamSpecProfile>(
    BUILTIN_EXAM_SPEC_PROFILES.map(p => [`${p.region}:${p.examType}:${p.subject}`, p]),
  );
  const host = deps.db ? studioHost(deps.db) : null;
  const submit = host?.boundHandler([packetHostModule], createStudioCommandHooks());
  const type = savePacketTriageCommand.type;
  const save = async (input: Parameters<typeof savePacketTriageCommand.write>[1]) => {
    if (!submit) throw new RequestError(503, '大包划题存储暂不可用。');
    return submit({ type, input: input as unknown as Json, purpose: 'storage', requestId: randomUUID() });
  };
  const project = (id: string, record: PacketTriageRecord) => ({
    id,
    triage: applyTriageUserOverrides(record.base, record.overrides),
    freshness: record.freshness,
  });
  const readTriage = (id: string) => {
    if (!host || !ulidExact.test(id)) return null;
    return host.snapshot(async tx => {
      const fact = await host.readOrNull(tx, 'storage', factId(id), { mode: 'following' });
      return fact?.type === packetTriageFact.type ? project(id, packetTriageFact.schema.parse(fact.value)) : null;
    });
  };

  return {
    listExamSpecs() {
      const asOf = nowIso();
      return { specs: [...specs.values()].map(profile => ({ profile, freshness: assessExamSpecFreshness(profile, asOf) })) };
    },

    async resolveExamSpec(query: ExamSpecIntelQuery) {
      const intel = await resolveExamSpecIntel(query, { searchProvider: deps.searchProvider, nowIso: nowIso() });
      const parsed = parseExamSpecProfile(intel.profile);
      const key = `${parsed.region}:${parsed.examType}:${parsed.subject}`;
      const existing = specs.get(key);
      const merged = existing && parsed.status === 'verified' ? reconcileExamSpecSources([existing, parsed]) : parsed;
      if (merged.status === 'verified') specs.set(key, merged);
      return {
        sanitizedQuery: intel.sanitizedQuery,
        sourceKind: intel.sourceKind,
        profile: merged,
        freshness: assessExamSpecFreshness(merged, nowIso()),
      };
    },

    async triagePacket(input: PacketTriageInput) {
      const verifierResults = input.verifierResults ?? (deps.errataVerifier ? await deps.errataVerifier(input.items) : undefined);
      const base = runPacketTriage({ ...input, verifierResults });
      const id = stableId('packet-triage', input.packetId);
      const freshness = input.examSpec ? assessExamSpecFreshness(input.examSpec, nowIso()) : null;
      await save({ id, base, freshness });
      return readTriage(id);
    },

    getPacketTriage: readTriage,

    async restorePacketItem(id: string, input: { readonly itemId: string; readonly decision?: 'keep' | 'skip' | undefined }) {
      if (!host || !ulidExact.test(id)) return null;
      if (input.itemId) await save({ id, itemId: input.itemId, decision: input.decision ?? 'keep' });
      return readTriage(id);
    },

    reconcileSources(input: { readonly chapterTitle: string; readonly materials: readonly ChapterSourceMaterial[] }): SourceReconciliationResult {
      return reconcileChapterSources(input.chapterTitle, input.materials);
    },

    readingPreflight(input: ReadingPreflightInput): ReadingPreflightSheet {
      return buildReadingPreflight(input);
    },

    async groundReadingQuestion(input: {
      readonly specQuery: ExamSpecIntelQuery;
      readonly corpusQuery: GroundedCorpusQuery;
      readonly parts: readonly GroundedReadingPartInput[];
    }): Promise<GroundedReadingQuestionPayload | null> {
      const passage = await fetchGroundedPassage(input.corpusQuery, { provider: deps.corpusProvider });
      if (!passage) return null;
      const intel = await resolveExamSpecIntel(input.specQuery, { searchProvider: deps.searchProvider, nowIso: nowIso() });
      return composeGroundedReadingQuestion(passage, intel.profile, input.parts);
    },
  };
}
