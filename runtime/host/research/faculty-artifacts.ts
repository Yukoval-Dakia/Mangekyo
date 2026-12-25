import { agentSources, schedule_agent_job, backgroundBlock, checkAgentSources, quietReason } from './schedule-agent-job.ts';
import type { FacultySpendReservation } from '../core/faculty-model-budget.ts';
import { lintTextbookBlocksPedagogy } from '@mangekyo/presentation-runtime/pedagogy-linter';
import { runBackgroundSkill } from '@mangekyo/teaching/authoring-shared';
import {
  facultyBlindRehearsalSkill, type BlindRehearsalVerdict,
} from '@mangekyo/teaching/skills/faculty-blind-rehearsal-skill';
import {
  researchRepresentationWithModel, type RepresentationResearchPlan,
} from '@mangekyo/teaching/skills/faculty-representation-research-skill';
import {
  authorBook, createHostTextbookEvidenceAuthority, enrichAuthoringContextRevs, prepareBook, publishBook,
} from '../knowledge/textbook-publishing.ts';
import { withActivityProgressPulse } from '@mangekyo/temporal';
import {
  commandId, deletionWatermark, factId, listFactIds, listFactsStatus, readAvailable, snapshotFactReaders,
  type CommandHooks, type Db, type DurableJobManager, type FactSnapshot, type Json, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { blackboardEntry, blackboardEntryType, recordBlackboardCommand } from '@mangekyo/module-companion/views/research-blackboard';
import type { LoadedModule } from '@mangekyo/kernel/host-api';
import { parseTextbookPage } from '@mangekyo/module-content/views/asset-contract';
import type { ExternalSourceRecipient } from '../core/context.ts';
import { createStudioExternalSourceGuard } from '../core/external-source-host.ts';
import { clientRequest, endpointDigest, requestError, runAuthorizedModelRoute } from '../core/endpoint-kit.ts';
import { stableId, studioHost, ulidExact } from '../core/identity.ts';
import { authoringWitnesses, loadFlowDirectorySnapshot } from '../core/record-flow.ts';
import { collectCraftPlaybookSignals } from '../knowledge/learner-context.ts';
import {
  readActiveMandate, type FacultyChildExecutor, type FacultyChildStepInput, type FacultyPublishPort,
} from './faculty-orchestrator.ts';
import {
  livingMineTasks, saveLiveOverlays, scanStickyFactIds,
} from './research-maintenance.ts';
import { facultyModelBudget, isRecord, listLiveFacts, openTrackedSource, runBudgetedFacultyEffect } from './research-shared.ts';
import { openOfferingArtifacts } from './offering-artifacts.ts';

const purpose = 'background-research';
const rawSourceTypes = ['activity.organizerNote', 'activity.textMaterial', 'capture.source'];
const empty = (summary: string) => ({ summary, wroteFactRefs: [] });
const draftUrl = (id: string) => `/api/research/faculty-drafts/${id}/retry`;

export type FacultyDraft = {
  readonly id: string; readonly input: Record<string, Json>;
  readonly representationPlan?: Readonly<{ cognitiveBottleneck: string; visualInteractiveDesign: string }>;
};
type RunContext = {
  readonly runId: string; readonly signal: AbortSignal; readonly sources?: FacultyChildStepInput['sources'];
};
export type FacultyReviewPort = (step: FacultyChildStepInput, draft: FacultyDraft, ctx: RunContext) => Promise<BlindRehearsalVerdict>;

async function openDraftBasis(tx: ReadTransaction, page: ReturnType<typeof parseTextbookPage>, maySend: ExternalSourceRecipient) {
  const basis = page.basis ?? [];
  if (!basis.length) throw requestError(409, '缺少可核对的原作。', 'basis_stale');
  const read = snapshotFactReaders(tx)(purpose, maySend);
  await read.preloadFollowing(basis.map(w => w.id));
  return Promise.all(basis.map(async w => {
    const fact = await read.fact(w.id, { mode: 'following' });
    if (fact.type !== w.type || fact.ref.rev !== w.rev || fact.accessEpoch !== w.epoch)
      throw requestError(409, '教研依据已变更。', 'basis_stale');
    return fact;
  }));
}

async function checkLearnerDraftBasis(tx: ReadTransaction, guard: ReturnType<typeof createStudioExternalSourceGuard>, draft: FacultyDraft) {
  const page = parseTextbookPage(draft.input.page);
  const basis = await openDraftBasis(tx, page, () => true);
  for (const fact of basis) await guard.checkFact(tx, fact, purpose, 'learner');
  return { page, basis };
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
  const guard = createStudioExternalSourceGuard(db);
  return host.snapshot(async tx => {
    const fact = await host.readOrNull(tx, purpose, factId(id), { mode: 'following' });
    const entry = fact?.type === blackboardEntryType ? blackboardEntry(fact.value) : undefined;
    if (!entry?.draft) return undefined;
    const draft = { id: entry.draft.pageId, input: entry.draft.input };
    const checked = await readAvailable(() => checkLearnerDraftBasis(tx, guard, draft));
    if (!checked) return undefined;
    const published = await host.readOrNull(tx, 'storage', factId(draft.id), { mode: 'following' });
    return published ? undefined : { draft, page: checked.page, status: '已有草稿，待复查' };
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
      return schedule_agent_job.enqueue(jobs, 'faculty_child', {
        requestId: stableId('faculty-retry-draft', id, clientRequest(input.requestId)), retainedDraftId: id,
        goal: found.page.title, scopeKey: found.draft.id, cruiseKey: id, targetKind: 'textbook_page', budgetUsd: 0.5,
      });
    },
  };
}

export function openFacultyArtifacts(
  db: Db, content: LoadedModule, companion: LoadedModule, hooks: CommandHooks, enabled: (tx: ReadTransaction) => Promise<boolean>,
  reserveSpend?: FacultySpendReservation,
) {
  const host = studioHost(db);
  const guard = createStudioExternalSourceGuard(db);
  const unavailable = () => requestError(502, '模型未给出确定回执。', 'effect_outcome_unknown');
  const checkActive = async (tx: ReadTransaction, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!(await enabled(tx))) throw requestError(409, '后台教研当前不可用。', 'research_disabled');
    if (await backgroundBlock(tx)) throw requestError(409, '正在为前台学习让路。', 'yielded_to_foreground');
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
    sourceGuard: guard, missing: unavailable, input, checkActive: async tx => {
      await checkActive(tx, ctx.signal);
      if (ctx.sources) await checkAgentSources(tx, ctx.sources);
    },
  }, invoke);
  const runPulsed = <T>(
    task: Parameters<typeof runAuthorizedModelRoute>[0], signal: AbortSignal,
    fn: Parameters<typeof runAuthorizedModelRoute<T>>[1],
  ) => withActivityProgressPulse(() => runAuthorizedModelRoute(task, fn, { signal }), { signal });

  async function buildDraftResult(
    runId: string, draft: Parameters<typeof prepareBook>[0]['draft'],
    context: Parameters<typeof prepareBook>[0]['context'], reportedModel: string | undefined,
    representationPlan?: RepresentationResearchPlan,
  ) {
    const { summary, input: draftInput } = await prepareBook({
      requestId: stableId(runId), draft, purpose: 'storage', context: { ...context, learner: host.learner },
    });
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
      if (step.sources) await checkAgentSources(tx, step.sources);
      await mandateForStep(tx, step, () => true);
      const { page, basis } = await checkLearnerDraftBasis(tx, guard, draft);
      if (step.livingMineKind === 'emergency_card') {
        const sticky = await scanStickyFactIds(tx);
        if (basis.some(fact => sticky.has(fact.ref.id))) throw requestError(409, '已锁定的笔记无法自动改写。', 'basis_stale');
      }
      const lint = lintTextbookBlocksPedagogy(page.blocks);
      if (!lint.ok) throw requestError(409, '教材交互图解未通过检查。');
      ctx.signal.throwIfAborted();
      const receipt = await publishBook(
        host.boundHandler([content], hooks, tx), purpose, commandId(stableId('faculty-publish', draft.id)),
        { ...draft.input, page: { ...page, blocks: lint.blocks } } as Json,
      );
      return {
        wroteFactRefs: receipt.wrote.filter(ref => ref.id === factId(draft.id)).map(ref => ({ ...ref, type: 'content.textbookPage' })),
      };
    });

  const retainChildDraft = async (step: FacultyChildStepInput, draft: FacultyDraft, ctx: RunContext) => {
    if (step.retainedDraftId) return step.retainedDraftId;
    const id = stableId('faculty-draft', draft.id);
    return host.lockedTx(async tx => {
      await checkActive(tx, ctx.signal);
      if (step.sources) await checkAgentSources(tx, step.sources);
      const { basis } = await checkLearnerDraftBasis(tx, guard, draft);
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
    const budget = schedule_agent_job.budget(db, step.zeroCostOnly ? 0 : step.budgetUsd / 2, reserveSpend);
    if (step.targetKind === 'living_mine') {
      return runPulsed('authoring', ctx.signal, async (route, audit) => {
        const { snapshots, card, overlay } = await host.snapshot(async tx => {
          await checkActive(tx, ctx.signal);
          const [{ snapshots }, stickyIds] = await Promise.all([
            loadFlowDirectorySnapshot(tx, {
              purpose, maySend: route.maySend, directory: 'livingMine',
            }),
            scanStickyFactIds(tx),
          ]);
          return { snapshots, ...await livingMineTasks(tx, snapshots, purpose, stickyIds, 'child') };
        });
        if (step.livingMineKind === 'reinterpretation' || (!card && !step.livingMineKind)) {
          if (!overlay || step.scopeKey !== `living_mine:${overlay.input.pattern}`)
            return { result: empty('缺少可回溯再解读的历史作答证据。') };
          const res = await runArtifactEffect(
            'faculty-living-mine-reinterp-v1', ctx, budget, route, audit, snapshots, overlay.input,
            (requestId, transport, signal) => overlay.run({ provider: route.provider, requestId, signal, transport }),
          );
          const refs = await host.lockedTx(async tx => {
            await checkActive(tx, ctx.signal);
            await checkAgentSources(tx, [...agentSources(snapshots.values()), ...step.sources ?? []]);
            const proposals = res.proposals.filter(p => snapshots.get(p.attemptId)?.purpose.includes('teaching'));
            const saved = await saveLiveOverlays(tx, host.boundHandler([companion], hooks, tx), proposals, overlay.key, Date.now());
            return saved.map(row => row.ref);
          });
          return {
            result: { summary: `回溯再解读：${overlay.evidence.pattern.label}（${refs.length} 条活外衣）`, wroteFactRefs: refs },
            ...(res.usage.reportedModel ? { servedModel: res.usage.reportedModel } : {}),
          };
        }
        if (!card || step.scopeKey !== `living_mine:${card.input.candidate}`) return { result: empty('缺少可压缩急救卡的笔记证据。') };
        const witnesses = authoringWitnesses(snapshots, card.ids);
        if (!witnesses.length) return { result: empty('缺少可核对的急救卡依据。') };
        const compressed = await runArtifactEffect(
          'faculty-living-mine-card-v1', ctx, budget, route, audit, snapshots, card.input,
          (requestId, transport, signal) => card.run({ provider: route.provider, requestId, signal, transport }),
        );
        return buildDraftResult(
          card.key, compressed.draft, { ...card.context, witnesses },
          compressed.usage.reportedModel,
        );
      });
    }
    return runPulsed('authoring', ctx.signal, async (route, audit) => {
      const { snapshots, snippets, mandate, craftPlaybooks, watermark } = await host.snapshot(async tx => {
        await checkActive(tx, ctx.signal);
        const mandate = await mandateForStep(tx, step, route.maySend);
        const snapshots = new Map<string, FactSnapshot>();
        const ids = await listFactIds(tx, { types: rawSourceTypes, purpose, order: 'created_desc', limit: 8 });
        const ordered = [...new Set([...(step.targetArtifactId ? [step.targetArtifactId] : []), ...ids])];
        const [snippets, craft, watermark] = await Promise.all([
          collectSourceSnippets(tx, ordered, route.maySend, snapshots, {
            ...(step.targetArtifactId ? { requiredId: step.targetArtifactId } : {}), limit: 3,
          }),
          collectCraftPlaybookSignals(tx, purpose, route.maySend),
          deletionWatermark(tx),
        ]);
        for (const f of craft.facts) snapshots.set(f.ref.id, f);
        return { snapshots, mandate, snippets, craftPlaybooks: craft.playbooks, watermark };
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
          (requestId, transport, signal) => researchRepresentationWithModel({
            topic, mode, sourceTitles: snippets.map(s => s.title), craftPlaybooks,
          }, { provider: route.provider, requestId, signal, transport }),
        );
        representationPlan = researched.plan;
      } catch (err) {
        if (ctx.signal.aborted || quietReason(err)) throw err;
      }
      const authority = createHostTextbookEvidenceAuthority({
        db, learner: host.learner, purpose, maySend: route.maySend,
        expectedDeletionWatermark: watermark, snapshots,
        authorize: async () => {
          await route.authorize?.();
          await host.snapshot(async tx => {
            await checkActive(tx, ctx.signal);
            if (step.sources) await checkAgentSources(tx, step.sources);
          });
        },
        signal: ctx.signal,
      });
      const authored = await runArtifactEffect(
        'faculty-draft-v1', ctx, budget, route, audit, snapshots,
        { witnesses: endpointDigest(witnesses as unknown as Json) },
        (requestId, transport, signal) => authorBook(enrichAuthoringContextRevs({
          mode, topic, hasSufficientBasis: true, sourceSnippets: snippets, witnessFactIds: snippets.map(s => s.id),
          ...(craftPlaybooks.length ? { craftPlaybooks } : {}),
          ...(representationPlan ? { representationPlan } : {}),
        }, snapshots), { provider: route.provider, requestId, signal, transport, authority }),
      );
      return buildDraftResult(
        ctx.runId, authored.draft, { topic, witnesses },
        authored.usage.reportedModel, representationPlan,
      );
    });
  };

  async function openReviewContext(tx: ReadTransaction, recipient: ExternalSourceRecipient) {
    const read = snapshotFactReaders(tx)(purpose, recipient);
    const [craft, overlayIds] = await Promise.all([
      collectCraftPlaybookSignals(tx, purpose, recipient),
      listFactIds(tx, { types: ['content.localRubricOverlay'], purpose, order: 'changed_desc', limit: 24 }),
    ]);
    const facts: FactSnapshot[] = [...craft.facts];
    const antiPatterns = craft.playbooks.filter(p => p.polarity === 'anti_pattern' && p.verified).slice(0, 24).map(p => ({
      id: p.id, summary: [p.title, ...(p.counterexamples?.length ? p.counterexamples : p.actionHow)].join('；').slice(0, 400),
    }));
    const localRubricOverlays: { readonly id: string; readonly disciplineId: string; readonly rule: string }[] = [];
    await read.preloadFollowing(overlayIds);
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
    const lint = lintTextbookBlocksPedagogy(page.blocks);
    if (!lint.ok) {
      return {
        verdict: 'rework', summary: '请先修正教材中的交互图解。',
        findings: lint.errors.map(detail => ({ severity: 'blocker', category: 'presentation_clarity', detail })),
      };
    }
    const text = JSON.stringify(lint.blocks);
    if (text.length > 24_000) return { verdict: 'rework', findings: [], summary: '稿件超过盲审上限，请缩短。' };
    const budget = schedule_agent_job.budget(
      db,
      step.zeroCostOnly ? 0 : step.retainedDraftId ? step.budgetUsd : step.budgetUsd / 2, reserveSpend,
    );
    return runPulsed('assessment', ctx.signal, async (route, audit) => {
      const { facts, context, sources, targetRev } = await host.snapshot(async tx => {
        await checkActive(tx, ctx.signal);
        const basis = await openDraftBasis(tx, page, route.maySend);
        const facts = new Map<string, FactSnapshot>(basis.map(f => [f.ref.id, f]));
        const sources = (await collectSourceSnippets(tx, basis.map(f => f.ref.id), route.maySend, facts))
          .map(({ id, title, excerpt }) => ({ id, title, excerpt }));
        const context = await openReviewContext(tx, route.maySend);
        for (const fact of context.facts) facts.set(fact.ref.id, fact);
        const mandate = await mandateForStep(tx, step, route.maySend);
        if (mandate) facts.set(mandate.ref.id, mandate);
        const existing = await listFactsStatus(tx, [draft.id]);
        const currentRev = existing[0]?.currentRev ?? 0;
        const expectedRev = typeof draft.input.expectedRev === 'number' &&
          Number.isSafeInteger(draft.input.expectedRev) && draft.input.expectedRev > 0
          ? draft.input.expectedRev : undefined;
        return { facts, context, sources, targetRev: (expectedRev ?? currentRev) + 1 };
      });
      if (!sources.length) throw requestError(409, '盲审缺少可核对的原作。', 'basis_stale');
      const reviewed = await runArtifactEffect(
        'faculty-blind-review-v1', ctx, budget, route, audit, facts,
        {
          runId: ctx.runId,
          targetArtifactId: draft.id,
          targetRev,
          draft: endpointDigest({ ...draft.input, page: { ...page, blocks: lint.blocks } } as Json),
          witnesses: endpointDigest(authoringWitnesses(facts, facts.keys()) as unknown as Json),
        },
        async (requestId, transport, signal) => {
          const res = await runBackgroundSkill(facultyBlindRehearsalSkill, {
            targetArtifactId: draft.id,
            targetKind: step.targetKind === 'cheatsheet' || step.targetKind === 'living_mine'
              ? 'cheatsheet' : 'textbook_page',
            artifactTitle: page.title, artifactBody: text, sources,
            antiPatterns: context.antiPatterns, localRubricOverlays: context.localRubricOverlays,
            ...(draft.representationPlan ? { representationPlan: draft.representationPlan } : {}),
          }, { provider: route.provider, requestId, signal, transport });
          return {
            ...res, targetArtifactId: draft.id, targetRev, ranAtMs: Date.now(), runId: ctx.runId,
          };
        },
      );
      return { result: reviewed.output, ...(reviewed.usage.reportedModel ? { servedModel: reviewed.usage.reportedModel } : {}) };
    });
  };

  const offeringArtifacts = openOfferingArtifacts(db);
  return { childExecutor, reviewChildArtifact, publishChildArtifact, retainChildDraft, offeringArtifacts };
}
