import {
  commandId, createAuthorizedFactReader, factId, listFactIds, readAvailable,
  type CommandHooks, type Db, type DurableJobManager, type FactSnapshot, type Json, type ReadTransaction,
} from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { facultyBlindRehearsalSkill, type BlindRehearsalVerdict } from '../../executors/teaching/skills/faculty-blind-rehearsal-skill.ts';
import { runBackgroundSkill } from '../../executors/teaching/authoring-shared.ts';
import { authorTextbookWithModel } from '../../executors/teaching/skills/textbook-author-skill.ts';
import { buildAuthoredTextbookCommands } from '../../modules/content/textbook-authoring.ts';
import { standingDirective, standingDirectiveType } from '../../modules/companion/standing-directive.ts';
import { blackboardEntry, blackboardEntryType, recordBlackboardCommand } from '../../modules/companion/research-blackboard.ts';
import { parseTextbookPage } from '../../modules/content/asset.ts';
import { createExternalSourceGuard, type ExternalSourceRecipient } from '../host-core/context.ts';
import { clientRequest, endpointDigest, requestError, runAuthorizedModelRoute, runConfirmedEndpointEffect } from '../host-core/endpoint-kit.ts';
import { stableId, studioHost, ulidExact } from '../host-core/identity.ts';
import { authoringWitnesses } from '../host-core/record-flow.ts';
import { readPlaybookRecall } from '../knowledge/playbook-recall.ts';
import { resolveSource } from '../knowledge/source-read.ts';
import { facultyModelBudget } from './faculty-model-budget.ts';
import { scanForegroundActive } from './research-maintenance.ts';
import type { FacultyChildExecutor, FacultyChildStepInput, FacultyPublishPort } from './faculty-orchestrator.ts';

const purpose = 'background-research';
const rawSourceTypes = ['activity.organizerNote', 'activity.textMaterial', 'capture.source'];
const draftLimit = 24_000;
const empty = (summary: string) => ({ summary, wroteFactRefs: [] });

export type FacultyDraft = {
  readonly id: string;
  readonly input: Record<string, Json>;
};
type RunContext = { readonly runId: string; readonly signal: AbortSignal };
type ReviewContext = {
  readonly antiPatterns: readonly { readonly id: string; readonly summary: string }[];
  readonly localRubricOverlays: readonly { readonly id: string; readonly disciplineId: string; readonly rule: string }[];
  readonly facts: readonly FactSnapshot[];
};
export type FacultyReviewPort = (step: FacultyChildStepInput, draft: FacultyDraft, ctx: RunContext) => Promise<BlindRehearsalVerdict>;

async function openDraftBasis(tx: ReadTransaction, draft: FacultyDraft, maySend: ExternalSourceRecipient) {
    const read = createAuthorizedFactReader(tx, purpose, maySend);
    const basis = parseTextbookPage(draft.input.page).basis ?? [];
    if (!basis.length) throw requestError(409, '缺少可核对的原作。', 'basis_stale');
    const opened = await Promise.all(basis.map(async witness => {
      const fact = await read.fact(witness.id, { mode: 'following' });
      if (fact.type !== witness.type || fact.ref.rev !== witness.rev || fact.accessEpoch !== witness.epoch)
        throw requestError(409, '教研依据已变更。', 'basis_stale');
      return fact;
    }));
    return opened;
  }

export async function readFacultyDraft(db: Db, id: string) {
  const host = studioHost(db);
  const guard = createExternalSourceGuard(db);
  return host.snapshot(async tx => {
    const fact = await readAvailable(() => host.read(tx, purpose).fact(factId(id), { mode: 'following' }));
    if (fact?.type !== blackboardEntryType) return undefined;
    const entry = blackboardEntry(fact.value);
    if (!entry.draft) return undefined;
    const draft = { id: entry.draft.pageId, input: entry.draft.input };
    const basis = await readAvailable(() => openDraftBasis(tx, draft, () => true));
    if (!basis?.length) return undefined;
    for (const source of basis) await guard.checkFact(tx, source, purpose, 'learner');
    const published = await readAvailable(() => host.read(tx, 'storage').fact(factId(draft.id), { mode: 'following' }));
    return published ? undefined : { draft, page: parseTextbookPage(draft.input.page), status: '已有草稿，待复查' };
  });
}

