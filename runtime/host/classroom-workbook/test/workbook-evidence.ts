import { expect, vi } from 'vitest';
import {
  deletionWatermark, factId, isFactUnavailable, type Db, type FactId, type Revision,
} from '@mangekyo/kernel/host-api';
import { readConceptAttemptEvidence } from '@mangekyo/module-activity/views/concept-evidence';
import { workbookRubricVersion } from '@mangekyo/module-activity/views/workbook-values';
import { createPythonDeriverHost } from '@mangekyo/python-deriver';
import {
  readyVerification, readVerificationContext, seedVerification,
} from '../../companion/test/fixtures/question-verification.ts';
import {
  conceptAsset, displayPaperItems, mutateFactAccess, questionAssessmentContract, seedStudioFacts, simpleQuestionAsset,
} from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { readMasterySnapshot } from '../../knowledge/graph-mastery-read.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';
import { openTransparency } from '../../research/transparency.ts';
import { openTakeaway } from '../takeaway.ts';
import { openWorkbook } from '../workbook.ts';

const id = (key: string) => factId(stableId('man337', key));
const paperId = id('paper');
const conceptId = id('concept');
const topic = '方程移项';

type PaperOverrides = { title?: string; savedAt?: string; materialId?: string; expectedIntakeRev?: number };

function scopedPython(options?: Parameters<typeof createPythonDeriverHost>[0]) {
  const python = createPythonDeriverHost(options);
  return Object.assign(python, { [Symbol.asyncDispose]: python.close });
}

export async function readCognitionEvents(db: Db) {
  await using python = scopedPython();
  const observed: unknown[] = [];
  const outcomes: string[] = [];
  await studioHost(db).snapshot(tx => readMasterySnapshot(tx, 'teaching', async () => {},
    new Date().toISOString(), 'teaching', {
      async derive(method, input) {
        observed.push(...(input as { events: unknown[] }).events);
        const output = await python.derive(method, input);
        outcomes.push(output.kind === 'ok' ? output.outcome.kind : output.kind);
        return output;
      },
    }));
  expect(outcomes).toEqual(observed.length ? ['value'] : []);
  return observed;
}

async function fixture(db: Db, { researchConcept = false } = {}) {
  const [activity, content, plan] = await loadStudioTestModules('activity', 'content', 'plan');
  const { send } = studioTestCommands(db, [activity, content, plan], 'man337-command', 'storage');
  const host = studioHost(db);
  const workbook = openWorkbook(db, activity);
  const now = new Date().toISOString();
  // 保持与 UTC 考试日期同日，并给待订正任务留足当天的排程时间。
  const timeZone = new Date(now).getUTCHours() >= 12 ? 'America/Los_Angeles' : 'Asia/Tokyo';
  await send('activity.saveWorkspaceEntry', 'note', {
    id: id('note'), entry: { kind: 'page', title: '代数笔记', body: topic, tags: [], links: [] }, basis: [],
  }, 'teaching');
  const createConcept = (key: string, target: string, canonicalName: string, source = id('note'), reason = '新概念') =>
    send('content.createKnowledgeEntity', key, {
      id: target, purpose: 'teaching', entity: { kind: 'concept', canonicalName, aliases: [], merged_into: null },
      resolution: { decision: 'no-match', reason, candidates: [], sourceUses: [sourceUse(source)] },
    }, 'teaching');
  if (researchConcept) {
    const grant = ['storage', 'teaching', 'background-research'];
    await seedStudioFacts(db, [[conceptId, 'content.asset', conceptAsset(topic), grant]]);
  } else await createConcept('concept', conceptId, topic);
  const question = {
    id: 'q1', kind: 'exact', prompt: '解方程 x+4=6', answers: ['2'], selfCheck: false, conceptIds: [conceptId],
  };
  const savedAt = new Date(Date.parse(now) - 600_000).toISOString();
  const paper = { title: '代数练习', materialId: null, savedAt, questions: [question] };
  const savePaper = (key: string, target: string, questions: object[], opts: PaperOverrides = {}) => {
    const { expectedIntakeRev, ...overrides } = opts;
    return send('activity.saveWorkbookPaper', key, {
      id: target, data: { ...paper, questions, ...overrides },
      ...(expectedIntakeRev !== undefined && { expectedIntakeRev }),
    });
  };
  await savePaper('paper', paperId, [question]);
  const submit = (key: string, target = paperId, answer: string | Record<string, string> = '1', submittedAt = now) => {
    const answers = typeof answer === 'string' ? { q1: answer } : answer;
    return send('activity.submitWorkbookAttempt', key, {
      id: id(key), data: { paperId: target, requestId: id(key), submittedAt, answers },
    });
  };
  const saveExam = (days: number, scope = [topic], key = 'exam', expectedRev: number | null = null) => {
    const date = new Date(Date.parse(now) + days * 86_400_000).toISOString().slice(0, 10);
    const data = { kind: 'exam', date, scope, weights: [] };
    return send('plan.saveRule', key, { id: id('exam'), expectedRev, data });
  };
  const firstAnswer = async (answer = '1', submittedAt = now) => {
    await displayPaperItems(workbook, paperId, 1, ['q1']);
    await submit('first', paperId, answer, submittedAt);
    return id('first');
  };
  const evidence = (purpose = 'storage') => host.snapshot(tx =>
    readConceptAttemptEvidence(tx, host.read(tx, purpose), [], isFactUnavailable));
  return {
    activity, content, plan, send, host, workbook, now, timeZone, question, paper, submit, firstAnswer,
    evidence, createConcept, savePaper, saveExam, ...await companionFixture(db),
  };
}

