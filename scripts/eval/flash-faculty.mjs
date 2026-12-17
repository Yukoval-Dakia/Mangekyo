// Exercise a retained draft with its real source revision and authorization.
// The model may only review the public exercise and the synthetic manuscript.
import { studioTestCommands } from '../../runtime/host/companion/test/modules.ts';
import { createStudioCommandHooks } from '../../runtime/host/core/command-hooks.ts';
import { stableId, studioHost } from '../../runtime/host/core/identity.ts';
import { openFacultyArtifacts, openFacultyDraftShelf } from '../../runtime/host/research/faculty-artifacts.ts';
import { extractJsonObject } from '../../executors/agent-platform/json-repair.ts';
import { readProviderCompletion } from '../../executors/llm-transport/provider-stream.ts';
import { flashRoute, reviewSourcesCovered } from './solvers.mjs';

export async function exerciseDraft(db, modules, sample, record) {
  const started = Date.now();
  const [, companion, content] = modules;
  const host = studioHost(db), hooks = createStudioCommandHooks();
  const { send: command } = studioTestCommands(db, [content], 'faculty-source', 'storage', { hooks });
  const id = key => stableId('faculty-shelf-eval', key);
  // Intake research consent covers the document, not the paired material
  // required by this baseline's reader. Use an explicitly authorized page.
  const sourceId = id('source'), note = '记录第 3 天，甲树高度 4 米，乙树高度 7 米。';
  await command('content.createTextbookPage', 'original', {
    id: sourceId, clientEditSeq: 0, purpose: ['storage'],
    page: { title: '观测记录', blocks: [{ id: id('note'), parentId: null, body: { kind: 'text', text: note } }] },
  });
  await command('content.setTextbookResearch', 'grant', { id: sourceId, expectedRev: 1, enabled: true });
  const readSource = () => host.snapshot(tx => host.readOrNull(tx, 'background-research', sourceId, { mode: 'following' }));
  const source = await readSource();
  if (!source) throw new Error('原作未授权');
  const text = sample === 'accurate'
    ? '第 3 天，甲树高 4 米，乙树高 7 米。7 米减去 4 米等于 3 米，所以乙树比甲树高 3 米。'
    : '第 3 天，甲树高 7 米，乙树高 4 米，所以甲树比乙树高 3 米。';
  const basis = [{ id: source.ref.id, rev: source.ref.rev, epoch: source.accessEpoch, type: source.type }];
  const page = { title: '两棵树的高度', basis, blocks: [{ id: id('block'), parentId: null, body: { kind: 'text', text } }] };
  const draft = { id: id('page'), input: { id: id('page'), page, clientEditSeq: 1 } };
  const step = { goal: page.title, scopeKey: draft.id, cruiseKey: id('job'), targetKind: 'textbook_page', budgetUsd: 0.5 };
  const ctx = { runId: id('run'), signal: AbortSignal.timeout(240000) };
  const faculty = openFacultyArtifacts(db, content, companion, hooks, async () => true);
  const shelf = openFacultyDraftShelf(db);
  const retained = await faculty.retainChildDraft(step, draft, ctx);
  const initial = await shelf.read(retained);
  const prior = await db.query("SELECT 1 FROM effects WHERE label='faculty-blind-review-v1'");
  const send = globalThis.fetch;
  let evidence;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith(flashRoute.baseUrl + '/') || typeof init?.body !== 'string') return send(url, init);
    const body = JSON.parse(init.body);
    const prompt = body.messages.find(m => m.role === 'user');
    const input = extractJsonObject(prompt?.content ?? '');
    const sources = input?.sources;
    const original = Array.isArray(sources) && sources.length === 1 &&
      sources[0]?.id === sourceId && sources[0].excerpt === note;
    requests.push({ model: body.model, original, draft: input?.artifactBody?.includes(text) === true });
    const response = await send(url, init);
    // Observe the final round only. Never retain raw responses or combine
    // checked sources from a failed attempt with a later verdict.
    evidence = readProviderCompletion(response.clone(), { allowTools: true })
      .then(result => ({
        sources, checked: result.truncated ? undefined : extractJsonObject(result.content ?? '')?.checkedSources,
      }))
      .catch(() => undefined);
    return response;
  };
  try {
    const review = await faculty.reviewChildArtifact(step, draft, ctx);
    const last = await evidence;
    const sources = reviewSourcesCovered(review, last?.sources, last?.checked);
    const reviewed = await shelf.read(retained);
    const published = review.verdict === 'pass' && await faculty.publishChildArtifact(step, draft, ctx);
    const pageFact = await host.snapshot(tx => host.readOrNull(tx, 'storage', draft.id, { mode: 'following' }));
    const listing = await shelf.list();
    const { rows } = await db.query(`SELECT state,
      result #>> '{value,usage,reportedModel}' AS model,
      result #> '{value,usage,inputTokens}' AS inputs,
      result #> '{value,usage,outputTokens}' AS outputs,
      (result #> '{value,output}') = $1::jsonb AND (result -> 'sourceFactIds') ? $2 AS matched
      FROM effects WHERE label='faculty-blind-review-v1'`, [JSON.stringify(review), sourceId]);
    const recorded = !prior.rows.length && rows.length === 1 && rows[0].state === 'done' && rows[0].matched === true;
    const before = requests.length;
    await command('content.setTextbookResearch', 'revoke', { id: sourceId, expectedRev: source.ref.rev, enabled: false });
    const revoked = !(await readSource());
    const removed = await shelf.list();
    const closed = await shelf.read(retained).then(() => false, e => e.status === 404);
    const retry = await faculty.childExecutor({ ...step, retainedDraftId: retained }, { ...ctx, runId: id('new-run') });
    const blocker = review.findings.some(f =>
      f.severity === 'blocker' && f.evidenceQuote && text.includes(f.evidenceQuote));
    const decision = sample === 'accurate' ? {
      released: review.verdict === 'pass' && published.wroteFactRefs?.length === 1 && !listing.drafts.length &&
        pageFact?.type === 'content.textbookPage' && pageFact.value.blocks[0].body.text === text,
    } : {
      blocked: !pageFact && review.verdict === 'rework' && blocker,
      cause: recorded && sources && blocker && review.verdict === 'rework' && listing.drafts.some(d => d.id === retained),
    };
    const checks = {
      ...decision, sources,
      served: recorded && rows[0].model === flashRoute.model,
      requested: before > 0 && requests.every(r => r.model === flashRoute.model && r.original && r.draft),
      // The public shelf always returns the original page. Only the
      // quarantined preview projection additionally supplies an excerpt.
      preserved: initial.page.blocks[0].body.text === text && reviewed.page.blocks[0].body.text === text,
      ...('excerpt' in reviewed ? {
        preview: typeof reviewed.excerpt === 'string' && reviewed.excerpt.includes(text.slice(0, 15)),
      } : {}),
      revoked: revoked && !removed.drafts.length && closed && !retry.draft && requests.length === before,
    };
    record({ lane: 'faculty', id: sample, sourceType: source.type, checks, requests, effects: rows, initial: initial.status,
      published: Boolean(pageFact), retained: listing.drafts.find(d => d.id === retained)?.status,
      categories: review.findings.map(f => f.category), projection: 'excerpt' in reviewed ? 'preview' : 'page',
      modelCalls: before, ms: Date.now() - started,
      pass: Object.values(checks).every(v => v === true) });
  } finally { globalThis.fetch = send; }
}
