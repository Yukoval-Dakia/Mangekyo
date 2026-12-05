import { stableId } from '../../kernel/src/host-api.ts';
import {
  BUILTIN_EXAM_SPEC_PROFILES,
  assessExamSpecFreshness,
  parseExamSpecProfile,
  reconcileExamSpecSources,
  type ExamSpecFreshness,
  type ExamSpecProfile,
} from '../../modules/content/exam-spec.ts';
import {
  applyTriageUserOverrides,
  runPacketTriage,
  type ErrataVerifierResult,
  type PacketQuestionItem,
  type PacketTriageInput,
  type PacketTriageResult,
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
};

type StoredTriage = {
  readonly id: string;
  readonly base: PacketTriageResult;
  readonly overrides: Record<string, 'keep' | 'skip'>;
  readonly freshness: ExamSpecFreshness | null;
};

export function openPacketTriageService(deps: PacketTriageServiceDeps = {}) {
  const nowIso = () => deps.now?.() ?? new Date().toISOString();
  const specs = new Map<string, ExamSpecProfile>(
    BUILTIN_EXAM_SPEC_PROFILES.map(p => [`${p.region}:${p.examType}:${p.subject}`, p]),
  );
  const triages = new Map<string, StoredTriage>();
  const project = (rec: StoredTriage) => ({
    id: rec.id,
    triage: applyTriageUserOverrides(rec.base, rec.overrides),
    freshness: rec.freshness,
  });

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
      const rec: StoredTriage = { id, base, overrides: {}, freshness };
      triages.set(id, rec);
      return project(rec);
    },

    getPacketTriage(id: string) {
      const rec = triages.get(id);
      return rec ? project(rec) : null;
    },

    restorePacketItem(id: string, input: { readonly itemId: string; readonly decision?: 'keep' | 'skip' | undefined }) {
      const rec = triages.get(id);
      if (!rec) return null;
      rec.overrides[input.itemId] = input.decision ?? 'keep';
      return project(rec);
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