export function openFacultyDraftShelf(db: Db, jobs?: DurableJobManager) {
  const host = studioHost(db);
  async function read(id: string) {
    const found = await readFacultyDraft(db, id);
    if (!found) throw requestError(404, '没有可复查的草稿。');
    return found;
  }
  return {
    async list() {
      const ids = await host.snapshot(async tx => {
        const { rows } = await tx.query<{ id: string }>(
          `SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
           WHERE f.learner_id=$1 AND f.type=$2 AND f.retracted_rev IS NULL AND r.data ? 'draft'
           ORDER BY f.created_tick DESC, f.id LIMIT 40`, [tx.learner, blackboardEntryType]);
        return rows.map(row => row.id);
      });
      const drafts = [];
      for (const id of ids) {
        const found = await readAvailable(() => readFacultyDraft(db, id));
        if (found) drafts.push({ id, title: found.page.title, status: found.status, retryUrl: `/api/research/faculty-drafts/${id}/retry` });
      }
      return { drafts };
    },
    async read(id: string) {
      const found = await read(id);
      return { id, page: found.page, status: found.status, retryUrl: `/api/research/faculty-drafts/${id}/retry` };
    },
    async retry(id: string, input: Record<string, unknown>) {
      if (!jobs) throw requestError(503, '后台复查暂不可用。');
      const found = await read(id);
      return jobs.start('faculty_child', {
        requestId: stableId('faculty-retry-draft', id, clientRequest(input.requestId)),
        retainedDraftId: id, goal: found.page.title, scopeKey: found.draft.id,
        cruiseKey: id, targetKind: 'textbook_page', budgetUsd: 0.5,
      });
    },
  };
}

