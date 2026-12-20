import { stripMkxToFallback } from '@mangekyo/presentation-runtime/mkx';
import {
  deletionWatermark, exportLearnerArchive, FactNotFoundError, isFactUnavailable, isRecord, readFactsWithRevs,
  readFactWatermarkState, readObjectCatalog, snapshotFactReaders,
  type Db, type ExternalSourceCheck, type FactId, type FactReadOptions, type Json,
  type ReadContext, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { readConceptAttemptEvidence } from '@mangekyo/module-activity/views/concept-evidence';
import { organizerNote, organizerNoteType } from '@mangekyo/module-activity/views/organizer-note';
import { ownWordsClaimTypes } from '@mangekyo/module-activity/views/takeaway-values';
import { collectSupersededClaimIds, currentTakeaways } from '@mangekyo/module-companion/views/memory-claims';
import { researchPurpose } from '@mangekyo/module-companion/views/research';
import { standingDirective, standingDirectiveType } from '@mangekyo/module-companion/views/standing-directive';
import {
  AssetBasisError, checkQuestionTeachingSources, parseTextbookPage, textbookPageType,
} from '@mangekyo/module-content/views/asset-contract';
import { readAuthorizedKnowledgeGraph } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { readBlockAnnotations } from '@mangekyo/module-content/views/textbook-elastic';
import { playbook, playbookType } from '@mangekyo/module-learner/views/playbook';
import {
  allowsFolioSource, renderReadableStudyFolio, type StudyFolioInput,
} from '@mangekyo/module-learner/views/readable-study-folio';
import type { RoutePack } from '../core/context.ts';
import { RequestError, sendJson } from '../core/endpoint-kit.ts';
import { externalSourceReadScope } from '../core/external-source-host.ts';
import { studioLearner } from '../core/identity.ts';
import { createMemoryHoldChecker, type MemoryHoldChecker } from '../core/memory-holds.ts';
import { trySync, type FactReader } from '../core/read-support.ts';
import {
  claimDeadline, matchesRef, openFactWith, openPersonalTakeawayScope, parseStoredClaim,
} from '../knowledge/claim-evidence.ts';
import { graphEvidenceReader } from '../knowledge/graph-mastery-read.ts';
import { readPlaybookEvidence } from '../knowledge/learner-context.ts';
import { createKnowledgeGraphAccess } from '../knowledge/source-read.ts';
import { readGrowthHolds, readOwnWordsPin, readThresholdAnthology, teachingFacts } from './threshold-anthology.ts';

const transientUse = /^(?:turn[-_]only|ephemeral[-_]24h|temporary)(?:$|:)/i;
type StoredV1Claim = Extract<NonNullable<ReturnType<typeof parseStoredClaim>>, { readonly version: 1 }>;

function isPrivateTransientFact(fact: { readonly purpose: readonly string[]; readonly value: unknown }) {
  if (fact.purpose.some(p => transientUse.test(p))) return true;
  if (!isRecord(fact.value)) return false;
  const v = fact.value;
  if (v.tombstoned || v.erased || v.permanentlyErased || v.withdrawn || v.retracted || v.deleted ||
      v.temporary === true || v.turnOnly === true) {
    return true;
  }
  return [v.purposePreset, v.retention, v.privacyScope, v.purpose].flat().some(
    p => typeof p === 'string' && transientUse.test(p),
  );
}

function guardTakeawayStorage(storage: Pick<ReadContext, 'fact'>): Pick<ReadContext, 'fact'> {
  return {
    async fact<Value = Json>(id: FactId, opts: FactReadOptions) {
      const snap = await storage.fact<Value>(id, opts);
      if (isPrivateTransientFact(snap)) throw new FactNotFoundError(id);
      return snap;
    },
  };
}

function isEligiblePersonalTakeaway(
  parsed: ReturnType<typeof parseStoredClaim>,
  nowMs: number,
): parsed is Extract<StoredV1Claim, { readonly action: 'remember' | 'correct' }> {
  if (!parsed || parsed.version !== 1 || parsed.origin !== 'learner' || parsed.authority !== 'directive' ||
      parsed.category !== 'claim' || parsed.sticky !== true ||
      (parsed.action !== 'remember' && parsed.action !== 'correct') ||
      parsed.evidence_refs.length !== 0 ||
      parsed.scope.kind !== 'object' || !('anchor' in parsed.scope)) {
    return false;
  }
  const deadline = claimDeadline(parsed);
  if (deadline === undefined || deadline === null) return true;
  const deadlineMs = Date.parse(deadline);
  return Number.isFinite(deadlineMs) && Number.isFinite(nowMs) && deadlineMs > nowMs;
}

async function readOptInPersonalTakeaways(
  tx: ReadTransaction,
  storage: Pick<ReadContext, 'fact'>,
  isHeld: MemoryHoldChecker,
  nowIso: string,
): Promise<StudyFolioInput['notes'][number][]> {
  const live = await readObjectCatalog(tx, { types: ownWordsClaimTypes, order: 'created_desc' });
  const superseded = new Set([...collectSupersededClaimIds(live).values()].flatMap(set => [...set]));
  const nowMs = Date.parse(nowIso);
  const notes: StudyFolioInput['notes'][number][] = [];
  for (const row of live) {
    if (superseded.has(row.id) || await isHeld(row.id)) continue;
    if (!isEligiblePersonalTakeaway(parseStoredClaim(row.data), nowMs)) continue;
    const fact = await openFactWith(storage, row.id);
    if (!fact || !ownWordsClaimTypes.includes(fact.type) || !allowsFolioSource(fact, 'storage')) continue;
    const parsed = parseStoredClaim(fact.value);
    if (!isEligiblePersonalTakeaway(parsed, nowMs)) continue;
    const verified = await openPersonalTakeawayScope(tx, parsed, {
      claimId: fact.ref.id, readStorage: storage, isHeld,
    });
    if (!verified.matched || !verified.objects) continue;
    if (verified.lineage?.some(hop =>
      !allowsFolioSource(hop, 'storage') || !isEligiblePersonalTakeaway(parseStoredClaim(hop.value), nowMs),
    )) continue;
    const originSavedAt = verified.origin?.action === 'remember' ? verified.origin.savedAt : undefined;
    const recordedAt = parsed.action === 'remember' ? parsed.savedAt : (parsed.managed_at ?? originSavedAt);
    notes.push({
      ...fact,
      author: 'learner',
      text: parsed.text,
      personalTakeaway: true,
      ...(recordedAt ? { recordedAt } : {}),
    });
  }
  return notes;
}

async function readSelections(
  tx: ReadTransaction,
  read: FactReader,
  research: FactReader,
  held: ReadonlySet<string>,
  storage: Pick<ReadContext, 'fact'>,
  optInNowIso?: string,
) {
  const open = teachingFacts(read, held);
  const isHeld = createMemoryHoldChecker(tx, held);
  const takeawayStorage = guardTakeawayStorage(storage);
  const notes: StudyFolioInput['notes'][number][] = [];
  const methods: StudyFolioInput['methods'][number][] = [];
  const directives: StudyFolioInput['directives'][number][] = [];
  const pins = optInNowIso === undefined
    ? new Set((await currentTakeaways(tx, 'teaching')).map(row => row.id))
    : undefined;
  const rows = await readFactsWithRevs(tx, {
    types: [textbookPageType, organizerNoteType, ...ownWordsClaimTypes, playbookType],
    purpose: 'teaching',
    order: 'created_desc',
  });
  for (const { id, author, type, sticky } of rows) {
    if (type !== playbookType && author !== 'learner') continue;
    if (type === organizerNoteType && !sticky) continue;
    if (ownWordsClaimTypes.includes(type) && (optInNowIso !== undefined || !pins?.has(id))) continue;
    const fact = await open(id);
    if (!fact) continue;
    if (type === playbookType) {
      const proposal = trySync(() => playbook(fact.value, { allowStatus: true }));
      if (!proposal || proposal.status !== 'verified') continue;
      const evidence = await readPlaybookEvidence(tx, fact, true);
      if (evidence?.summary.verdict !== 'verified' || evidence.summary.muHat !== proposal.lift?.muHat) continue;
      const refs = [...proposal.evidence_refs, ...evidence.verificationRefs];
      const current = await Promise.all(refs.map(async ref => {
        const source = await open(ref.id);
        return source && matchesRef(source, ref) && allowsFolioSource(source, researchPurpose);
      }));
      if (current.every(Boolean)) methods.push({ ...fact, id, proposal });
    } else if (ownWordsClaimTypes.includes(type)) {
      const pin = await readOwnWordsPin(fact.value, open);
      const parsed = pin ? parseStoredClaim(fact.value) : undefined;
      if (!pin || !parsed) continue;
      const verified = await openPersonalTakeawayScope(tx, parsed, {
        claimId: fact.ref.id, readStorage: takeawayStorage, isHeld,
      });
      if (verified.matched && verified.objects) notes.push({ ...fact, author, ...pin });
    } else if (type === organizerNoteType) {
      const note = trySync(() => organizerNote(fact.value));
      if (note && (!note.source || await open(note.source.id))) notes.push({ ...fact, author, text: note.markdown });
    } else if (type === textbookPageType) {
      const page = trySync(() => parseTextbookPage(fact.value));
      if (!page || page.archived) continue;
      try {
        await checkQuestionTeachingSources({
          async fact(sourceId, options) {
            const source = await read.fact(sourceId, options);
            if (held.has(sourceId) || !allowsFolioSource(source)) throw new AssetBasisError();
            return source;
          },
        }, page);
      } catch (error) {
        if (error instanceof AssetBasisError || isFactUnavailable(error)) continue;
        throw error;
      }
      for (const block of page.blocks) {
        if (block.body.kind !== 'text') continue;
        const { thoughtPin, marginAnnotation } = readBlockAnnotations(block);
        const explicit = block.body.text.match(/^\s*\[pin\]\s*(.+)$/u)?.[1];
        for (const text of [thoughtPin, marginAnnotation, explicit]) {
          if (text) notes.push({ ...fact, author, text, ...(page.updatedAt ? { recordedAt: page.updatedAt } : {}) });
        }
      }
    }
  }
  if (optInNowIso !== undefined) {
    notes.push(...await readOptInPersonalTakeaways(tx, takeawayStorage, isHeld, optInNowIso));
  }
  for (const { id } of await readFactsWithRevs(tx, { types: [standingDirectiveType], purpose: researchPurpose })) {
    if (held.has(id)) continue;
    const fact = await openFactWith(research, id);
    if (!fact || !allowsFolioSource(fact, researchPurpose)) continue;
    const rule = trySync(() => standingDirective(fact.value));
    if (rule) directives.push({ ...fact, status: rule.status, text: rule.text });
  }
  return { notes, methods, directives };
}

export function renderStudyFolio(input: StudyFolioInput) {
  return renderReadableStudyFolio({
    ...input,
    notes: input.notes.map(note => ({ ...note, text: stripMkxToFallback(note.text) })),
    directives: input.directives.map(rule => ({ ...rule, text: stripMkxToFallback(rule.text) })),
  });
}

async function edition(tx: ReadTransaction) {
  return { watermark: await deletionWatermark(tx), observed: (await readFactWatermarkState(tx)).observed };
}

function parseIncludePersonalTakeaways(params: URLSearchParams): boolean {
  const values = params.getAll('includePersonalTakeaways');
  if (!values.length) return false;
  if (values.length > 1) throw new RequestError(400, '手账导出参数无效。');
  const raw = values[0];
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  throw new RequestError(400, '手账导出参数无效。');
}

async function readFolio(
  tx: ReadTransaction,
  check: ExternalSourceCheck,
  dismissed: string[],
  includePersonalTakeaways = false,
) {
  const readers = snapshotFactReaders(tx);
  const read = graphEvidenceReader(tx, readers, 'teaching', check);
  const access = createKnowledgeGraphAccess(tx, read, 'teaching', check, read.preloadFollowing);
  const graph = await readAuthorizedKnowledgeGraph(tx, access);
  const { attempts } = await readConceptAttemptEvidence(tx, read, graph.questionConceptLinks, isFactUnavailable, {
    purpose: 'teaching', concepts: new Set(graph.nodes.map(node => node.id)),
  });
  const { held, excluded, selectAttempts } = await readGrowthHolds(tx, check);
  const nowIso = new Date().toISOString();
  const anthology = await readThresholdAnthology(tx, read, nowIso, selectAttempts(attempts), dismissed, excluded);
  const storage = graphEvidenceReader(tx, readers, 'storage', check);
  const research = graphEvidenceReader(tx, readers, researchPurpose, check);
  const selections = await readSelections(
    tx, read, research, held, storage, includePersonalTakeaways ? nowIso : undefined,
  );
  return {
    ...await edition(tx),
    ...renderStudyFolio({ ...selections, anthology, includePersonalTakeaways }),
  };
}

export function createExportRoutePack(db: Db): RoutePack {
  const scope = { learner: studioLearner };
  return kit => kit.raw('GET', '/api/export', async (_req, res, _params, url) => {
    if (url.searchParams.get('format') === 'folio') {
      const dismissed = url.searchParams.getAll('dismissedAnthologyId').slice(0, 100);
      const includePersonalTakeaways = parseIncludePersonalTakeaways(url.searchParams);
      const folio = await externalSourceReadScope(db, studioLearner, { readOnly: true })
        .read((tx, check) => readFolio(tx, check, dismissed, includePersonalTakeaways));
      const current = await db.snapshot(scope, edition);
      if (current.watermark !== folio.watermark || current.observed !== folio.observed) {
        throw new RequestError(409, '学习记录已有变化，请重新导出。');
      }
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      const encodedName = encodeURIComponent(folio.filename);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="study-folio.md"; filename*=UTF-8''${encodedName}`,
      );
      res.setHeader('X-Deletion-Watermark', folio.watermark);
      res.end(folio.markdown);
      return;
    }
    const archive = await db.snapshot(scope, tx => exportLearnerArchive(tx, { learnerId: studioLearner }));
    res.setHeader('Content-Disposition', 'attachment; filename="mangekyo-archive.json"');
    res.setHeader('X-Deletion-Watermark', archive.deletionWatermark);
    sendJson(res, 200, archive);
  });
}
