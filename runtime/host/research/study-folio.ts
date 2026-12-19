import { stripMkxToFallback } from '@mangekyo/presentation-runtime/mkx';
import {
  deletionWatermark, exportLearnerArchive, isFactUnavailable, readFactsWithRevs, readFactWatermarkState, snapshotFactReaders,
  type Db, type ExternalSourceCheck, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { readConceptAttemptEvidence } from '@mangekyo/module-activity/views/concept-evidence';
import { organizerNote, organizerNoteType } from '@mangekyo/module-activity/views/organizer-note';
import { ownWordsClaimTypes } from '@mangekyo/module-activity/views/takeaway-values';
import { currentTakeaways } from '@mangekyo/module-companion/views/memory-claims';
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
import { trySync, type FactReader } from '../core/read-support.ts';
import { matchesRef, openFactWith } from '../knowledge/claim-evidence.ts';
import { graphEvidenceReader } from '../knowledge/graph-mastery-read.ts';
import { readPlaybookEvidence } from '../knowledge/learner-context.ts';
import { createKnowledgeGraphAccess } from '../knowledge/source-read.ts';
import { readGrowthHolds, readOwnWordsPin, readThresholdAnthology, teachingFacts } from './threshold-anthology.ts';

async function readSelections(tx: ReadTransaction, read: FactReader, research: FactReader, held: ReadonlySet<string>) {
  const open = teachingFacts(read, held);
  const notes: StudyFolioInput['notes'][number][] = [];
  const methods: StudyFolioInput['methods'][number][] = [];
  const directives: StudyFolioInput['directives'][number][] = [];
  const pins = new Set((await currentTakeaways(tx, 'teaching')).map(row => row.id));
  const rows = await readFactsWithRevs(tx, {
    types: [textbookPageType, organizerNoteType, ...ownWordsClaimTypes, playbookType], purpose: 'teaching', order: 'created_desc',
  });
  for (const { id, author, type, sticky } of rows) {
    if (type !== playbookType && author !== 'learner') continue;
    if (type === organizerNoteType && !sticky) continue;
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
      if (!pins.has(id)) continue;
      const pin = await readOwnWordsPin(fact.value, open);
      if (pin) notes.push({ ...fact, author, ...pin });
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

async function readFolio(tx: ReadTransaction, check: ExternalSourceCheck, dismissed: string[]) {
  const readers = snapshotFactReaders(tx);
  const read = graphEvidenceReader(tx, readers, 'teaching', check);
  const graph = await readAuthorizedKnowledgeGraph(tx, createKnowledgeGraphAccess(tx, read, 'teaching', check, read.preloadFollowing));
  const { attempts } = await readConceptAttemptEvidence(tx, read, graph.questionConceptLinks, isFactUnavailable, {
    purpose: 'teaching', concepts: new Set(graph.nodes.map(node => node.id)),
  });
  const { held, excluded, selectAttempts } = await readGrowthHolds(tx, check);
  const anthology = await readThresholdAnthology(tx, read, new Date().toISOString(), selectAttempts(attempts), dismissed, excluded);
  const selections = await readSelections(tx, read, graphEvidenceReader(tx, readers, researchPurpose, check), held);
  return { ...await edition(tx), ...renderStudyFolio({ ...selections, anthology }) };
}

export function createExportRoutePack(db: Db): RoutePack {
  const scope = { learner: studioLearner };
  return kit => kit.raw('GET', '/api/export', async (_req, res, _params, url) => {
    if (url.searchParams.get('format') === 'folio') {
      const dismissed = url.searchParams.getAll('dismissedAnthologyId').slice(0, 100);
      const folio = await externalSourceReadScope(db, studioLearner, { readOnly: true })
        .read((tx, check) => readFolio(tx, check, dismissed));
      const current = await db.snapshot(scope, edition);
      if (current.watermark !== folio.watermark || current.observed !== folio.observed) {
        throw new RequestError(409, '学习记录已有变化，请重新导出。');
      }
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="study-folio.md"; filename*=UTF-8''${encodeURIComponent(folio.filename)}`);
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
