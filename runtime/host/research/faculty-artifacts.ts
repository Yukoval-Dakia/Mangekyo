import { runBackgroundSkill } from '../../../executors/teaching/authoring-shared.ts';
import {
  facultyBlindRehearsalSkill, type BlindRehearsalVerdict,
} from '../../../executors/teaching/skills/faculty-blind-rehearsal-skill.ts';
import {
  researchRepresentationWithModel, type RepresentationResearchPlan,
} from '../../../executors/teaching/skills/faculty-representation-research-skill.ts';
import { compressChapterEmergencyCard, runRetroactiveReinterpretation } from '../../../executors/teaching/skills/living-mine-skill.ts';
import { authorTextbookWithModel } from '../../../executors/teaching/skills/textbook-author-skill.ts';
import { withActivityProgressPulse } from '../../../executors/temporal/src/index.ts';
import {
  commandId, createAuthorizedFactReader, factId, listFactIds, readAvailable,
  type CommandHooks, type Db, type DurableJobManager, type FactSnapshot, type Json, type ReadTransaction,
} from '../../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { blackboardEntry, blackboardEntryType, recordBlackboardCommand } from '../../../modules/companion/research-blackboard.ts';
import { parseTextbookPage } from '../../../modules/content/views/asset-contract.ts';
import { buildAuthoredTextbookCommands } from '../../../modules/content/textbook-authoring.ts';
import { createExternalSourceGuard, type ExternalSourceRecipient } from '../core/context.ts';
import { clientRequest, endpointDigest, requestError, runAuthorizedModelRoute } from '../core/endpoint-kit.ts';
import { stableId, studioHost, ulidExact } from '../core/identity.ts';
import { authoringWitnesses, loadAuthorizedRecordFlowSnapshot } from '../core/record-flow.ts';
import { collectCraftPlaybookSignals } from '../knowledge/learner-context.ts';
import {
  readActiveMandate, type FacultyChildExecutor, type FacultyChildStepInput, type FacultyPublishPort,
} from './faculty-orchestrator.ts';
import {
  compressionCandidateAllowed, gatherCompressionCandidates, gatherReinterpretationEvidence, scanForegroundActive, scanStickyFactIds,
} from './research-maintenance.ts';
import { facultyModelBudget, isRecord, listLiveFacts, openTrackedSource, runBudgetedFacultyEffect } from './research-shared.ts';

const purpose = 'background-research';
const rawSourceTypes = ['activity.organizerNote', 'activity.textMaterial', 'capture.source'];
const empty = (summary: string) => ({ summary, wroteFactRefs: [] });
const draftUrl = (id: string) => `/api/research/faculty-drafts/${id}/retry`;

export type FacultyDraft = {
  readonly id: string; readonly input: Record<string, Json>;
  readonly representationPlan?: Readonly<{ cognitiveBottleneck: string; visualInteractiveDesign: string }>;
};
type RunContext = { readonly runId: string; readonly signal: AbortSignal };
export type FacultyReviewPort = (step: FacultyChildStepInput, draft: FacultyDraft, ctx: RunContext) => Promise<BlindRehearsalVerdict>;

async function openDraftBasis(tx: ReadTransaction, draft: FacultyDraft, maySend: ExternalSourceRecipient) {
  const read = createAuthorizedFactReader(tx, purpose, maySend);
  const basis = parseTextbookPage(draft.input.page).basis ?? [];
  if (!basis.length) throw requestError(409, '缺少可核对的原作。', 'basis_stale');
  return Promise.all(basis.map(async w => {
    const fact = await read.fact(w.id, { mode: 'following' });
    if (fact.type !== w.type || fact.ref.rev !== w.rev || fact.accessEpoch !== w.epoch)
      throw requestError(409, '教研依据已变更。', 'basis_stale');
    return fact;
  }));
}

async function checkLearnerDraftBasis(tx: ReadTransaction, guard: ReturnType<typeof createExternalSourceGuard>, draft: FacultyDraft) {
  const basis = await openDraftBasis(tx, draft, () => true);
  for (const fact of basis) await guard.checkFact(tx, fact, purpose, 'learner');
  return basis;
}