export function observeSnapshotQueries(db: Db, visit: (sql: string, params: readonly unknown[]) => void) {
  const snapshot = db.snapshot.bind(db);
  return vi.spyOn(db, 'snapshot').mockImplementation((scope, read, options) => snapshot(scope, tx => {
    const query = tx.query;
    vi.spyOn(tx, 'query').mockImplementation((sql, params) => {
      visit(sql, params ?? []);
      return query(sql, params);
    });
    return read(tx);
  }, options));
}

export function recordFirstHint(send: Send, paper: FactId, rev: number, itemId = 'q1') {
  const issuance = { id: paper, rev };
  return send('activity.recordHelpExposure', 'hint', {
    id: id('hint'), data: {
      kind: 'displayed', mount: { activityId: paper, issuance, item: { itemId } },
      alsoAppliesTo: [], content: issuance, step: { kind: 'hint_l1', order: 1 },
    },
  });
}

export const attachmentData = (paperId: string, id: string, title = '作答照片') => ({
  kind: 'photo', retentionPolicy: 'retained', occurredAt: null, recordedAt: null,
  originals: [{ blobRef: id, name: 'answer.png', mediaType: 'image/png', size: 8, sha256: 'a'.repeat(64) }],
  unit: { kind: 'capture', title, blocks: [] },
  workbookAttachment: { paperId, itemId: 'q2', scope: 'inherit' },
});

async function createPage(send: Send) {
  const page = { learner: studioLearner, id: id('page') };
  await send('content.createTextbookPage', 'page', {
    id: page.id, clientEditSeq: 0, purpose: ['storage', 'teaching'],
    page: { title: topic, blocks: [{ id: 'b', parentId: null, body: { kind: 'text', text: topic } }] },
  }, 'teaching');
  return page;
}

type Send = Awaited<ReturnType<typeof fixture>>['send'];

const sourceUse = (id: string) => ({ id, rev: 1, accessEpoch: '0' });

async function saveSource(send: Send, prompt: string, key = 'source') {
  const source = sourceUse(id(key));
  const asset = simpleQuestionAsset(topic, prompt);
  asset.blocks.push({ id: 'answer', parentId: null, body: { kind: 'text', text: '2' } });
  await send('content.saveQuestion', key, {
    id: source.id, purpose: 'teaching', asset,
  }, 'teaching');
  return source;
}

async function linkSource(
  send: Send, source: Awaited<ReturnType<typeof saveSource>>, key = 'target', target = conceptId,
) {
  const concept = sourceUse(target);
  await send('content.createKnowledgeEdge', key, { id: id(key), purpose: 'teaching', edge: {
    kind: 'targets_concept', scope: topic, sourceUses: [source, concept],
    from: { kind: 'question', sourceUse: source }, to: { kind: 'concept', sourceUse: concept },
  } }, 'teaching');
}

export async function sourcedQuestion({ send, question }: WbFixture, key = 'source', prompt = question.prompt) {
  const source = await saveSource(send, prompt, key);
  const sourceQuestionRef = { id: source.id, rev: source.rev };
  return { source, item: { ...question, prompt, sourceQuestionRef } };
}

