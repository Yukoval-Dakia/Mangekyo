import { listLiveFactRows, readObjectCatalog, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { studyTurn, studyTurnType } from '@mangekyo/module-activity/views/turn-values';
import { optionalRecord, tryOr } from '@mangekyo/module-activity/views/validation';
import { workbookCorrection, workbookCorrectionType } from '@mangekyo/module-activity/views/workbook-correction-values';
import { workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { readExampleContrasts } from './example-contrast.ts';
import type { ExampleContrasts } from '@mangekyo/presentation-runtime/worked-example';
import { misconceptionWitnesses, readMisconceptions } from './misconceptions.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { personalTakeaways } from './personal-takeaways.ts';
import {
  allowsPersonalSediments, recentSediment, type ElasticMasteryConceptInput, type ElasticSedimentInput,
} from '@mangekyo/module-content/views/textbook-elastic';
import type { TextbookPageView } from '@mangekyo/module-content/views/textbook-view';

export async function readElasticSediments(
  tx: ReadTransaction, page: TextbookPageView, mastery: Readonly<Record<string, readonly ElasticMasteryConceptInput[]>>, asOf: string,
  reflectionIds: ReadonlySet<string> = new Set(), preExamCalmShield = false, purpose = 'storage',
) {
  const out: Record<string, ElasticSedimentInput[]> = Object.create(null);
  const anchors = new Map<string, { trigger: string; trap: string; check: string }>();
  const result: { sedimentsByBlock: typeof out; anchors: typeof anchors; exampleContrasts?: ExampleContrasts } = {
    sedimentsByBlock: out, anchors,
  };
  if (!allowsPersonalSediments(page.purpose) || ('archived' in page && page.archived)) return result;
  const now = Date.parse(asOf);
  const blocks = new Set(page.blocks.map(block => block.id));
  const add = (blockId: string, entry: ElasticSedimentInput) => {
    if (blocks.has(blockId) && recentSediment(entry.occurredAt, now) && allowsPersonalSediments(entry.purposes)) {
      (out[blockId] ??= []).push(entry);
    }
  };
  const purposes = ['teaching', 'learning'];
  const turns = await readObjectCatalog(tx, {
    types: [studyTurnType], purposes, jsonField: ['textbookPageId', page.id], order: 'created_desc',
  });
  for (const row of turns) {
    if (reflectionIds.has(row.id)) continue;
    const raw = optionalRecord(row.data);
    if (!raw?.textbookAsk || raw.turnOnly || raw.attachment || !allowsPersonalSediments(row.purpose)) continue;
    const turn = tryOr(() => studyTurn(raw));
    const ask = turn?.textbookAsk;
    if (!turn?.answer || !ask || ask.kind === 'text_ask' ||
        ask.pageId !== page.id || ask.rev !== page.rev || ask.accessEpoch !== page.accessEpoch) continue;
    // 朗读插话优先读取显式追问正文；缺省时仅剥离首段教材引文，保留多段追问。
    const stripLeadingQuote = (answer: string) => {
      const splitAt = answer.indexOf('\n\n');
      return splitAt >= 0 ? answer.slice(splitAt + 2).trim() || answer : answer;
    };
    const text = ask.question ?? (ask.kind === 'voice_ask' ? stripLeadingQuote(turn.answer) : turn.answer);
    add(ask.blockId, {
      kind: ask.kind, text, occurredAt: ask.occurredAt, purposes: row.purpose,
      anchor: { id: row.id, rev: row.currentRev, sessionId: turn.sessionId },
    });
  }

  const byConcept = new Map<string, string[]>();
  for (const [blockId, concepts] of Object.entries(mastery)) {
    for (const { conceptId } of concepts) {
      const ids = byConcept.get(conceptId) ?? [];
      ids.push(blockId);
      byConcept.set(conceptId, ids);
    }
  }
  if (!byConcept.size) return result;
  if (purpose === 'storage') {
    const latest = await personalTakeaways(tx, new Set(byConcept.keys()), await listMemoryHolds(tx));
    for (const [conceptId, { text, savedAt, purposes, anchor }] of latest) {
      for (const blockId of byConcept.get(conceptId) ?? []) {
        if (blocks.has(blockId)) (out[blockId] ??= []).push({
          kind: 'own_words', conceptId, text, occurredAt: savedAt ?? asOf, purposes, anchor,
        });
      }
    }
  }
  const own = (fact: { ref: { learner: string }; purpose: readonly string[] }) =>
    fact.ref.learner === tx.learner && allowsPersonalSediments(fact.purpose);
  const { items: crystals } = await readMisconceptions(tx, own, [...byConcept.keys()]);
  if (!preExamCalmShield && crystals.length) {
    const examples = page.blocks.flatMap(({ id, body }) => body.kind === 'text'
      ? [{ id, text: body.text, concepts: mastery[id]?.map(c => c.conceptId) ?? [] }] : []);
    const contrasts = await readExampleContrasts(tx, examples, asOf, crystals);
    if (contrasts) result.exampleContrasts = contrasts;
  }
  const attemptConcepts = new Map<string, Set<string>>();
  const sourceKey = (paper: string, id: string, rev: number, epoch: string, item: string) =>
    JSON.stringify([paper, id, rev, epoch, item]);
  for (const item of crystals) {
    const { value } = item;
    const sources = misconceptionWitnesses(item);
    const { conceptId, rule, sourceRefs } = value;
    for (const block of byConcept.get(conceptId) ?? []) {
      if (!anchors.has(block)) anchors.set(block, value.inhibitionAnchor);
    }
    for (const ref of sourceRefs) {
      const attempt = sources.find(s => s.ref.id === ref.id && s.type === workbookAttemptType);
      if (!attempt) continue;
      const data = optionalRecord(attempt.value);
      if (!data) continue;
      if (typeof data.paperId === 'string') {
        const key = sourceKey(data.paperId, ref.id, ref.rev, ref.accessEpoch, ref.itemId);
        const ids = attemptConcepts.get(key) ?? new Set<string>();
        ids.add(conceptId);
        attemptConcepts.set(key, ids);
      }
      if (typeof data.submittedAt !== 'string') continue;
      for (const blockId of byConcept.get(conceptId) ?? []) add(blockId, {
        kind: 'mistake', conceptId, text: rule, occurredAt: data.submittedAt, purposes: attempt.purpose,
        anchor: { id: ref.id, rev: ref.rev },
      });
    }
  }
  if (!attemptConcepts.size) return result;
  const corrections = await listLiveFactRows(tx, { types: [workbookCorrectionType], purposes, order: 'changed_desc', limit: 128 });
  for (const row of corrections) {
    if (reflectionIds.has(row.id)) continue;
    const data = tryOr(() => workbookCorrection(row.data));
    if (!data || !recentSediment(data.correctedAt, now)) continue;
    const key = sourceKey(data.paperId, data.attempt.id, data.attempt.rev, data.accessEpoch, data.itemId);
    for (const conceptId of attemptConcepts.get(key) ?? []) {
      for (const blockId of byConcept.get(conceptId) ?? []) add(blockId, {
        kind: 'correction', conceptId, text: data.note?.trim() || '这道题我订正过。', occurredAt: data.correctedAt,
        purposes: row.purpose, anchor: { id: data.attempt.id, rev: data.attempt.rev },
      });
    }
  }
  return result;
}