async function collectSourceSnippets(
  tx: ReadTransaction, ids: readonly string[], maySend: ExternalSourceRecipient,
  snapshots: Map<string, FactSnapshot>, opts?: { requiredId?: string; limit?: number },
) {
  const snippets: { id: string; rev: number; title: string; excerpt: string }[] = [];
  for (const id of ids) {
    const opened = new Map<string, FactSnapshot>();
    const source = await openTrackedSource(tx, id, purpose, maySend, f => opened.set(f.ref.id, f));
    if (!source || typeof source.content !== 'string' || !source.content.trim()) {
      if (opts?.requiredId && id === opts.requiredId) return [];
      continue;
    }
    for (const [k, f] of opened) snapshots.set(k, f);
    snippets.push({ id: source.id, rev: source.rev, title: source.title, excerpt: source.content.slice(0, 1_200) });
    if (opts?.limit && snippets.length >= opts.limit) break;
  }
  return snippets;
}

export async function readFacultyDraft(db: Db, id: string) {
  const host = studioHost(db);
  const guard = createExternalSourceGuard(db);
  return host.snapshot(async tx => {
    const fact = await readAvailable(() => host.read(tx, purpose).fact(factId(id), { mode: 'following' }));
    const entry = fact?.type === blackboardEntryType ? blackboardEntry(fact.value) : undefined;
    if (!entry?.draft) return undefined;
    const draft = { id: entry.draft.pageId, input: entry.draft.input };
    if (!(await readAvailable(() => checkLearnerDraftBasis(tx, guard, draft)))?.length) return undefined;
    const published = await readAvailable(() => host.read(tx, 'storage').fact(factId(draft.id), { mode: 'following' }));
    return published ? undefined : { draft, page: parseTextbookPage(draft.input.page), status: '已有草稿，待复查' };
  });
}

export function openFacultyDraftShelf(db: Db, jobs?: DurableJobManager) {
  const host = studioHost(db);
  const read = async (id: string) => {
    const found = await readFacultyDraft(db, id);
    if (!found) throw requestError(404, '没有可复查的草稿。');
    return found;
  };
  return {
    async list() {
      const ids = await host.snapshot(async tx =>
        (await listLiveFacts(tx, { types: [blackboardEntryType], order: 'created_desc' }))
          .filter(r => isRecord(r.value) && 'draft' in r.value).slice(0, 40).map(r => r.id),
      );
      const drafts = [];
      for (const id of ids) {
        const found = await readAvailable(() => readFacultyDraft(db, id));
        if (found) drafts.push({ id, title: found.page.title, status: found.status, retryUrl: draftUrl(id) });
      }
      return { drafts };
    },
    read: async (id: string) => {
      const found = await read(id);
      return { id, page: found.page, status: found.status, retryUrl: draftUrl(id) };
    },
    async retry(id: string, input: Record<string, unknown>) {
      if (!jobs) throw requestError(503, '后台复查暂不可用。');
      const found = await read(id);
      return jobs.start('faculty_child', {
        requestId: stableId('faculty-retry-draft', id, clientRequest(input.requestId)), retainedDraftId: id,
        goal: found.page.title, scopeKey: found.draft.id, cruiseKey: id, targetKind: 'textbook_page', budgetUsd: 0.5,
      });
    },
  };
}