export function openFacultyArtifacts(
  db: Db, content: LoadedModule, companion: LoadedModule, hooks: CommandHooks, enabled: (tx: ReadTransaction) => Promise<boolean>,
) {
  const host = studioHost(db);
  const guard = createExternalSourceGuard(db);
  const checkActive = async (tx: ReadTransaction, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!await enabled(tx)) throw requestError(409, '后台教研当前不可用。', 'research_disabled');
    if (await scanForegroundActive(tx)) throw requestError(409, '正在为前台学习让路。', 'yielded_to_foreground');
  };
  const readBasis = async (tx: ReadTransaction, basis: readonly FactSnapshot[], recipient: ExternalSourceRecipient) => {
    const read = createAuthorizedFactReader(tx, purpose, recipient);
    for (const fact of basis) {
      const live = await read.fact(fact.ref.id, { mode: 'following' });
      if (live.ref.rev !== fact.ref.rev || live.accessEpoch !== fact.accessEpoch)
        throw requestError(409, '教研依据已变更。', 'basis_stale');
    }
  };
  async function mandateForStep(tx: ReadTransaction, step: FacultyChildStepInput, recipient: ExternalSourceRecipient) {
    if (!step.mandateId) return undefined;
    const fact = await createAuthorizedFactReader(tx, purpose, recipient).fact(factId(step.mandateId), { mode: 'following' });
    if (fact.type !== standingDirectiveType || fact.ref.rev !== step.mandateRev || standingDirective(fact.value).status !== 'active')
      throw requestError(409, '嘱托已变更。', 'basis_stale');
    return fact;
  }
  const unavailable = () => requestError(502, '模型未给出确定回执。', 'effect_outcome_unknown');

  const childExecutor: FacultyChildExecutor = async (step, ctx) => {
    if (step.retainedDraftId) {
      const found = await readFacultyDraft(db, step.retainedDraftId);
      return found ? { ...empty(found.page.title), draft: found.draft } : empty('草稿已发布或依据已变更。');
    }
    if (!step.targetArtifactId && step.targetKind === undefined)
      return empty('任务缺少可审阅的教材目标。');
    if (step.targetArtifactId && !ulidExact.test(step.targetArtifactId)) return empty('教材目标无效。');
    const budget = facultyModelBudget(step.budgetUsd / 2);
    const mode = step.targetKind === 'cheatsheet' ? 'cheatsheet' : 'full';
    return runAuthorizedModelRoute('authoring', async (route, audit) => {
      const { snapshots, snippets, mandate } = await host.snapshot(async tx => {
        await checkActive(tx, ctx.signal);
        const mandate = await mandateForStep(tx, step, route.maySend);
        const snapshots = new Map<string, FactSnapshot>();
        const ids = await listFactIds(tx, { types: rawSourceTypes, purpose, order: 'created_desc', limit: 8 });
        const access = { recipient: 'workspace' as const, purpose, maySend: route.maySend };
        const snippets = [];
        for (const id of [...new Set([...(step.targetArtifactId ? [step.targetArtifactId] : []), ...ids])]) {
          const opened = new Map<string, FactSnapshot>();
          const source = await readAvailable(() => resolveSource(tx, id, {
            ...access, track: fact => opened.set(fact.ref.id, fact),
          }, 'following'));
          if (!source || typeof source.content !== 'string' || !source.content.trim()) {
            if (id === step.targetArtifactId) return { snapshots, snippets: [], mandate };
            continue;
          }
          for (const [key, fact] of opened) snapshots.set(key, fact);
          snippets.push({ id: source.id, rev: source.rev, title: source.title, excerpt: source.content.slice(0, 1200) });
          if (snippets.length === 3) break;
        }
        return { snapshots, snippets, mandate };
      });
      if (!snippets.length || !snapshots.size) return { result: empty('没有足够的已授权原作。') };
      const witnesses = authoringWitnesses(snapshots, snapshots.keys());
      if (mandate) snapshots.set(mandate.ref.id, mandate);
      const basis = [...snapshots.values()];
      const authorize = async () => {
        await route.authorize?.();
        await host.snapshot(async tx => { await checkActive(tx, ctx.signal); await readBasis(tx, basis, route.maySend); });
      };
      const authored = await runConfirmedEndpointEffect(db, {
        scope: 'faculty-draft-v1', requestId: stableId(ctx.runId, route.provider.activeProviderId, route.workspaceRevision),
        facts: snapshots, signal: ctx.signal, purpose, maySend: route.maySend, sourceGuard: guard, authorize, missing: unavailable,
        input: { witnesses: endpointDigest(witnesses as unknown as Json) },
      }, async requestId => {
        const output = await authorTextbookWithModel({
          mode, topic: step.goal.slice(0, 240), hasSufficientBasis: true, sourceSnippets: snippets,
          witnessFactIds: snippets.map(source => source.id),
        }, { provider: route.provider, requestId, signal: ctx.signal, transport: budget(route.provider.activeProviderId, authorize) });
        return { ...output, servedModelAudit: audit(output.usage.reportedModel) };
      });
      const { summary, commands: [page, ...edges] } = await buildAuthoredTextbookCommands({
        requestId: stableId(ctx.runId), draft: authored.draft, purpose: 'storage',
        context: { topic: step.goal.slice(0, 240), witnesses },
      });
      if (!page) return { result: empty('模型没有生成可审阅稿件。') };
      const draft = { id: summary.id, input: { ...page.input, authoredEdges: edges.map(edge => edge.input) } as unknown as Record<string, Json> };
      return { result: { ...empty(authored.draft.title), draft }, ...(authored.usage.reportedModel ? { servedModel: authored.usage.reportedModel } : {}) };
    }, { signal: ctx.signal });
  };

  async function openReviewContext(tx: ReadTransaction, recipient: ExternalSourceRecipient): Promise<ReviewContext> {
    const ids = await listFactIds(tx, { types: ['learner.playbook', 'content.localRubricOverlay'], purpose, order: 'changed_desc', limit: 48 });
    const read = createAuthorizedFactReader(tx, purpose, recipient);
    const facts: FactSnapshot[] = [];
    const antiPatterns: ReviewContext['antiPatterns'][number][] = [];
    const localRubricOverlays: ReviewContext['localRubricOverlays'][number][] = [];
    for (const id of ids) {
      const fact = await readAvailable(() => read.fact(id, { mode: 'following' }));
      if (!fact || !fact.value || typeof fact.value !== 'object' || Array.isArray(fact.value)) continue;
      const value = fact.value as Record<string, unknown>;
      if (fact.type === 'learner.playbook' && antiPatterns.length < 24) {
        const recall = await readPlaybookRecall(fact, Date.now(), ref =>
          readAvailable(() => read.fact(ref.id, { mode: 'following' })), tx);
        if (!recall?.antiPattern || !recall.verified) continue;
        antiPatterns.push({ id, summary: [recall.title, ...(recall.counters.length ? recall.counters : recall.steps)].join('；').slice(0, 400) });
        facts.push(...recall.basis);
      } else if (fact.type === 'content.localRubricOverlay' && typeof value.disciplineId === 'string' && typeof value.rule === 'string' && localRubricOverlays.length < 24) {
        localRubricOverlays.push({ id, disciplineId: value.disciplineId, rule: value.rule.slice(0, 600) });
      } else continue;
      facts.push(fact);
    }
    return { facts, antiPatterns, localRubricOverlays };
  }

  const reviewChildArtifact: FacultyReviewPort = async (step, draft, ctx) => {
    const page = parseTextbookPage(draft.input.page);
    const text = JSON.stringify(page.blocks);
    if (text.length > draftLimit) return { verdict: 'rework', findings: [], summary: '稿件超过盲审上限，请缩短。' };
    const budget = facultyModelBudget(step.retainedDraftId ? step.budgetUsd : step.budgetUsd / 2);
    return runAuthorizedModelRoute('assessment', async (route, audit) => {
      const { basis, context, sources, mandate } = await host.snapshot(async tx => {
        await checkActive(tx, ctx.signal);
        const basis = await openDraftBasis(tx, draft, route.maySend);
        const known = new Map(basis.map(fact => [fact.ref.id, fact]));
        const sources = [];
        for (const fact of basis) {
          const source = await readAvailable(() => resolveSource(tx, fact.ref.id, {
            recipient: 'workspace', purpose, maySend: route.maySend, track: item => known.set(item.ref.id, item),
          }, 'following'));
          if (source && typeof source.content === 'string' && source.content.trim()) {
            sources.push({ id: source.id, title: source.title, excerpt: source.content.slice(0, 1_200) });
          }
        }
        return { basis: [...known.values()], context: await openReviewContext(tx, route.maySend), sources,
          mandate: await mandateForStep(tx, step, route.maySend) };
      });
      if (!sources.length) throw requestError(409, '盲审缺少可核对的原作。', 'basis_stale');
      const facts = new Map([...basis, ...context.facts, ...(mandate ? [mandate] : [])].map(fact => [fact.ref.id, fact]));
      const authorize = async () => {
        await route.authorize?.();
        await host.snapshot(async tx => { await checkActive(tx, ctx.signal); await readBasis(tx, [...facts.values()], route.maySend); });
      };
      const reviewed = await runConfirmedEndpointEffect(db, {
        scope: 'faculty-blind-review-v1', requestId: stableId(ctx.runId, route.provider.activeProviderId, route.workspaceRevision),
        facts, signal: ctx.signal, purpose, maySend: route.maySend, sourceGuard: guard, authorize, missing: unavailable,
        input: { draft: endpointDigest(draft.input), witnesses: endpointDigest(authoringWitnesses(facts, facts.keys()) as unknown as Json) },
      }, async requestId => {
        const output = await runBackgroundSkill(facultyBlindRehearsalSkill, {
          targetArtifactId: draft.id, targetKind: step.targetKind ?? 'textbook_page', artifactTitle: page.title, artifactBody: text,
          sources, antiPatterns: context.antiPatterns, localRubricOverlays: context.localRubricOverlays,
        }, { provider: route.provider, requestId, signal: ctx.signal, transport: budget(route.provider.activeProviderId, authorize) });
        return { ...output, servedModelAudit: audit(output.usage.reportedModel) };
      });
      return { result: reviewed.output, ...(reviewed.usage.reportedModel ? { servedModel: reviewed.usage.reportedModel } : {}) };
    }, { signal: ctx.signal });
  };

  const publishChildArtifact: FacultyPublishPort = (step, draft, ctx) => host.lockedTx(async tx => {
    await checkActive(tx, ctx.signal);
    await mandateForStep(tx, step, () => true);
    const basis = await openDraftBasis(tx, draft, () => true);
    for (const fact of basis) await guard.checkFact(tx, fact, purpose, 'learner');
    ctx.signal.throwIfAborted();
    const receipt = await host.boundHandler([content], hooks, tx)({
      actor: 'companion', purpose, type: 'content.createTextbookPage',
      id: commandId(stableId('faculty-publish', draft.id)), input: draft.input,
    });
    return { wroteFactRefs: receipt.wrote.filter(ref => ref.id === factId(draft.id)).map(ref => ({ ...ref, type: 'content.textbookPage' })) };
  });

  const retainChildDraft = async (step: FacultyChildStepInput, draft: FacultyDraft, ctx: RunContext) => {
    if (step.retainedDraftId) return step.retainedDraftId;
    const id = stableId('faculty-draft', draft.id);
    return host.lockedTx(async tx => {
      await checkActive(tx, ctx.signal);
      const basis = await openDraftBasis(tx, draft, () => true);
      for (const fact of basis) await guard.checkFact(tx, fact, purpose, 'learner');
      const receipt = await host.boundHandler([companion], hooks, tx)({
        actor: 'companion', purpose, type: recordBlackboardCommand, id: commandId(stableId('retain', draft.id)),
        input: { action: 'append', id, entry: {
          kind: 'question', summary: '已有草稿，待复查', draft: {pageId: draft.id, input: draft.input},
          refs: basis.map(fact => ({ id: fact.ref.id, rev: fact.ref.rev })),
          ownerRunId: ctx.runId, entryVersion: 1,
        } },
      });
      if (receipt.state !== 'done') throw requestError(409, '草稿尚未保存。', 'basis_stale');
      return id;
    });
  };
  return { childExecutor, reviewChildArtifact, publishChildArtifact, retainChildDraft };
}