async function linkedQuestion(base: WbFixture) {
  const { source, item } = await sourcedQuestion(base);
  await linkSource(base.send, source);
  return item;
}

async function linkConfusable(send: Send, key: string, edgeId: string, peer: string) {
  const from = sourceUse(conceptId), to = sourceUse(peer);
  await send('content.createKnowledgeEdge', key, {
    id: edgeId, purpose: 'teaching', edge: {
      kind: 'confusable', scope: '代数方程', sourceUses: [from, to],
      from: { kind: 'concept', sourceUse: from }, to: { kind: 'concept', sourceUse: to },
    },
  }, 'teaching');
}

// 两条独立错答达到总览的最低样本数，即使待检作答或其题源后来不可读。
async function weaknessFixture(db: Db) {
  const base = await fixture(db);
  const { workbook, question, host } = base;
  const questions = [1, 2].map(i => ({ ...question, id: `b${i}`, prompt: `x+${i}=${i + 2}` }));
  const { paper: target, attempt } = await seedPaperAttempt(base, {
    paperKey: 'baseline', attemptKey: 'baseline-attempt', questions,
    display: ['b1', 'b2'], answer: { b1: '0', b2: '1' },
  });
  const watermark = await host.snapshot(deletionWatermark);
  const note = '仅我可见的移项反思';
  await workbook.correct(target, attempt, { attemptRev: 1, itemId: 'b1', note }, watermark);
  const saved = await workbook.correct(target, attempt, { attemptRev: 1, itemId: 'b2', answer: '2' }, watermark);
  return { ...base, target, attempt, watermark, note, saved };
}

function linkSubject(
  db: Db, concept: string, subjectId: string, edgeId: string, title: string, purposes = ['storage'], key?: string,
) {
  const ref = (id: string) => ({ sourceUse: sourceUse(id) });
  return seedStudioFacts(db, [
    [subjectId, 'content.asset', { kind: 'discipline', title, key, blocks: [] }, purposes],
    [edgeId, 'content.knowledgeEdge', { kind: 'derived_from', from: ref(concept), to: ref(subjectId) }, ['storage']],
  ]);
}

function checkPending(db: Db, paper: string, attempt: string) {
  const overview = openTransparency(db);
  return async (rev: number, ...items: string[]) => {
    const [priority] = (await overview.memoryOverview()).weaknessSummary.priorityConcepts;
    expect(priority).toMatchObject({
      conceptId, uncorrectedErrorCount: items.length, nextAction: items.length ? 'review_mistake' : 'quick_paper',
    });
    expect(priority?.evidenceRefs.filter(ref => ref.itemId)).toEqual(
      items.map(itemId => ({ id: attempt, rev, itemId, href: `/papers/${paper}?attempt=${attempt}&item=${itemId}` })),
    );
  };
}

async function checkBookmarkEpochs(db: Db, organizer: ReturnType<typeof openOrganizer>, params: URLSearchParams,
  segmentId: string, sources: readonly string[], teachingSource?: string) {
  const episode = await organizer.commuteAudio(params);
  let bookmark = episode.bookmarks[segmentId]!;
  for (const source of sources) {
    if (teachingSource) {
      for (const enabled of [source !== teachingSource, source === teachingSource]) {
        const purpose = enabled ? ['storage', 'teaching'] : ['storage'];
        await mutateFactAccess(db, source, { purpose, bumpEpoch: true });
      }
    } else await mutateFactAccess(db, source, { bumpEpoch: true });
    const fresh = await organizer.commuteAudio(params);
    expect(fresh.segments).toEqual(episode.segments);
    await expect(organizer.note(bookmark, bookmark.deletionWatermark)).rejects.toMatchObject({ status: 410 });
    bookmark = fresh.bookmarks[segmentId]!;
  }
  await expect(organizer.note(bookmark, bookmark.deletionWatermark)).resolves.toMatchObject({ rev: 1 });
}

type WbFixture = Awaited<ReturnType<typeof fixture>>;

export const rubricItem = (itemId: string, prompt: string, rubric: string, conceptIds: FactId[] = [conceptId]) => ({
  id: itemId, kind: 'rubric', prompt, rubric, rubricVersion: workbookRubricVersion, conceptIds,
});

export async function companionFixture(db: Db) {
  const [companion] = await loadStudioTestModules('companion');
  const { send: sendClaim } = studioTestCommands(db, [companion], id, 'storage');
  const hold = (key: string, target: string, held: boolean) =>
    sendClaim('companion.setMemoryHold', key, { target, held });
  return { companion, sendClaim, hold };
}