export function openFacultyArtifacts(
  db: Db, content: LoadedModule, companion: LoadedModule, hooks: CommandHooks, enabled: (tx: ReadTransaction) => Promise<boolean>,
) {
  const host = studioHost(db);
  const guard = createExternalSourceGuard(db);
  const unavailable = () => requestError(502, '模型未给出确定回执。', 'effect_outcome_unknown');
  const checkActive = async (tx: ReadTransaction, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!(await enabled(tx))) throw requestError(409, '后台教研当前不可用。', 'research_disabled');
    if (await scanForegroundActive(tx)) throw requestError(409, '正在为前台学习让路。', 'yielded_to_foreground');
  };
  const mandateForStep = async (tx: ReadTransaction, step: FacultyChildStepInput, recipient: ExternalSourceRecipient) => {
    if (!step.mandateId) return undefined;
    const fact = await readActiveMandate(tx, purpose, step.mandateId, step.mandateRev, recipient);
    if (!fact) throw requestError(409, '嘱托已变更。', 'basis_stale');
    return fact;
  };
  const runArtifactEffect = <T extends { readonly usage: { readonly reportedModel?: string } }>(
    scope: string, ctx: RunContext, budget: ReturnType<typeof facultyModelBudget>,
    route: Parameters<typeof runBudgetedFacultyEffect>[1]['route'], audit: Parameters<typeof runBudgetedFacultyEffect>[1]['audit'],
    facts: ReadonlyMap<string, FactSnapshot>, input: Json, invoke: Parameters<typeof runBudgetedFacultyEffect<T>>[2],
  ) => runBudgetedFacultyEffect(db, {
    scope, key: ctx.runId, facts, signal: ctx.signal, purpose, budget, route, audit,
    sourceGuard: guard, missing: unavailable, input, checkActive: tx => checkActive(tx, ctx.signal),
  }, invoke);
  const runPulsed = <T>(
    task: Parameters<typeof runAuthorizedModelRoute>[0], signal: AbortSignal,
    fn: Parameters<typeof runAuthorizedModelRoute<T>>[1],
  ) => withActivityProgressPulse(() => runAuthorizedModelRoute(task, fn, { signal }), { signal });

  async function buildDraftResult(
    runId: string, draft: Parameters<typeof buildAuthoredTextbookCommands>[0]['draft'],
    context: Parameters<typeof buildAuthoredTextbookCommands>[0]['context'], reportedModel: string | undefined, emptyMsg: string,
    representationPlan?: RepresentationResearchPlan,
  ) {
    const { summary, commands: [page, ...edges] } = await buildAuthoredTextbookCommands({
      requestId: stableId(runId), draft, purpose: 'storage', context,
    });
    if (!page) return { result: empty(emptyMsg) };
    const draftInput = { ...page.input, authoredEdges: edges.map(e => e.input) } as unknown as Record<string, Json>;
    const planSummary = representationPlan
      ? { cognitiveBottleneck: representationPlan.cognitiveBottleneck, visualInteractiveDesign: representationPlan.visualInteractiveDesign }
      : undefined;
    return {
      result: { ...empty(draft.title), draft: { id: summary.id, input: draftInput, ...(planSummary ? { representationPlan: planSummary } : {}) } },
      ...(reportedModel ? { servedModel: reportedModel } : {}),
    };
  }

  const publishChildArtifact: FacultyPublishPort = (step, draft, ctx) =>
    host.lockedTx(async tx => {
      await checkActive(tx, ctx.signal);
      await mandateForStep(tx, step, () => true);
      await checkLearnerDraftBasis(tx, guard, draft);
      ctx.signal.throwIfAborted();
      const receipt = await host.boundHandler([content], hooks, tx)({
        actor: 'companion', purpose, type: 'content.createTextbookPage',
        id: commandId(stableId('faculty-publish', draft.id)), input: draft.input,
      });
      return {
        wroteFactRefs: receipt.wrote.filter(ref => ref.id === factId(draft.id)).map(ref => ({ ...ref, type: 'content.textbookPage' })),
      };
    });

  const retainChildDraft = async (step: FacultyChildStepInput, draft: FacultyDraft, ctx: RunContext) => {
    if (step.retainedDraftId) return step.retainedDraftId;
    const id = stableId('faculty-draft', draft.id);
    return host.lockedTx(async tx => {
      await checkActive(tx, ctx.signal);
      const basis = await checkLearnerDraftBasis(tx, guard, draft);
      const receipt = await host.boundHandler([companion], hooks, tx)({
        actor: 'companion', purpose, type: recordBlackboardCommand, id: commandId(stableId('retain', draft.id)),
        input: {
          action: 'append', id,
          entry: {
            kind: 'question', summary: '已有草稿，待复查', draft: { pageId: draft.id, input: draft.input },
            refs: basis.map(f => ({ id: f.ref.id, rev: f.ref.rev })), ownerRunId: ctx.runId, entryVersion: 1,
          },
        },
      });
      if (receipt.state !== 'done') throw requestError(409, '草稿尚未保存。', 'basis_stale');
      return id;
    });
  };

  const childExecutor: FacultyChildExecutor = async (step, ctx) => {
    if (step.retainedDraftId) {
      const found = await readFacultyDraft(db, step.retainedDraftId);
      return found ? { ...empty(found.page.title), draft: found.draft } : empty('草稿已发布或依据已变更。');
    }
    if (!step.targetArtifactId && step.targetKind === undefined) return empty('任务缺少可审阅的教材目标。');
    if (step.targetArtifactId && !ulidExact.test(step.targetArtifactId)) return empty('教材目标无效。');
    const budget = facultyModelBudget(step.zeroCostOnly ? 0 : step.budgetUsd / 2);
    if (step.targetKind === 'living_mine') {
      return runPulsed('authoring', ctx.signal, async (route, audit) => {
        const { snapshots, candidate, evidence } = await host.snapshot(async tx => {
          await checkActive(tx, ctx.signal);
          const [flow, stickyIds] = await Promise.all([
            loadAuthorizedRecordFlowSnapshot(tx, { purpose, maySend: route.maySend }), scanStickyFactIds(tx),
          ]);
          const lite = new Map(
            [...flow.snapshots.entries()].map(([k, s]) => [k, { ref: s.ref, type: s.type, value: s.value, purpose: s.purpose }]),
          );
          return {
            snapshots: flow.snapshots,
            candidate: gatherCompressionCandidates(lite, purpose, stickyIds).find(compressionCandidateAllowed),
            evidence: gatherReinterpretationEvidence(lite, purpose, stickyIds),
          };
        });
        if (step.livingMineKind === 'reinterpretation' || (!candidate && evidence)) {
          if (!evidence) return { result: empty('缺少可回溯再解读的历史作答证据。') };
          const res = await runArtifactEffect(
            'faculty-living-mine-reinterp-v1', ctx, budget, route, audit, snapshots, { pattern: evidence.pattern.id },
            (requestId, transport) =>
              runRetroactiveReinterpretation(evidence, { provider: route.provider, requestId, signal: ctx.signal, transport }),
          );
          const valid = res.proposals.filter(
            p => p.targetLayer === 'live_overlay' && p.mutatesFrozenAttempt === false && p.preservesSticky === true,
          );
          const refs = valid.map(p => snapshots.get(p.attemptId)?.ref).filter((r): r is FactSnapshot['ref'] => Boolean(r))
            .map(r => ({ id: r.id, rev: r.rev, type: 'activity.workbookAttempt' }));
          return {
            result: { summary: `回溯再解读：${evidence.pattern.label}（${valid.length} 条活外衣）`, wroteFactRefs: refs },
            ...(res.usage.reportedModel ? { servedModel: res.usage.reportedModel } : {}),
          };
        }
        if (!candidate) return { result: empty('缺少可压缩急救卡的笔记证据。') };
        const witnesses = authoringWitnesses(snapshots, [...candidate.noteIds, candidate.targetId]);
        if (!witnesses.length) return { result: empty('缺少可核对的急救卡依据。') };
        const compressed = await runArtifactEffect(
          'faculty-living-mine-card-v1', ctx, budget, route, audit, snapshots, { candidate: candidate.candidateKey },
          (requestId, transport) =>
            compressChapterEmergencyCard(candidate, { provider: route.provider, requestId, signal: ctx.signal, transport }),
        );
        return buildDraftResult(
          ctx.runId, compressed.draft, { hasSufficientBasis: true, topic: candidate.targetTitle, witnesses },
          compressed.usage.reportedModel, '急救卡压缩未生成可审阅稿件。',
        );
      });
    }
    return runPulsed('authoring', ctx.signal, async (route, audit) => {
      const { snapshots, snippets, mandate, craftPlaybooks } = await host.snapshot(async tx => {
        await checkActive(tx, ctx.signal);
        const mandate = await mandateForStep(tx, step, route.maySend);
        const snapshots = new Map<string, FactSnapshot>();
        const ids = await listFactIds(tx, { types: rawSourceTypes, purpose, order: 'created_desc', limit: 8 });
        const ordered = [...new Set([...(step.targetArtifactId ? [step.targetArtifactId] : []), ...ids])];
        const [snippets, craft] = await Promise.all([
          collectSourceSnippets(tx, ordered, route.maySend, snapshots, {
            ...(step.targetArtifactId ? { requiredId: step.targetArtifactId } : {}), limit: 3,
          }),
          collectCraftPlaybookSignals(tx, purpose, route.maySend),
        ]);
        for (const f of craft.facts) snapshots.set(f.ref.id, f);
        return { snapshots, mandate, snippets, craftPlaybooks: craft.playbooks };
      });
      if (!snippets.length || !snapshots.size) return { result: empty('没有足够的已授权原作。') };
      const witnesses = authoringWitnesses(snapshots, snapshots.keys());
      if (mandate) snapshots.set(mandate.ref.id, mandate);
      const mode = step.targetKind === 'cheatsheet' ? 'cheatsheet' : 'full';
      const topic = step.goal.slice(0, 240);
      const researchDigest = endpointDigest({ topic, mode, witnesses: witnesses as unknown as Json });
      let representationPlan: RepresentationResearchPlan | undefined;
      try {
        const researched = await runArtifactEffect(
          'faculty-representation-research-v1', ctx, budget, route, audit, snapshots, { researchDigest },
          (requestId, transport) => researchRepresentationWithModel({
            topic, mode, sourceTitles: snippets.map(s => s.title), craftPlaybooks,
          }, { provider: route.provider, requestId, signal: ctx.signal, transport }),
        );
        representationPlan = researched.plan;
      } catch (err) {
        if (ctx.signal.aborted) throw err;
      }
      const authored = await runArtifactEffect(
        'faculty-draft-v1', ctx, budget, route, audit, snapshots, { witnesses: endpointDigest(witnesses as unknown as Json) },
        (requestId, transport) => authorTextbookWithModel({
          mode, topic, hasSufficientBasis: true, sourceSnippets: snippets, witnessFactIds: snippets.map(s => s.id),
          ...(craftPlaybooks.length ? { craftPlaybooks } : {}), ...(representationPlan ? { representationPlan } : {}),
        }, { provider: route.provider, requestId, signal: ctx.signal, transport }),
      );
      return buildDraftResult(
        ctx.runId, authored.draft, { topic, witnesses },
        authored.usage.reportedModel, '模型没有生成可审阅稿件。', representationPlan,
      );
    });
  };

  async function openReviewContext(tx: ReadTransaction, recipient: ExternalSourceRecipient) {
    const read = createAuthorizedFactReader(tx, purpose, recipient);
    const [craft, overlayIds] = await Promise.all([
      collectCraftPlaybookSignals(tx, purpose, recipient),
      listFactIds(tx, { types: ['content.localRubricOverlay'], purpose, order: 'changed_desc', limit: 24 }),
    ]);
    const facts: FactSnapshot[] = [...craft.facts];
    const antiPatterns = craft.playbooks.filter(p => p.polarity === 'anti_pattern' && p.verified).slice(0, 24).map(p => ({
      id: p.id, summary: [p.title, ...(p.counterexamples?.length ? p.counterexamples : p.actionHow)].join('；').slice(0, 400),
    }));
    const localRubricOverlays: { readonly id: string; readonly disciplineId: string; readonly rule: string }[] = [];
    for (const id of overlayIds) {
      const fact = await readAvailable(() => read.fact(id, { mode: 'following' }));
      if (!fact || !isRecord(fact.value) || typeof fact.value.disciplineId !== 'string' || typeof fact.value.rule !== 'string') continue;
      localRubricOverlays.push({ id, disciplineId: fact.value.disciplineId, rule: fact.value.rule.slice(0, 600) });
      facts.push(fact);
    }
    return { facts, antiPatterns, localRubricOverlays };
  }

  const reviewChildArtifact: FacultyReviewPort = async (step, draft, ctx) => {
    const page = parseTextbookPage(draft.input.page);
    const text = JSON.stringify(page.blocks);
    if (text.length > 24_000) return { verdict: 'rework', findings: [], summary: '稿件超过盲审上限，请缩短。' };
    const budget = facultyModelBudget(step.zeroCostOnly ? 0 : step.retainedDraftId ? step.budgetUsd : step.budgetUsd / 2);
    return runPulsed('assessment', ctx.signal, async (route, audit) => {
      const { basis, context, sources, mandate } = await host.snapshot(async tx => {
        await checkActive(tx, ctx.signal);
        const basis = await openDraftBasis(tx, draft, route.maySend);
        const known = new Map<string, FactSnapshot>(basis.map(f => [f.ref.id, f]));
        const sources = (await collectSourceSnippets(tx, basis.map(f => f.ref.id), route.maySend, known))
          .map(({ id, title, excerpt }) => ({ id, title, excerpt }));
        return {
          basis: [...known.values()], context: await openReviewContext(tx, route.maySend),
          sources, mandate: await mandateForStep(tx, step, route.maySend),
        };
      });
      if (!sources.length) throw requestError(409, '盲审缺少可核对的原作。', 'basis_stale');
      const facts = new Map([...basis, ...context.facts, ...(mandate ? [mandate] : [])].map(f => [f.ref.id, f]));
      const reviewed = await runArtifactEffect(
        'faculty-blind-review-v1', ctx, budget, route, audit, facts,
        { draft: endpointDigest(draft.input), witnesses: endpointDigest(authoringWitnesses(facts, facts.keys()) as unknown as Json) },
        (requestId, transport) => runBackgroundSkill(facultyBlindRehearsalSkill, {
          targetArtifactId: draft.id,
          targetKind: step.targetKind === 'cheatsheet' || step.targetKind === 'living_mine' ? 'cheatsheet' : 'textbook_page',
          artifactTitle: page.title, artifactBody: text, sources,
          antiPatterns: context.antiPatterns, localRubricOverlays: context.localRubricOverlays,
          ...(draft.representationPlan ? { representationPlan: draft.representationPlan } : {}),
        }, { provider: route.provider, requestId, signal: ctx.signal, transport }),
      );
      return { result: reviewed.output, ...(reviewed.usage.reportedModel ? { servedModel: reviewed.usage.reportedModel } : {}) };
    });
  };

  return { childExecutor, reviewChildArtifact, publishChildArtifact, retainChildDraft };
}
