import { expect } from 'vitest';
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
  displayPaperItems, mutateFactAccess, questionAssessmentContract, seedStudioFact, simpleQuestionAsset,
} from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { readMasterySnapshot } from '../../knowledge/graph-mastery-read.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';
import { openTransparency } from '../../research/transparency.ts';
import { openWorkbook } from '../workbook.ts';

const id = (key: string) => factId(stableId('man337', key));
const paperId = id('paper');
const conceptId = id('concept');
const topic = '方程移项';

function scopedPython() {
  const python = createPythonDeriverHost();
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

async function fixture(db: Db) {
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
      resolution: { decision: 'no-match', reason, candidates: [], sourceUses: [{ id: source, rev: 1, accessEpoch: '0' }] },
    }, 'teaching');
  await createConcept('concept', conceptId, topic);
  const question = { id: 'q1', kind: 'exact', prompt: '解方程 x+4=6', answers: ['2'], selfCheck: false, conceptIds: [conceptId] };
  const savedAt = new Date(Date.parse(now) - 600_000).toISOString();
  const paper = { title: '代数练习', materialId: null, savedAt, questions: [question] };
  const savePaper = (key: string, target: string, questions: object[], overrides: { title?: string; savedAt?: string; materialId?: string } = {}) =>
    send('activity.saveWorkbookPaper', key, { id: target, data: { ...paper, questions, ...overrides } });
  await savePaper('paper', paperId, [question]);
  const submit = (key: string, target = paperId, answer: string | Record<string, string> = '1', submittedAt = now) => {
    const answers = typeof answer === 'string' ? { q1: answer } : answer;
    return send('activity.submitWorkbookAttempt', key, {
      id: id(key), data: { paperId: target, requestId: id(key), submittedAt, answers },
    });
  };
  const saveExam = (days: number, scope = [topic], key = 'exam', expectedRev: number | null = null) => {
    const date = new Date(Date.parse(now) + days * 86_400_000).toISOString().slice(0, 10);
    return send('plan.saveRule', key, { id: id('exam'), expectedRev, data: { kind: 'exam', date, scope, weights: [] } });
  };
  const firstAnswer = async (answer = '1', submittedAt = now) => {
    await displayPaperItems(workbook, paperId, 1, ['q1']);
    await submit('first', paperId, answer, submittedAt);
    return id('first');
  };
  const basisAnswer = async (withholdPaperTeaching = false, suffix = '') => {
    const material = id('basis-material' + suffix), target = id('basis-paper' + suffix), attempt = id('basis-attempt' + suffix);
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, material, 'activity.textMaterial', { title: topic, text: topic }, ['storage', 'teaching'])));
    await savePaper('basis-paper' + suffix, target, [{
      ...question, intakeBasis: [{ id: material, type: 'activity.textMaterial', rev: 1, epoch: '0' }],
    }]);
    await displayPaperItems(workbook, target, 1, ['q1']);
    await submit('basis-attempt' + suffix, target, '1');
    await workbook.setTeaching(target, attempt, { paperRev: 1, attemptRev: 1, enabled: true });
    if (withholdPaperTeaching) await mutateFactAccess(db, target, { purpose: ['storage'], bumpEpoch: true });
    return { material, attempt };
  };
  const evidence = (purpose = 'storage') => host.snapshot(tx =>
    readConceptAttemptEvidence(tx, host.read(tx, purpose), [], isFactUnavailable));
  return {
    activity, content, plan, send, host, workbook, now, timeZone, question, paper, submit, firstAnswer, basisAnswer,
    evidence, createConcept, savePaper, saveExam,
  };
}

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
  await send('content.saveQuestion', key, {
    id: source.id, purpose: 'teaching', asset: simpleQuestionAsset(topic, prompt),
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

async function linkedQuestion({ send, question }: Awaited<ReturnType<typeof fixture>>) {
  const source = await saveSource(send, question.prompt);
  await linkSource(send, source);
  return { ...question, sourceQuestionRef: { id: source.id, rev: 1 } };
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
  const { workbook, question, savePaper, submit, host } = base;
  const target = id('baseline'), attempt = id('baseline-attempt');
  const questions = [1, 2].map(i => ({ ...question, id: `b${i}`, prompt: `x+${i}=${i + 2}` }));
  await savePaper('baseline', target, questions);
  await displayPaperItems(workbook, target, 1, ['b1', 'b2']);
  await submit('baseline-attempt', target, { b1: '0', b2: '1' });
  const watermark = await host.snapshot(deletionWatermark);
  const note = '仅我可见的移项反思';
  await workbook.correct(target, attempt, { attemptRev: 1, itemId: 'b1', note }, watermark);
  const saved = await workbook.correct(target, attempt, { attemptRev: 1, itemId: 'b2', answer: '2' }, watermark);
  return { ...base, target, attempt, watermark, note, saved };
}

function linkSubject(db: Db, concept: string, subjectId: string, edgeId: string, title: string, purposes = ['storage'], key?: string) {
  return db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, subjectId, 'content.asset', { kind: 'discipline', title, key, blocks: [] }, purposes);
    const ref = (id: string) => ({ sourceUse: sourceUse(id) });
    await seedStudioFact(tx, tick, edgeId, 'content.knowledgeEdge', {
      kind: 'derived_from', from: ref(concept), to: ref(subjectId),
    }, ['storage']);
  }));
}

