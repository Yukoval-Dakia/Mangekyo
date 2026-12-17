// Exercise a retained draft with its real source revision and authorization.
// The model may only review the public exercise and the synthetic manuscript.
import { openIntake } from '../../runtime/host/core/intake.ts';
import { intakeIdFor } from '../../runtime/host/core/intake-lifecycle.ts';
import { createStudioCommandHooks } from '../../runtime/host/core/command-hooks.ts';
import { stableId, studioHost } from '../../runtime/host/core/identity.ts';
import { openFacultyArtifacts, openFacultyDraftShelf } from '../../runtime/host/research/faculty-artifacts.ts';
import { flashRoute } from './solvers.mjs';

export async function exerciseDraft(db, modules, sample, record) {
  const started = Date.now();
  const [, companion, content, , capture] = modules;
  const host = studioHost(db), intake = openIntake(db, capture, content);
  const title = '观测记录', note = '记录第 3 天，甲树高度 4 米，乙树高度 7 米。';
  const saved = await intake.capture({
    requestId: 'draft-source', title, filename: 'trees.txt', bytes: Buffer.from(note),
    purposePreset: 'save_only', deletionWatermark: (await intake.lifecycle.state()).watermark,
  });
  const granted = await intake.enableLearning(saved.id, {
    expectedRev: 1, expectedMaterialRev: 1, teachingConfirmed: true, unsealConfirmed: true, backgroundResearch: true,
  });
  const source = await host.snapshot(tx => host.readOrNull(tx, 'background-research', intakeIdFor(saved.id), { mode: 'following' }));
  if (!source) throw new Error('原作未授权');
  const id = key => stableId('faculty-shelf-eval', key);
  const text = sample === 'accurate'
    ? '第 3 天，甲树高 4 米，乙树高 7 米。7 米减去 4 米等于 3 米，所以乙树比甲树高 3 米。'
    : '第 3 天，甲树高 7 米，乙树高 4 米，所以甲树比乙树高 3 米。';
  const basis = [{ id: source.ref.id, rev: source.ref.rev, epoch: source.accessEpoch, type: source.type }];
  const page = { title: '两棵树的高度', basis, blocks: [{ id: id('block'), parentId: null, body: { kind: 'text', text } }] };
  const draft = { id: id('page'), input: { id: id('page'), page, clientEditSeq: 1 } };
  const step = { goal: page.title, scopeKey: draft.id, cruiseKey: id('job'), targetKind: 'textbook_page', budgetUsd: 0.5 };
  const ctx = { runId: id('run'), signal: AbortSignal.timeout(240000) };
  const faculty = openFacultyArtifacts(db, content, companion, createStudioCommandHooks(), async () => true);
  const shelf = openFacultyDraftShelf(db);
  const retained = await faculty.retainChildDraft(step, draft, ctx);
  const initial = await shelf.read(retained);
  const send = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith(flashRoute.baseUrl + '/') && typeof init?.body === 'string') {
      const body = JSON.parse(init.body);
      requests.push({ model: body.model, original: init.body.includes(note), draft: init.body.includes(text) });
    }
    return send(url, init);
  };
  try {
    const review = await faculty.reviewChildArtifact(step, draft, ctx);
    const reviewed = await shelf.read(retained);
    const published = review.verdict === 'pass' && await faculty.publishChildArtifact(step, draft, ctx);
    const pageFact = await host.snapshot(tx => host.readOrNull(tx, 'storage', draft.id, { mode: 'following' }));
    const listing = await shelf.list();
    const { rows } = await db.query(`SELECT state,
      jsonb_path_query_first(result, '$.**.reportedModel') #>> '{}' AS model,
      jsonb_path_query_first(result, '$.**.inputTokens') AS inputs,
      jsonb_path_query_first(result, '$.**.outputTokens') AS outputs
      FROM effects WHERE label='faculty-blind-review-v1'`);
    const before = requests.length;
    await intake.setResearch(saved.id, { expectedRev: granted.revision, enabled: false });
    const removed = await shelf.list();
    const closed = await shelf.read(retained).then(() => false, e => e.status === 404);
    const retry = await faculty.childExecutor({ ...step, retainedDraftId: retained }, { ...ctx, runId: id('new-run') });
    const decision = sample === 'accurate' ? {
      released: review.verdict === 'pass' && published.wroteFactRefs?.length === 1 && !listing.drafts.length &&
        pageFact?.type === 'content.textbookPage' && pageFact.value.blocks[0].body.text === text,
    } : {
      blocked: !pageFact && review.verdict === 'rework' && review.findings.some(f =>
        f.severity === 'blocker' && f.evidenceQuote && text.includes(f.evidenceQuote)),
      cause: initial.status !== reviewed.status && listing.drafts.some(d => d.id === retained && d.status === reviewed.status),
    };
    const checks = {
      ...decision, sources: review.sourcesCovered === true,
      served: rows.length === 1 && rows[0].state === 'done' && rows[0].model === flashRoute.model,
      requested: before > 0 && requests.every(r => r.model === flashRoute.model && r.original && r.draft),
      // The public shelf always returns the original page. Only the
      // quarantined preview projection additionally supplies an excerpt.
      preserved: initial.page.blocks[0].body.text === text && reviewed.page.blocks[0].body.text === text,
      ...('excerpt' in reviewed ? {
        preview: typeof reviewed.excerpt === 'string' && reviewed.excerpt.includes(text.slice(0, 15)),
      } : {}),
      revoked: !removed.drafts.length && closed && !retry.draft && requests.length === before,
    };
    record({ lane: 'faculty', id: sample, checks, requests, effects: rows, initial: initial.status,
      published: Boolean(pageFact), retained: listing.drafts.find(d => d.id === retained)?.status,
      categories: review.findings.map(f => f.category), projection: 'excerpt' in reviewed ? 'preview' : 'page',
      modelCalls: before, ms: Date.now() - started,
      pass: Object.values(checks).every(v => v === true) });
  } finally { globalThis.fetch = send; }
}
