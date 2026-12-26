import { citationSigner } from '../core/settings.ts';
import {
  canonicalJsonString, isFactUnavailable, isSpoilerBlockId, listRevisionProvenance, readAvailable,
  readEdgeDirectory, readFactsWithRevs, readObjectCatalog, snapshotFactReaders, withoutSpoilerBlocks, type Db,
  type FactId, type FactSnapshot, type Json, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import {
  conceptForecastSignals, latestReadingEvidence, readConceptAttemptEvidence, type ConceptEvidenceRow,
} from '@mangekyo/module-activity/views/concept-evidence';
import annotationFact from '@mangekyo/module-activity/facts/passage-annotation';
import { classroomFact, classroomType } from '@mangekyo/module-activity/views/classroom-values';
import { sourceReference } from '@mangekyo/module-activity/views/source-values';
import { isInt32Revision, tryOr } from '@mangekyo/module-activity/views/validation';
import { workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { readQuestionState } from '@mangekyo/module-content/views/question-state';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import { intakeDocument, intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { locateQuoteInBlocks } from '@mangekyo/module-capture/views/passage-location';
import { readMisconceptions } from './misconceptions.ts';
import {
  restrictedReadingPreset, selectMasteredTransferBridge, type MasteredBridgeCandidate, type MasteredTransferBridge,
} from '@mangekyo/module-content/views/mastered-transfer-bridge';
import {
  projectReadingMicroPatches, selectReadingPrerequisites, type ReadingBlock, type ReadingPrerequisite,
} from '@mangekyo/module-content/views/reading-preflight';
import { compareReadingPassages, selectReadingSource, type ReadingDifference } from '@mangekyo/module-content/views/source-reconciler';
import { materialType } from '@mangekyo/module-content/views/text-material';
import {
  AssetBasisError, assetType, checkTextbookBasis, parseAsset, textbookPageFrom, textbookPageType,
} from '@mangekyo/module-content/views/asset-contract';
import { extractBlockSummaryText } from '@mangekyo/module-content/views/textbook-elastic';
import { orderedBlocks } from '@mangekyo/module-content/views/question-structure';
import {
  KnowledgeEdgeBasisError, knowledgeEdgeType, openKnowledgeWalkEdge, type KnowledgeEdge, type KnowledgeEndpoint,
} from '@mangekyo/module-content/views/knowledge-edge';
import type { QuestionConceptLink } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { projectBatchConceptMastery } from '@mangekyo/module-learner/views/knowledge-mastery';
import { campaignArcType, normalizeCampaignArcPhase, resolveCampaignArc } from '@mangekyo/module-plan/views/campaign-arc';
import { planRuleType } from '@mangekyo/module-plan/views/rules';
import { extractStrategicStateFromFacts } from '@mangekyo/module-plan/views/strategic-alignment';
import { arr as toList, ERROR_STAGE_META, rec as objVal, str as trimmed } from '@mangekyo/module-learner/views/mastery';
import { createExternalSourceReader } from '../core/external-source-host.ts';
import { studioHost, ulidExact } from '../core/identity.ts';
import { resolveSource } from './source-read.ts';
import { readAuthorizedRetention } from './learner-radar.ts';
import { listMemoryHolds } from './memory-holds.ts';
import {
  OWN_REF, INTAKE_REF, str, isScanLikeWithoutCoordinates, readAtRev, recordSourceHref, projectBusContent, hasBusTeachingScope,
  busRecipient, linkedIntake, readMaterialAnchor, annotationAnchor, decodePassageRef, encodePassageRef, extractPassageBlocks,
  passagePayloadFromProjection, projectionFromPayload,
} from './bus-passage-ref.ts';

type ReadingAidPassage = {
  readonly ref: string; readonly title: string; readonly href: string;
  readonly rev: number; readonly latestRev: number; readonly quote: string;
};
type ReadingAids = {
  readonly comparison: (ReadingDifference & { readonly passages: readonly [ReadingAidPassage, ReadingAidPassage] }) | null;
  readonly prerequisites: readonly ReadingPrerequisite<ReadingAidPassage>[];
  readonly ambientBacklinks: readonly Omit<AmbientBacklink, 'passage'>[];
  readonly ambientPassage?: ReadingAidPassage;
  readonly masteredBridge?: MasteredTransferBridge | null;
  readonly preflight?: ReturnType<typeof projectReadingMicroPatches>;
};

export const noReadingAids: ReadingAids = { comparison: null, prerequisites: [], ambientBacklinks: [] };
const alignmentKinds = ['explains', 'maps_to_chapter'] as const;
const unavailableAid = (e: unknown) => isFactUnavailable(e) || e instanceof KnowledgeEdgeBasisError || e instanceof AssetBasisError;
const quietAid = (e: unknown) => {
  if (!unavailableAid(e)) throw e;
};
const epKey = ({ sourceUse, blockId }: KnowledgeEndpoint) => JSON.stringify([sourceUse.id, sourceUse.rev, blockId]);
const otherEp = (edge: KnowledgeEdge, id: FactId) => (edge.from.sourceUse.id === id ? edge.to : edge.from);
const isAlignedBlock = (ch: KnowledgeEndpoint, co: KnowledgeEndpoint) =>
  (ch.kind === 'chapter' || ch.kind === 'source') && Boolean(ch.blockId) && co.kind === 'concept' && co.blockId === undefined;

async function readAidPassage(
  tx: ReadTransaction, read: ReturnType<typeof createExternalSourceReader>,
  id: FactId, targetRev: Revision, bId: string, pinnedRef?: string,
): Promise<ReadingAidPassage | undefined> {
  const current = await read.fact(id, { mode: 'following' });
  const fact = await readAtRev(read, current, targetRev);
  if (fact.type === textbookPageType) await checkTextbookBasis(read, textbookPageFrom(fact).basis ?? []);
  else if (fact.type === assetType) {
    const asset = parseAsset(fact.value);
    if (asset.kind !== 'textbook' && asset.kind !== 'capture') return;
    await checkTextbookBasis(read, asset.basis ?? []);
  } else if (fact.type === materialType) {
    const intake = await linkedIntake(tx, current, 'teaching', read);
    if (intake && restrictedReadingPreset(objVal(intake.value).purposePreset)) return;
  } else if (fact.type !== captureSourceType) return;
  if (isSpoilerBlockId(bId) || isScanLikeWithoutCoordinates(fact)) return;
  // 对读只签发唯一的完整公开块。用本次授权正文重建签名，拒绝旧坐标或旧正文。
  const [block, duplicate] = extractPassageBlocks(fact).filter(row => row.id === bId);
  if (!block || duplicate || block.text.length > 4000) return;
  const span = locateQuoteInBlocks([block], { start: 0, end: block.text.length, granularity: 'passage', occurrenceIndex: 0 });
  if (!span) return;
  const ref = encodePassageRef(passagePayloadFromProjection(id, targetRev, span));
  if ((pinnedRef && ref !== pinnedRef) || !decodePassageRef(ref)) return;
  const href = fact.type === textbookPageType
    ? '/textbooks/page#' + new URLSearchParams({ textbook: fact.ref.id, rev: String(fact.ref.rev), block: bId })
    : fact.type === materialType
      ? `/materials/saved/${encodeURIComponent(fact.ref.id)}?ref=${encodeURIComponent(ref)}`
      : recordSourceHref(fact, { kind: 'block', blockId: bId });
  return { ref, rev: targetRev, latestRev: current.ref.rev, title: projectBusContent(fact).title, quote: span.quote, href };
}

type AmbientBacklink = {
  ref: string; ageDays: number; relationLabel: string; excerpt: string;
  passage: ReadingAidPassage;
};
const ambientLimit = 2;
const ageInDays = (date: string) => Math.floor((Date.now() - Date.parse(date)) / 86_400_000);
const witnessKey = (fact: FactSnapshot) => [fact.ref.id, fact.ref.rev, fact.accessEpoch];
type AmbientEdge = { fact: FactSnapshot; edge: KnowledgeEdge };
const strongAlignment = ({ edge }: AmbientEdge) => edge.confidence === undefined || edge.confidence >= 0.8;
const alignmentConcept = ({ edge }: AmbientEdge) => edge.from.kind === 'concept' ? edge.from : edge.to;

const readingAllowed = (purpose: readonly string[], data: unknown) =>
  hasBusTeachingScope(purpose, data) && objVal(data).archived !== true;

async function ambientRef(
  tx: ReadTransaction, origin: FactSnapshot, blockId: string, evidence: FactSnapshot,
  path: readonly AmbientEdge[], sources: readonly FactId[], basis: Json,
) {
  const ids = new Set([origin.ref.id, evidence.ref.id, ...sources]);
  for (const { fact, edge } of path) {
    ids.add(fact.ref.id);
    for (const use of edge.sourceUses) ids.add(use.id);
    if (edge.verification) ids.add(edge.verification.id);
  }
  // 读取器已核验修订用途。事实层还可能单独带有限制标记，不能只看两层用途的交集。
  const rows = await readFactsWithRevs(tx, { ids: [...ids], purpose: 'teaching', order: 'id' });
  if (rows.length !== ids.size || rows.some(row => !readingAllowed(row.purpose, row.data))) return;
  const fixed = rows.map(row => [row.id, row.currentRev, row.accessEpoch]);
  const payload = ['ambient', witnessKey(origin), blockId, witnessKey(evidence), fixed, basis];
  return 'ambient1.' + citationSigner.sign(canonicalJsonString(payload));
}

function noteRelation(note: string, days: number) {
  const match = /(?:^|[。！？\n])\s*((?:边界反例|反例|类比)\s*[：:]\s*[^。！？\n]{3,}[。！？]?)/u.exec(note);
  if (!match) return;
  const excerpt = str(match[1], 180);
  const age = days < 30 ? days + ' 天' : Math.floor(days / 30) + ' 个月';
  return { excerpt, relationLabel: excerpt.startsWith('类比') ? '你 ' + age + '前的类比' : '构成边界反例' };
}

async function ambientNotes(
  tx: ReadTransaction, read: ReturnType<typeof createExternalSourceReader>, origin: FactSnapshot, blockId: string,
  aligned: readonly AmbientEdge[], anchors: ReadonlyMap<FactId, AmbientEdge>,
) {
  const targets = new Map<string, AmbientEdge[]>();
  const targetSources = new Set<FactId>();
  for (const item of aligned.filter(strongAlignment)) {
    const concept = alignmentConcept(item);
    const anchor = anchors.get(concept.sourceUse.id);
    if (!anchor || epKey(alignmentConcept(anchor)) !== epKey(concept)) continue;
    const target = otherEp(item.edge, concept.sourceUse.id);
    if (target.blockId) {
      targets.set(epKey(target), [anchor, item]);
      targetSources.add(target.sourceUse.id);
      continue;
    }
    if (target.kind !== 'source') continue;
    const intakeSnap = await read.fact(target.sourceUse.id, { mode: 'pinned', rev: target.sourceUse.rev }).catch(quietAid);
    if (intakeSnap?.type !== intakeFactType || !readingAllowed(intakeSnap.purpose, intakeSnap.value)) continue;
    const matId = intakeDocument(intakeSnap.value).materialId;
    targets.set(JSON.stringify([matId, target.sourceUse.rev, undefined]), [anchor, item]);
    targetSources.add(matId);
  }
  const backlinks: AmbientBacklink[] = [];
  if (!targets.size) return backlinks;
  const rowsBySource = await Promise.all([...targetSources].sort().map(sourceId => readObjectCatalog(tx, {
    types: [annotationFact.type], purpose: 'teaching', jsonField: ['sourceId', sourceId], order: 'id',
  })));
  const candidates = rowsBySource.flat().flatMap(row => {
    if (!readingAllowed(row.purpose, row.data)) return [];
    const note = tryOr(() => annotationFact.schema.parse(row.data));
    if (!note || note.annotationId !== row.id || note.deleted || note.kind !== 'note' || !note.note) return [];
    const ageDays = ageInDays(note.updatedAt);
    if (!(ageDays >= 21 && ageInDays(note.createdAt) >= 21)) return [];
    const relation = noteRelation(note.note, ageDays);
    if (!relation) return [];
    const payload = annotationAnchor(note.ref);
    if (!payload?.ch || payload.id !== note.sourceId || payload.rev !== note.rev) return [];
    if (payload.b && payload.b !== note.anchor.blockId) return [];
    return [{ row, note, payload, ageDays, ...relation }];
  });
  const authors = await listRevisionProvenance(
    tx, candidates.map(({ row }) => ({ id: row.id, rev: row.currentRev as Revision })),
  );
  for (const { row, note, payload, ageDays, excerpt, relationLabel } of candidates) {
    if (!authors.some(entry => entry.id === row.id && entry.author === 'learner')) continue;
    const evidence = await read.fact(row.id, { mode: 'following' }).catch(quietAid);
    if (!evidence || evidence.ref.rev !== row.currentRev || evidence.accessEpoch !== row.accessEpoch) continue;
    const sources = await Promise.all(note.basis.map(w => read.fact(w.id, { mode: 'following' }).catch(quietAid)));
    if (!note.basis.every((w, i) => sources[i]?.ref.rev === w.rev && sources[i]?.accessEpoch === w.epoch)) continue;
    const source = sources.find(item => item?.ref.id === payload.id);
    if (!source) continue;
    const path = targets.get(JSON.stringify([source.ref.id, source.ref.rev, payload.b]))
      ?? (source.type === materialType ? targets.get(JSON.stringify([source.ref.id, payload.rev, undefined])) : undefined);
    if (!path) continue;
    const prefixed = note.ref.startsWith(OWN_REF) || note.ref.startsWith(INTAKE_REF);
    let passage: ReadingAidPassage | undefined;
    let extraSources: readonly FactId[] = [];
    if (source.type === materialType) {
      if (isScanLikeWithoutCoordinates(source)) continue;
      const resolved = await readAvailable(() => readMaterialAnchor(tx, payload, 'teaching', !prefixed, read));
      if (!resolved || resolved.projection.degraded || !resolved.projection.quote.trim()) continue;
      if (resolved.sources.some(s => !readingAllowed(s.purpose, s.value))) continue;
      const aidRef = (prefixed ? INTAKE_REF : '') + encodePassageRef(payload);
      passage = {
        ref: aidRef, rev: payload.rev, latestRev: resolved.latestRev, title: projectBusContent(source).title,
        quote: resolved.projection.quote, href: `/materials/saved/${encodeURIComponent(source.ref.id)}?ref=${encodeURIComponent(aidRef)}`,
      };
      extraSources = resolved.sources.map(s => s.ref.id);
    } else {
      if (prefixed || !payload.b || source.ref.rev !== payload.rev) continue;
      const span = projectionFromPayload(extractPassageBlocks(source), payload);
      if (!span || span.degraded || !span.quote.trim()) continue;
      const resolved = await readAidPassage(tx, read, payload.id, payload.rev, payload.b).catch(quietAid);
      if (resolved) passage = { ...resolved, quote: span.quote };
    }
    if (!passage) continue;
    const proofSources = [...new Set([...note.basis.map(w => w.id), ...extraSources])];
    const ref = await ambientRef(tx, origin, blockId, evidence, path, proofSources, note.ref);
    if (!ref) continue;
    backlinks.push({ ref, ageDays, excerpt, relationLabel, passage });
    if (backlinks.length === ambientLimit) break;
  }
  return backlinks;
}

async function appendPrerequisiteSteps(
  tx: ReadTransaction, maySend: (fact: FactSnapshot) => boolean,
  read: ReturnType<typeof createExternalSourceReader>, origin: FactSnapshot, blockId: string,
  backlinks: AmbientBacklink[], attempts: readonly ConceptEvidenceRow[], local: ReadonlyMap<FactId, AmbientEdge[]>,
) {
  if (!local.size) return;
  const seen = new Set<string>();
  for (const hit of attempts) {
    if (backlinks.length >= ambientLimit) break;
    const path = local.get(hit.conceptId);
    if (!path || !hit.itemId || hit.submission.type !== workbookAttemptType) continue;
    if (hit.exposure !== 'independent' || hit.helpLevel !== 'independent' || hit.outcome !== 'correct') continue;
    const ageDays = ageInDays(hit.occurredAt);
    if (!(ageDays >= 21)) continue;
    const key = JSON.stringify([hit.submission.id, hit.itemId]);
    if (seen.has(key)) continue;
    const attempt = await read.fact(hit.submission.id, { mode: 'following' }).catch(quietAid);
    if (!attempt || attempt.ref.rev !== hit.submission.rev || attempt.type !== workbookAttemptType) continue;
    const anchor = { kind: 'answer-slot', itemId: hit.itemId, slotId: 'answer' } as const;
    const witnesses: FactId[] = [];
    const projection = await resolveSource(tx, sourceReference(attempt, anchor), {
      recipient: 'workspace', maySend, track: fact => witnesses.push(fact.ref.id),
    });
    const answer = projection?.content;
    if (typeof answer !== 'string' || answer.trim().length < 8) continue;
    const basis = await Promise.all([...hit.basisRefs, { id: hit.questionId, rev: hit.questionRev }].map(async w => {
      const current = await read.fact(w.id, { mode: 'following' }).catch(quietAid);
      return current?.ref.rev === w.rev ? witnessKey(current) : null;
    }));
    if (basis.includes(null)) continue;
    const sources = [...witnesses, ...hit.basisRefs.map(w => w.id), hit.questionId];
    const ref = await ambientRef(tx, origin, blockId, attempt, path, sources, [hit.itemId, ...basis]);
    if (!ref) continue;
    seen.add(key);
    backlinks.push({
      ref, ageDays, relationLabel: '先修根源', excerpt: str(answer.trim().split(/(?<=[。！？])|\n/u)[0], 180),
      passage: {
        ref, rev: attempt.ref.rev, latestRev: attempt.ref.rev, title: '当时的作答', quote: str(answer, 500),
        href: recordSourceHref(attempt, anchor),
      },
    });
  }
}

function bridgeDiscipline(fact: FactSnapshot) {
  const value = objVal(fact.value);
  const direct = trimmed(value.discipline) || trimmed(value.subject);
  if (direct) return direct;
  for (const tag of toList(value.tags)) {
    const label = /^(?:discipline|subject|学科)\s*[:：]\s*(.+)$/i.exec(trimmed(tag))?.[1]?.trim();
    if (label) return label;
  }
  return undefined;
}

export async function readReadingAids(
  db: Db,
  sourceId: string,
  rev: number,
  blockId: string,
  selection?: { mode: 'comparison' | 'prerequisite' | 'ambient'; refs: readonly string[] },
): Promise<ReadingAids> {
  const pinnedOther = selection?.mode === 'comparison' ? decodePassageRef(selection.refs[1] ?? '') : undefined;
  if (
    !ulidExact.test(sourceId) || !isInt32Revision(rev) || !blockId || blockId.length > 128 ||
    (selection && selection.refs.length !== (selection.mode === 'comparison' ? 2 : 1)) ||
    (selection?.mode === 'comparison' && !pinnedOther)
  )
    return noReadingAids;
  try {
    return await studioHost(db).snapshot(async tx => {
      const maySend = busRecipient(await listMemoryHolds(tx));
      const allowed = (fact: FactSnapshot) => maySend(fact) && objVal(fact.value).archived !== true;
      const read = createExternalSourceReader(tx, { purpose: 'teaching', base: snapshotFactReaders(tx)('teaching', allowed) });
      const edges = async (
        kinds: readonly string[],
        endpoint: 'to' | 'either',
        ids: readonly FactId[],
        acceptEdge: (edge: KnowledgeEdge) => boolean,
        block?: string,
      ) => {
        if (!ids.length || !kinds.length) return [];
        const wanted = new Set<string>(ids);
        const hits = (target: unknown) => {
          const value = objVal(target);
          const id = objVal(value.sourceUse).id;
          return typeof id === 'string' && wanted.has(id) && (block === undefined || value.blockId === block);
        };
        const rows = await readEdgeDirectory(tx, {
          anchors: ids,
          direction: endpoint === 'to' ? 'in' : 'both',
          relations: kinds,
          purpose: 'teaching',
          order: 'id',
          ...(block === undefined && { limit: 129 }),
        });
        const matched: FactId[] = [];
        for (const { id, data } of rows) {
          const value = objVal(data);
          if (typeof value.kind !== 'string' || !kinds.includes(value.kind)) continue;
          if ((endpoint === 'either' && hits(value.from)) || hits(value.to)) matched.push(id);
          if (matched.length > 128) return [];
        }
        await read.preloadFollowing(matched);
        const opened = await Promise.all(
          matched.map(id =>
            openKnowledgeWalkEdge({ learner: tx.learner, read }, id, { mode: 'pinned', acceptEdge, classifyMalformed: true })
              .catch(quietAid),
          ),
        );
        return opened.flatMap(item => (item ? [{ fact: item.fact, edge: item.original }] : []));
      };
      const targetLinksFor = async (ids: readonly FactId[]): Promise<QuestionConceptLink[]> => {
        if (!ids.length) return [];
        const targets = await edges(['targets_concept'], 'to', ids,
          ({ from, to }) => from.kind === 'question' && to.kind === 'concept' && ids.includes(to.sourceUse.id),
        );
        return targets.map(({ fact, edge: { from, to } }) => ({
          conceptId: to.sourceUse.id, questionId: from.sourceUse.id, questionRev: from.sourceUse.rev,
          edgeRef: { ...fact.ref, type: fact.type },
        }));
      };
      const readBridge = async (targets: readonly FactId[]): Promise<MasteredTransferBridge | null> => {
        const bridges = await edges(
          ['shares_motif'], 'either', targets,
          ({ from, to, verification }) => Boolean(verification) && from.kind === 'concept' && to.kind === 'concept' &&
            !from.blockId && !to.blockId && targets.includes(from.sourceUse.id) !== targets.includes(to.sourceUse.id),
        );
        if (!bridges.length) return null;
        const asOf = new Date().toISOString();
        const planning = await readObjectCatalog(tx, {
          types: [campaignArcType, planRuleType], purpose: 'storage', order: 'changed_desc',
        });
        const { exams, manualOverride } = extractStrategicStateFromFacts(
          planning.map(({ id, type, data }) => ({ id, type, data: objVal(data) })), [],
        );
        if (resolveCampaignArc({ now: asOf, exams, manualOverride: normalizeCampaignArcPhase(manualOverride) }).policy.calmShield)
          return null;
        const pairs = bridges.map(({ fact, edge }) => {
          const target = targets.includes(edge.to.sourceUse.id) ? edge.to : edge.from;
          return { edgeId: fact.ref.id, edge, target: target.sourceUse, source: otherEp(edge, target.sourceUse.id).sourceUse };
        });
        const ids = [...new Set(pairs.map(pair => pair.source.id))];
        const links = await targetLinksFor(ids);
        if (!links.length) return null;
        const { attempts, incompleteConceptIds, windowTruncated } = await readConceptAttemptEvidence(tx, read, links, unavailableAid, {
          purpose: 'teaching', concepts: new Set(ids),
        });
        if (windowTruncated) return null;
        const latest = latestReadingEvidence(attempts, new Set(ids), asOf);
        if (!latest.size) return null;
        const retention = await readAuthorizedRetention(tx, { callerPurpose: 'teaching', maySend: () => true }, async fact =>
          !!await read.fact(fact.ref.id, { mode: 'pinned', rev: fact.ref.rev }).catch(quietAid),
        );
        // freezeCognition 只为已观测信念生成概率预测。拒绝仅凭时间衰减估出的 steady。
        const observed = retention.forecasts.filter(({ forecast: { method, estimate } }) =>
          method.id === 'cognition' && method.version === '6.1' && estimate.kind === 'probabilistic',
        );
        const forecasts = conceptForecastSignals(observed, links, ids);
        const mastery = projectBatchConceptMastery({ asOf, conceptIds: ids, attempts, incompleteConceptIds, forecasts });
        const candidates: MasteredBridgeCandidate[] = [];
        for (const { edgeId, edge, source, target } of pairs) {
          const state = mastery.get(source.id);
          const hit = latest.get(source.id);
          if (state?.status !== 'steady' || state.retrievability === null || state.independentCount < 2) continue;
          if (!hit || hit.outcome !== 'correct' || hit.evidenceKind === 'correction') continue;
          const [src, tgt, submission, question] = await Promise.all([
            read.fact(source.id, { mode: 'following' }).catch(quietAid),
            read.fact(target.id, { mode: 'following' }).catch(quietAid),
            read.fact(hit.submission.id, { mode: 'pinned', rev: hit.submission.rev }).catch(quietAid),
            read.fact(hit.questionId, { mode: 'pinned', rev: hit.questionRev }).catch(quietAid),
          ]);
          if (src?.ref.rev !== source.rev || tgt?.ref.rev !== target.rev || submission?.type !== hit.submission.type || !question) continue;
          const status = await readQuestionState(read, hit.questionId).catch(quietAid);
          if (!status || status.state.restrictions.length) continue;
          const prompt = extractPassageBlocks(question).find(b => b.id === objVal(question.value).promptBlockId);
          if (!prompt) continue;
          const span = locateQuoteInBlocks([prompt], { start: 0, end: prompt.text.length, granularity: 'passage', occurrenceIndex: 0 });
          if (!span) continue;
          const ref = encodePassageRef(passagePayloadFromProjection(hit.questionId, hit.questionRev, span));
          if (!decodePassageRef(ref)) continue;
          candidates.push({
            edgeId, edgeKind: edge.kind, sharedSkeleton: edge.motifBridge?.sharedSkeleton,
            analogyBreakdown: edge.motifBridge?.analogyBreakdown,
            motifDisciplines: edge.motifBridge?.disciplines,
            sourceConceptId: source.id, sourceTitle: projectBusContent(src).title, sourceDiscipline: bridgeDiscipline(src),
            targetConceptId: target.id, targetTitle: projectBusContent(tgt).title, targetDiscipline: bridgeDiscipline(tgt),
            beliefState: 'observed', masteryStatus: state.status, masteredAt: hit.occurredAt, purpose: src.purpose,
            provenanceRef: { label: '回看原题', ref },
          });
        }
        return selectMasteredTransferBridge({ candidates, asOfIso: asOf });
      };
      const passage = (target: KnowledgeEndpoint, pinnedRef?: string) =>
        readAidPassage(tx, read, target.sourceUse.id, target.sourceUse.rev, target.blockId!, pinnedRef);
      const id = sourceId as FactId;
      const origin = await read.fact(id, { mode: 'following' });
      const concepts = new Map<FactId, string>();
      const ambientAnchors = new Map<FactId, AmbientEdge>();
      const pageTargets = new Set<FactId>();
      const blocks: ReadingBlock[] = [];
      let current: ReadingAidPassage | undefined;
      let introId: FactId | undefined;
      if (origin.type === classroomType) {
        if (selection || origin.ref.rev !== rev) return noReadingAids;
        const room = classroomFact(origin.value);
        if (room.status !== 'active' || !room.handout || room.handout.archivedSnapshot) return noReadingAids;
        for (const block of room.handout.blocks) {
          if (block.kind !== 'explanation' || block.status === 'skipped') continue;
          blocks.push({ id: block.id, text: [block.title, block.markdown].join('\n') });
          if (!block.conceptId || !ulidExact.test(block.conceptId)) continue;
          if (!introId && block.id !== blockId) return noReadingAids;
          introId ??= block.conceptId as FactId;
          pageTargets.add(block.conceptId as FactId);
        }
        if (!introId) return noReadingAids;
      } else {
        const wholePage = !selection && origin.type === textbookPageType && origin.ref.rev === rev;
        if (wholePage) {
          const page = textbookPageFrom(origin);
          await checkTextbookBasis(read, page.basis ?? []);
          if (!page.blocks.some(block => block.id === blockId)) return noReadingAids;
          for (const { id, body } of withoutSpoilerBlocks(orderedBlocks(page))) {
            if (body.kind !== 'text' && body.kind !== 'formula' && body.kind !== 'table') continue;
            blocks.push({ id, text: extractBlockSummaryText(body) });
          }
        }
        const anchors = await edges(
          alignmentKinds, 'either', [id],
          edge => {
            const chapter = edge.from.sourceUse.id === id ? edge.from : edge.to;
            const concept = otherEp(edge, id);
            if (chapter.sourceUse.rev !== rev || concept.kind !== 'concept' || concept.blockId) return false;
            return wholePage ? chapter.kind === 'chapter' : isAlignedBlock(chapter, concept) && chapter.blockId === blockId;
          },
          wholePage ? undefined : blockId,
        );
        if (!anchors.length) return noReadingAids;
        for (const anchor of anchors) {
          const { edge } = anchor;
          const target = otherEp(edge, id).sourceUse.id;
          pageTargets.add(target);
          if (otherEp(edge, target).blockId !== blockId) continue;
          concepts.set(target, edge.scope);
          if (strongAlignment(anchor)) ambientAnchors.set(target, anchor);
        }
        if (concepts.size) {
          const pin = selection?.mode === 'comparison' ? selection.refs[0] : undefined;
          current = await readAidPassage(tx, read, id, rev, blockId, pin);
          if (!current) concepts.clear();
        }
        if (!current && !wholePage) return noReadingAids;
      }
      const alignments = (ids: readonly FactId[], kinds: readonly string[] = alignmentKinds) =>
        edges(
          kinds,
          'either',
          ids,
          ({ kind, from, to }) =>
            (isAlignedBlock(from, to) && ids.includes(to.sourceUse.id)) ||
            (kind !== 'explains' && isAlignedBlock(to, from) && ids.includes(from.sourceUse.id)),
        );

      const aligned = current ? await alignments([...concepts.keys()]) : [];
      const materialAligned = current ? await edges(
        alignmentKinds, 'either', [...concepts.keys()],
        ({ kind, from, to }) =>
          (from.kind === 'source' && !from.blockId && to.kind === 'concept' && !to.blockId && concepts.has(to.sourceUse.id)) ||
          (kind !== 'explains' && to.kind === 'source' && !to.blockId && from.kind === 'concept' && !from.blockId &&
            concepts.has(from.sourceUse.id)),
      ) : [];
      const echoes = await ambientNotes(tx, read, origin, blockId, [...aligned, ...materialAligned], ambientAnchors);
      const ambientBacklinks = () => echoes.map(({ passage: _, ...summary }) => summary);
      const ambientDetail = () => {
        const match = echoes.find(item => item.ref === selection?.refs[0]);
        if (!match) return noReadingAids;
        const { passage, ...summary } = match;
        return { ...noReadingAids, ambientBacklinks: [summary], ambientPassage: passage };
      };
      if (selection?.mode === 'ambient' && (echoes.length === ambientLimit || echoes.some(e => e.ref === selection.refs[0]))) {
        return ambientDetail();
      }
      const candidate = selectReadingSource(
        (selection && selection.mode !== 'comparison' ? [] : aligned).flatMap(({ edge }) => {
          const concept = edge.from.kind === 'concept' ? edge.from : edge.to;
          const target = otherEp(edge, concept.sourceUse.id);
          const alignedHeading = concepts.get(concept.sourceUse.id);
          if (
            !alignedHeading ||
            (target.sourceUse.id === id && target.blockId === blockId) ||
            (pinnedOther &&
              (target.sourceUse.id !== pinnedOther.id || target.sourceUse.rev !== pinnedOther.rev || target.blockId !== pinnedOther.b))
          )
            return [];
          return [{
            conceptId: concept.sourceUse.id,
            target,
            key: epKey(target),
            heading: edge.scope,
            alignedHeading,
            material: { kind: target.kind === 'chapter' ? 'textbook' : 'learner_note' } as const,
          }];
        }),
      );
      const other = candidate && await passage(candidate.target, selection?.refs[1]).catch(quietAid);
      const diff = current && candidate && other &&
        compareReadingPassages(
          { conceptId: candidate.conceptId, quote: current.quote },
          { conceptId: candidate.conceptId, quote: other.quote },
        );
      const comparison = current && other && diff ? { ...diff, passages: [current, other] as const } : null;

      // 边轨仍按当前块选择。正文只在整页候选上做一次限额，滚动不改变锚点。
      const localRelations = new Map<FactId, number>();
      const relations = new Map<FactId, number>();
      const stepPaths = new Map<FactId, AmbientEdge[]>();
      for (const item of await edges(
        ['prereq_of', 'prerequisite'],
        'to',
        [...pageTargets],
        ({ from, to, verification }) =>
          Boolean(verification) && from.kind === 'concept' && to.kind === 'concept' &&
          !from.blockId && !to.blockId && pageTargets.has(to.sourceUse.id),
      )) {
        const { edge } = item;
        const source = edge.from.sourceUse.id;
        const anchor = ambientAnchors.get(edge.to.sourceUse.id);
        if (current && anchor && strongAlignment(item) && epKey(alignmentConcept(anchor)) === epKey(edge.to)) {
          stepPaths.set(source, [anchor, item]);
        }
        const weight = edge.weight ?? edge.confidence ?? 0;
        relations.set(source, Math.max(relations.get(source) ?? 0, weight));
        if (concepts.has(edge.to.sourceUse.id)) localRelations.set(source, Math.max(localRelations.get(source) ?? 0, weight));
      }
      const ids = [...relations.keys()];
      const bridgeTargets = introId ? [introId] : [...concepts.keys()];
      const masteredBridge = selection || !bridgeTargets.length ? null : await readBridge(bridgeTargets);
      if (!ids.length) {
        if (selection?.mode === 'ambient') return ambientDetail();
        if (selection?.mode === 'comparison') return { comparison, prerequisites: [], ambientBacklinks: ambientBacklinks() };
        return { comparison, prerequisites: [], masteredBridge, ambientBacklinks: ambientBacklinks() };
      }

      // 卷面直绑也能独立归因，题库边仅补充题源。
      const links = await targetLinksFor(ids);
      const { attempts, incompleteConceptIds, windowTruncated } = await readConceptAttemptEvidence(tx, read, links, unavailableAid, {
        purpose: 'teaching', concepts: new Set(ids),
      });
      const asOf = new Date().toISOString();
      await appendPrerequisiteSteps(tx, allowed, read, origin, blockId, echoes, attempts, stepPaths);
      if (selection?.mode === 'ambient') return ambientDetail();
      if (selection?.mode === 'comparison') return { comparison, prerequisites: [], ambientBacklinks: ambientBacklinks() };
      if (windowTruncated) return { comparison, prerequisites: [], masteredBridge, ambientBacklinks: ambientBacklinks() };
      const mastery = projectBatchConceptMastery({ asOf, conceptIds: ids, attempts, incompleteConceptIds });
      const eligible = ids.filter(cid => mastery.get(cid)?.status === 'fragile' || mastery.get(cid)?.status === 'fading');
      if (!eligible.length) return { comparison, prerequisites: [], masteredBridge, ambientBacklinks: ambientBacklinks() };

      const explanations = Map.groupBy(await alignments(eligible, ['explains']), ({ edge }) => edge.to.sourceUse.id);
      const latest = latestReadingEvidence(attempts, new Set(eligible), asOf);
      // 找到两个不同的有效出处即已歧义，调用方不再展示单一解释。
      const openExplanations = async (links: readonly { edge: KnowledgeEdge }[]) => {
        const exact: ReadingAidPassage[] = [];
        for (const target of new Map(links.map(({ edge }) => [epKey(edge.from), edge.from])).values()) {
          const resolved = await passage(target).catch(quietAid);
          if (resolved) exact.push(resolved);
          if (exact.length > 1) break;
        }
        return exact;
      };
      const mistakes = blocks.length ? eligible.filter(cid => {
        const answer = latest.get(cid);
        return answer?.submission.type === workbookAttemptType && (answer.outcome === 'incorrect' || answer.outcome === 'partial');
      }) : [];
      const crystals = mistakes.length ? (await readMisconceptions(tx, allowed, mistakes)).items : [];
      const patches = [];
      for (const prereqId of eligible) {
        const answer = latest.get(prereqId);
        const links = explanations.get(prereqId);
        if (!answer?.itemId || !links) continue;
        const verified = await read.fact(answer.submission.id, { mode: 'pinned', rev: answer.submission.rev }).catch(quietAid);
        if (verified?.type !== answer.submission.type) continue;
        const concept = await read.fact(prereqId, { mode: 'following' }).catch(quietAid);
        if (concept?.type !== assetType) continue;
        const asset = tryOr(() => parseAsset(concept.value));
        if (asset?.kind !== 'concept' || asset.merged_into) continue;
        await checkTextbookBasis(read, asset.basis ?? []);
        const missed = answer.outcome === 'incorrect' || answer.outcome === 'partial';
        const stage = missed && answer.errorStage && ERROR_STAGE_META[answer.errorStage];
        let boundary = stage ? `上次在${stage.label}上失分，${stage.hint}` : undefined;
        const [match, ambiguous] = crystals.filter(({ value }) => value.conceptId === prereqId &&
          value.sourceRefs.some(ref => ref.id === verified.ref.id && ref.rev === verified.ref.rev &&
            ref.accessEpoch === verified.accessEpoch && ref.itemId === answer.itemId));
        if (match && !ambiguous) {
          const sources = await Promise.all(match.value.sourceRefs.map(ref => read.reopen({ ...ref, mode: 'pinned' }).catch(quietAid)));
          if (sources.every(source => source?.type === workbookAttemptType)) boundary = match.value.rule;
        }
        patches.push({
          prereqId,
          label: asset.title,
          aliases: asset.aliases,
          purpose: concept.purpose,
          purposePreset: objVal(concept.value).purposePreset,
          boundary,
          relation: relations.get(prereqId)!,
          state: 'observed' as const,
          status: mastery.get(prereqId)?.status === 'fragile' ? ('weak' as const) : ('shaky' as const),
          evidence: {
            id: answer.submission.id, rev: answer.submission.rev, itemId: answer.itemId,
            href: recordSourceHref(verified, { kind: 'whole' }),
          },
          explanations: await openExplanations(links),
        });
      }
      const prerequisites = selectReadingPrerequisites(patches.flatMap(patch => {
        const relation = localRelations.get(patch.prereqId);
        return relation === undefined ? [] : [{ ...patch, relation }];
      }));
      return {
        ...(blocks.length ? { preflight: projectReadingMicroPatches(blocks, patches) } : {}),
        comparison,
        masteredBridge,
        ambientBacklinks: ambientBacklinks(),
        prerequisites: selection?.mode === 'prerequisite'
          ? prerequisites.filter(i => i.explanation.ref === selection.refs[0])
          : prerequisites,
      };
    });
  } catch (error) {
    quietAid(error);
    return noReadingAids;
  }
}