function checkPending(db: Db, paper: string, attempt: string) {
  const overview = openTransparency(db);
  return async (rev: number, ...items: string[]) => {
    const [priority] = (await overview.memoryOverview()).weaknessSummary.priorityConcepts;
    expect(priority).toMatchObject({
      conceptId, uncorrectedErrorCount: items.length, nextAction: items.length ? 'review_mistake' : 'quick_paper',
    });
    expect(priority?.evidenceRefs.filter(ref => ref.itemId)).toEqual(
      items.map(itemId => ({ id: attempt, rev, itemId, href: `/papers/${paper}` })),
    );
  };
}

async function checkBookmarkEpochs(db: Db, organizer: ReturnType<typeof openOrganizer>, params: URLSearchParams,
  segmentId: string, sources: readonly string[], teachingSource?: string) {
  const episode = await organizer.commuteAudio(params);
  let bookmark = episode.bookmarks[segmentId]!;
  for (const source of sources) {
    if (teachingSource) {
      const teaching = source === teachingSource;
      await mutateFactAccess(db, source, { purpose: teaching ? ['storage'] : ['storage', 'teaching'], bumpEpoch: true });
      await mutateFactAccess(db, source, { purpose: teaching ? ['storage', 'teaching'] : ['storage'], bumpEpoch: true });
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

export async function companionHolder(db: Db) {
  const [companion] = await loadStudioTestModules('companion');
  const cmds = studioTestCommands(db, [companion], id, 'storage');
  return (key: string, target: string, held: boolean) => cmds.send('companion.setMemoryHold', key, { target, held });
}

export async function seedPaperAttempt(base: Pick<WbFixture, 'savePaper' | 'workbook' | 'submit'>, opts: {
  paperKey: string;
  paper?: FactId;
  questions: object[];
  attemptKey: string;
  answer?: string | Record<string, string>;
  submittedAt?: string;
  savedAt?: string;
  materialId?: string;
  title?: string;
  display?: string[];
  grant?: boolean;
}) {
  const paper = opts.paper ?? id(opts.paperKey);
  await base.savePaper(opts.paperKey, paper, opts.questions, {
    ...(opts.savedAt ? { savedAt: opts.savedAt } : {}),
    ...(opts.materialId ? { materialId: opts.materialId } : {}),
    ...(opts.title ? { title: opts.title } : {}),
  });
  if (opts.display) await displayPaperItems(base.workbook, paper, 1, opts.display);
  await base.submit(opts.attemptKey, paper, opts.answer, opts.submittedAt);
  const attempt = id(opts.attemptKey);
  if (opts.grant) await base.workbook.setTeaching(paper, attempt, { paperRev: 1, attemptRev: 1, enabled: true });
  return { paper, attempt };
}

export async function saveVerifiedQuestion(
  db: Db, send: ReturnType<typeof studioTestCommands>['send'], qid: FactId, title: string,
  opts: { prompt?: string; answer?: string; key?: string; extraAsset?: Record<string, unknown> } = {},
) {
  const answer = opts.answer ?? '1';
  const rev = 1 as Revision;
  await send('content.saveQuestion', opts.key ?? qid, {
    id: qid, purpose: 'teaching',
    asset: { ...simpleQuestionAsset(title, opts.prompt), ...questionAssessmentContract(answer), ...opts.extraAsset },
  });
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