type AttemptFixture = Pick<WbFixture, 'savePaper' | 'workbook' | 'submit'>;

export async function seedPaperAttempt(base: AttemptFixture, opts: PaperOverrides & {
  paperKey: string;
  paper?: FactId;
  questions: object[];
  attemptKey: string;
  answer?: string | Record<string, string>;
  submittedAt?: string;
  display?: string[];
  grant?: boolean;
}) {
  const { paperKey, paper = id(paperKey), attemptKey, questions, display, answer, submittedAt, grant, ...rest } = opts;
  await base.savePaper(paperKey, paper, questions, rest);
  if (display) await displayPaperItems(base.workbook, paper, 1, display);
  await base.submit(attemptKey, paper, answer, submittedAt);
  const attempt = id(attemptKey);
  if (grant) await base.workbook.setTeaching(paper, attempt, { paperRev: 1, attemptRev: 1, enabled: true });
  return { paper, attempt };
}

export function shownAttempt<Q extends { id: string }>(
  base: AttemptFixture, paperKey: string, attemptKey: string, item: Q,
  options: { answer?: string; grant?: boolean; savedAt?: string; submittedAt?: string } = {},
) {
  return seedPaperAttempt(base, { paperKey, attemptKey, questions: [item], display: [item.id], ...options });
}

export async function mixedAttempt(base: WbFixture, contrast = false) {
  const peer = id('peer');
  await base.createConcept('peer', peer, '合并同类项');
  if (contrast) await linkConfusable(base.send, 'contrast', id('contrast'), peer);
  const { question } = base;
  const mixed = await seedPaperAttempt(base, {
    paperKey: 'mixed', attemptKey: 'mixed-answer', display: ['q1', 'q2'], answer: { q1: '1', q2: '2' },
    questions: [question, { ...question, id: 'q2', prompt: '解 2x+x=6', conceptIds: [peer] }],
  });
  return { peer, ...mixed };
}

export async function practiceFixture(db: Db, options?: Parameters<typeof openWorkbook>[2]) {
  const [activity, content] = await loadStudioTestModules('activity', 'content');
  const host = studioHost(db);
  const book = openWorkbook(db, activity, options);
  const { send } = studioTestCommands(db, [activity, content], 'practice', 'teaching');
  const addHints = ({ id, rev }: { id: FactId; rev: Revision }, hints: { l1: string; l2: string; l3: string }) =>
    send('content.proposeQuestionMeta', 'hint-' + id, {
      id, expectedRev: rev, basis: [{ id, rev, epoch: '0', type: 'content.asset' }],
      append_metadata: { tags: [], solutions: [], hint_ladder: { ...hints, source_ref: id } },
    });
  const issue = async (requestId: string, questionRefs: { id: FactId; rev: Revision }[]) => {
    const paper = await host.lockedTx(tx => book.issueBank(tx, { requestId, questionRefs }));
    return book.get(paper.id);
  };
  return { host, book, send, addHints, issue, takeaways: openTakeaway(db, activity) };
}

export async function saveVerifiedQuestion(
  db: Db, send: ReturnType<typeof studioTestCommands>['send'], qid: FactId, title: string,
  opts: { prompt?: string; answer?: string; key?: string; extraAsset?: Record<string, unknown> } = {},
) {
  const answer = opts.answer ?? '1';
  await send('content.saveQuestion', opts.key ?? qid, {
    id: qid, purpose: 'teaching',
    asset: { ...simpleQuestionAsset(title, opts.prompt), ...questionAssessmentContract(answer), ...opts.extraAsset },
  });
  return verifyQuestion(db, qid, answer);
}

export async function verifyQuestion(db: Db, qid: FactId, answer: string) {
  const rev = 1 as Revision;
  const { tick, recheck } = await readVerificationContext(db, studioLearner, qid);
  const ref = { id: qid, rev, accessEpoch: '0' as const, recheck };
  await seedVerification(
    db, studioLearner, ref, tick, 'content/question-verification', readyVerification(ref, answer), true,
  );
  return { id: qid, rev };
}

export {
  id, paperId, conceptId, topic, fixture, weaknessFixture, scopedPython,
  createPage, saveSource, linkSource, linkedQuestion, linkConfusable, linkSubject, checkPending, checkBookmarkEpochs,
};
