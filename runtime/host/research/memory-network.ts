import { commandUndoToken, undoLearnerCommand } from '../core/decisions.ts';
import {
  commandId, factId, mapKernelError, readRecordedCommand,
  type CommandReceipt, type Db, type DbTransaction, type ExternalSourceCheck, type Json, type ReadContext, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { knowledgeEntityKinds } from '@mangekyo/module-content/views/knowledge-entity';
import { readGoal } from '@mangekyo/module-activity/views/learning-overview';
import { isInt32Revision, isNonEmptyString, isStorable, isUlid } from '@mangekyo/module-activity/views/validation';
import { claimType } from '@mangekyo/module-companion/views/claim';
import {
  assembleKeypointBrief, remediatedCaption, softKeypointsFromSignals,
  type KeypointBrief, type KeypointCandidate, type NetworkSignal, type OmissionCause,
} from '@mangekyo/module-companion/views/memory-keypoints';
import cognitiveRebuttal from '@mangekyo/module-learner/facts/cognitive-rebuttal';
import { declareCognitiveRebuttalCommand } from '@mangekyo/module-learner/views/cognitive-rebuttal-values';
import {
  declarePreferenceCommand, learnerPreferenceType, retractPreferenceCommand, revisePreferenceCommand, setPreferencePurposesCommand,
} from '@mangekyo/module-learner/views/understanding';
import {
  describeBasisFact, projectLearnerModelFlowSignals, recordFlowStudyMarks, type FlowGraphSnapshot,
} from '@mangekyo/module-learner/views/record-flow';
import { recoveryRhythmCaption } from '@mangekyo/module-learner/views/recovery-rhythm';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { endpointCommand, endpointRequestId, openStudioEndpointHost, requestError } from '../core/endpoint-kit.ts';
import { externalSourceReadScope } from '../core/external-source-host.ts';
import { parseRequest, stableId, studioModule } from '../core/identity.ts';
import { checkDogEarTarget, parseDogEarScope } from '../knowledge/textbook-dog-ears.ts';
import { readProcessTraces, resolveProcessTrace } from '../knowledge/process-trace.ts';
import { hardKeypoint, type HardMemoryInput } from '../knowledge/context-regions.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import type { OverviewReader } from '../knowledge/misconception-read.ts';
import type { RecoveryRhythms } from '../knowledge/recovery-rhythm.ts';
import { enqueueFacultyFactWakes } from './faculty-wake.ts';
import { readMemoryChangeCounts } from './research-reads.ts';
import { resolveThreadHoldTarget, type MemoryOverviewResponse } from './memory-overview.ts';

export type MemoryNetworkView = Awaited<ReturnType<typeof readMemoryNetwork>>;

const STATUS_TEXT = {
  fragile: '近期独立作答仍出错，需要巩固。',
  shaky: '有过进展但不稳定，容易误判。',
  steady: '近期独立作答稳定。',
  unknown: '还缺少独立作答证据。',
} as const;
const preferenceCommands = {
  declare: declarePreferenceCommand,
  revise: revisePreferenceCommand,
  retract: retractPreferenceCommand,
  purposes: setPreferencePurposesCommand,
};
type PreferenceAction = keyof typeof preferenceCommands;

function validateMemoryPreference(action: Exclude<PreferenceAction, 'purposes'>, input: Record<string, unknown>) {
  const { text, expectedRev } = input;
  if (input.action !== undefined && input.action !== action) throw requestError(400, '偏好操作无效。');
  if (action !== 'retract') {
    if (!isNonEmptyString(text) || !isStorable(text)) throw requestError(400, '请输入有效的学习偏好。');
    if (text.length > 600) throw requestError(400, '偏好文字超出长度限制。');
  }
  if (action !== 'declare' && !isInt32Revision(expectedRev)) throw requestError(400, '偏好版本无效，请刷新后再试。');
}

function rethrowPreferenceError(error: unknown): never {
  const changed = () => requestError(409, '这条偏好已变更或无法修改，请刷新后再试。');
  throw mapKernelError(error, {
    revision_conflict: changed, denied: changed, not_found: changed, retracted: changed,
    purpose_write_denied: changed, duplicate_command: changed, already_exists: changed,
  });
}

export function buildKeypointBrief(input: {
  readonly hard: readonly HardMemoryInput[];
  readonly extraSoft?: readonly KeypointCandidate[];
  readonly signals: readonly NetworkSignal[];
  readonly scopeLinkIds: readonly string[];
  readonly held: ReadonlySet<string>;
  readonly revisionFor?: (id: string) => number | undefined;
  readonly dropped?: readonly { cause: OmissionCause; count: number }[];
  readonly byteBudget?: number;
}): KeypointBrief {
  const { candidates: softCandidates, graph } = softKeypointsFromSignals(
    input.signals,
    input.scopeLinkIds,
    input.revisionFor ?? (() => undefined),
  );
  return assembleKeypointBrief({
    candidates: [...input.hard.map(hardKeypoint), ...(input.extraSoft ?? []), ...softCandidates],
    held: input.held,
    ...(input.dropped ? { dropped: input.dropped } : {}),
    graph,
    ...(input.byteBudget ? { byteBudget: input.byteBudget } : {}),
  });
}

async function readMemoryNetwork({
  tx,
  snap,
  mastery,
  weaknessConceptIds,
  overview,
  recoveryRhythms,
  readStorage, mayReadForTeaching,
}: {
  tx: ReadTransaction;
  snap: FlowGraphSnapshot;
  mastery: ReadonlyMap<string, { status: string; independentCount: number }>;
  weaknessConceptIds: readonly string[];
  overview: Pick<MemoryOverviewResponse, 'stickyDirectives' | 'hypotheses' | 'conceptProfiles' | 'categories'>;
  recoveryRhythms: RecoveryRhythms;
  readStorage: OverviewReader;
  mayReadForTeaching: (id: string) => Promise<boolean>;
}) {
  const rawGoal = await readGoal(tx, { callerPurpose: 'storage', maySend: () => true });
  const masteryEntries = [...mastery.entries()];
  const focus = masteryEntries.filter(([, view]) => view.status !== 'unknown').map(([id]) => id);
  const focusIds = [...new Set([...weaknessConceptIds, ...focus, ...recoveryRhythms.keys()])].slice(0, 8);
  const held = await listMemoryHolds(tx);
  // Exclude hidden targets before fallback ranking. Their resume controls do not compete for a signal slot.
  const factsById = new Map(snap.factsById);
  for (const [id, fact] of factsById) {
    if (held.has(id)) factsById.delete(id);
    else if (!mastery.has(id) && (fact.type === 'content.asset' || fact.type === 'activity.workspaceEntry')) {
      const { kind } = describeBasisFact(fact.type, fact.data);
      if (knowledgeEntityKinds.some(entity => entity === kind)) factsById.delete(id);
    }
  }
  const signals = projectLearnerModelFlowSignals(focusIds, { ...snap, factsById }, 6);
  const { rows: [changes] } = await readMemoryChangeCounts(tx, claimType, new Date(Date.now() - 7 * 86_400_000).toISOString());
  const goal = rawGoal.state === 'set'
    ? ((await mayReadForTeaching(rawGoal.witness.id)) ? rawGoal : { ...rawGoal, status: 'unavailable' as const })
    : rawGoal;
  const directiveById = new Map(overview.stickyDirectives.map(item => [item.id, item]));
  const histories = new Map<string, readonly string[] | undefined>(overview.hypotheses.map(item => [item.id, item.history]));
  const allManageable = [
    ...overview.stickyDirectives,
    ...overview.hypotheses.flatMap(item =>
      directiveById.has(item.id) ? [] : [{
        ...item, category: 'hypothesis',
        kind: item.kind === 'misconception' ? ('misconception' as const) : ('hypothesis' as const),
      }],
    ),
  ];
  const heldIds = new Set<string>(allManageable.filter(item => held.has(item.id)).map(item => item.id));
  for (const { conceptId } of overview.conceptProfiles) if (held.has(conceptId)) heldIds.add(conceptId);

  const recallSignals = [];
  const threads = [];
  for (const signal of signals) {
    if (!isUlid(signal.id)) continue;
    const holdTargetId = await resolveThreadHoldTarget(tx, readStorage, snap, held, signal.id, signal.misconceptions[0]?.id);
    if (held.has(holdTargetId)) heldIds.add(holdTargetId);
    else if (signal.witnessFactIds.length && (await Promise.all(signal.witnessFactIds.map(mayReadForTeaching))).every(Boolean))
      recallSignals.push(signal);
    const mStatus = mastery.get(signal.id)?.status;
    const level = mStatus === 'steady' ? 'solid' : mStatus === 'fading' || mStatus === 'fragile' ? 'fragile' : 'unknown';
    const status = (
      level === 'solid' ? 'steady' : level === 'unknown' ? 'unknown'
        : signal.misconceptions.some(i => i.contradictCount > 0) ? 'shaky' : 'fragile'
    ) as keyof typeof STATUS_TEXT;
    const recent = signal.recentAttempts[0];
    type Verdict = 'correct' | 'incorrect' | 'partial' | 'unknown';
    const rhythm = recoveryRhythms.get(signal.id);
    const attempts = rhythm ? rhythm.attempts.map(({ observation, ordinal }) => ({
      ordinal, verdict: observation.outcome, occurredAt: observation.occurredAt,
      ...(observation.itemId && { itemId: observation.itemId }),
      ...(observation.errorStage ? { errorStage: observation.errorStage } : {}),
      ...(observation.href ? { href: observation.href } : {}),
    })) : signal.recentAttempts.slice(0, 4).reverse().map((a, idx) => ({
      ordinal: idx + 1, itemId: a.itemId,
      verdict: (a.verdict === 'correct' || a.verdict === 'incorrect' || a.verdict === 'partial' ? a.verdict : 'unknown') as Verdict,
      occurredAt: a.occurredAt,
      ...(a.errorStage ? { errorStage: a.errorStage } : {}),
      ...(a.href ? { href: a.href } : {}),
    }));
    const misconceptions = signal.misconceptions.map((item, index) => ({
      id: item.id, summary: item.summary, status: item.status,
      supportCount: item.supportCount, contradictCount: item.contradictCount,
      held: held.has(item.id) || (index === 0 && item.id.startsWith('error:') && held.has(holdTargetId)),
      ...(item.evidenceHref ? { href: item.evidenceHref } : {}),
    }));
    const history = misconceptions.flatMap(item => histories.get(item.id) ?? []);
    const statusText = signal.remediated && status !== 'steady' ? remediatedCaption
      : status === 'unknown' && rhythm ? '已有独立作答记录，掌握状态待确认。' : STATUS_TEXT[status];
    threads.push({
      holdTargetId, held: held.has(holdTargetId),
      conceptId: signal.id, title: signal.title, status, statusText, attempts,
      ...(rhythm ? { recoveryRhythm: { ...rhythm.pair, text: recoveryRhythmCaption(rhythm.pair) } } : {}),
      ...(recent?.attemptId && recent.attemptRev
        ? { companionHref: `/companion?record=attempt&id=${recent.attemptId}&rev=${recent.attemptRev}` } : {}),
      ...(history.length ? { history } : {}),
      studyMarks: recordFlowStudyMarks(snap, signal.id),
      misconceptions,
      neighbors: signal.graphNeighbors.slice(0, 4).map(item => ({
        id: item.id, title: item.title, relation: item.relation, direction: item.direction,
        ...(item.href ? { href: item.href } : {}),
      })),
      evidenceHrefs: attempts.flatMap(item => (item.href ? [item.href] : [])).slice(0, 4),
    });
  }

  for (const { conceptId, title } of overview.conceptProfiles) {
    if (!held.has(conceptId)) continue;
    threads.push({
      conceptId, title, holdTargetId: conceptId, held: true, status: 'unknown' as const,
      statusText: '恢复后重新核对可用依据。', attempts: [], misconceptions: [], neighbors: [], evidenceHrefs: [], studyMarks: [],
    });
  }

  const directives = [];
  const hardInputs: HardMemoryInput[] =
    goal.state === 'set' && goal.status === 'active' && goal.text != null && goal.witness
      ? [{ source: 'goal', id: goal.witness.id, rev: goal.witness.rev, text: goal.text }]
      : [];
  const history = [
    ...overview.categories.preference.filter(item => item.origin === 'onboarding'),
    ...overview.categories.refusal.filter(item => item.expired && item.refusal?.reopen_condition.kind === 'at'),
  ];
  for (const item of [...overview.stickyDirectives, ...history]) {
    if (item.category !== 'refusal' && item.category !== 'preference') continue;
    const reopen = item.refusal?.reopen_condition;
    directives.push({
      id: item.id, rev: item.rev, accessEpoch: item.accessEpoch, kind: item.category, text: item.text, held: held.has(item.id),
      origin: item.origin, mayTeach: item.mayTeach, expired: item.expired,
      ...(item.generatedOn && { generatedOn: item.generatedOn }),
      ...(item.feedback && { feedback: item.feedback }),
      ...(reopen?.kind === 'at' && { reopenAt: reopen.at }),
      ...(item.actions.correct ? { correct: item.actions.correct } : {}),
      ...(item.actions.forget ? { forget: item.actions.forget } : {}),
    });
    if (item.mayTeach) {
      hardInputs.push({
        source: item.category, id: item.id, rev: item.rev, text: item.text,
        ...(item.factType === learnerPreferenceType ? { declared: true } : {}),
      });
    }
  }

  const brief = buildKeypointBrief({
    hard: hardInputs, signals: recallSignals, scopeLinkIds: focusIds,
    revisionFor: id => snap.factsById.get(id)?.rev, held, byteBudget: 3200,
  });
  const unknownConcepts = masteryEntries.flatMap(([id, view]) =>
    view.status === 'unknown' ? [{
      conceptId: id,
      title: describeBasisFact('content.asset', snap.factsById.get(id)?.data).title ?? '未命名知识点',
      reason: view.independentCount ? '已有独立作答，现有证据还不足以判断。' : '缺少独立作答证据。',
    }] : [],
  );
  return {
    heldIds: [...heldIds], keypoints: brief.keypoints, keypointOmissions: brief.omissions, graph: brief.graph,
    threads, manageActions: allManageable,
    directives: {
      goal: goal.state === 'set' && goal.text != null && goal.witness ? { text: goal.text, witnessId: goal.witness.id } : null,
      items: directives,
    },
    unknowns: { count: unknownConcepts.length, items: unknownConcepts.slice(0, 12) },
    recentActivity: changes ?? { corrections: 0, forgotten: 0 },
  };
}

export function openMemoryNetwork(db: Db, paperRead?: (tx: ReadTransaction, check: ExternalSourceCheck) => ReadContext) {
  const host = openStudioEndpointHost(db);
  async function preferenceWrite(action: PreferenceAction, input: Record<string, unknown>) {
    const request = endpointRequestId(input);
    const dogEar = action === 'declare' && input.scope !== undefined ? parseDogEarScope(input.scope) : undefined;
    if (dogEar && (input.anthologyEntryId !== undefined || input.teach === true || input.research === true)) {
      throw requestError(400, '折角只能保存为个人阅读偏好。');
    }
    const id = dogEar?.id ?? (action === 'declare' ? factId(stableId('learner-preference', request)) : factId(String(input.id)));
    const key = commandId(stableId('memory-preference-command', action, id, request));
    const trace = input.processTrace !== undefined;
    if (trace && (action !== 'declare' || Object.keys(input).some(k => !['requestId', 'processTrace'].includes(k))))
      throw requestError(400, '避坑锚仅接受过程定位信息。');
    const entryId = action === 'declare' ? input.anthologyEntryId : undefined;
    if (entryId !== undefined && (typeof entryId !== 'string' || !/^anthology:[A-F0-9]{26}$/.test(entryId))) {
      throw requestError(400, '跃迁条目标识无效。');
    }
    const data = { text: input.text ?? null, tags: [], scope: entryId ? { context: entryId } : {} };
    if (action === 'retract' && input.undo_token !== undefined) {
      const token = input.undo_token;
      if (!isUlid(token)) throw requestError(400, '没能确认要撤回的改动，请刷新后重试。');
      const command = await host.snapshot(tx => readRecordedCommand(tx, commandId(token)));
      const wrote = (command?.receipt as CommandReceipt | undefined)?.wrote?.[0];
      if (command?.type !== declarePreferenceCommand || wrote?.id !== id || wrote.rev !== input.expectedRev) {
        throw requestError(409, '这次撤回与所选记录不符，请刷新后重试。');
      }
    }
    const modules = [await studioModule('learner')];
    const hooks = createStudioCommandHooks();
    const resolveTrace = (tx: ReadTransaction, check: ExternalSourceCheck) =>
      resolveProcessTrace(tx, input.processTrace, undefined, undefined, paperRead?.(tx, check));
    const send = async (tx?: DbTransaction, check?: ExternalSourceCheck) => {
      const anchor = trace && tx && check ? await resolveTrace(tx, check) : undefined;
      if (trace && !anchor) throw requestError(409, '过程记录已变更或未授权教学，请检查来源后重试。');
      const recorded = tx ? await readRecordedCommand(tx, key) : undefined;
      if (dogEar && tx && !recorded) await checkDogEarTarget(tx, dogEar.data.scope);
      const previousInput = recorded?.input as { input?: { research?: unknown } } | undefined;
      const replayResearch = recorded?.type === declarePreferenceCommand && previousInput?.input?.research === true;
      const research = input.research === true || replayResearch;
      const body = anchor ? { id, teach: true, research: false, data: anchor.data, processTrace: anchor.ref }
        : dogEar ? { id, teach: false, research: false, data: dogEar.data }
        : action === 'declare' ? { id, teach: true, research, data }
        : action === 'revise' ? { id, expectedRev: input.expectedRev, preserveScope: true, data }
        : action === 'purposes' ? { id, expectedRev: input.expectedRev, teaching: input.teaching === true, research }
        : { id, expectedRev: input.expectedRev };
      return host.boundHandler(modules, hooks, tx)({ id: key, type: preferenceCommands[action], purpose: 'storage', input: body as Json });
    };
    const locked = action === 'declare' && (dogEar || typeof input.research !== 'boolean');
    const receipt = trace
      ? await externalSourceReadScope(db, host.learner).read(resolveTrace, send)
      : locked ? await host.lockedTx(send) : await send();
    const ref = receipt.wrote[0] ?? { id, rev: 0 };
    return entryId || trace || dogEar
      ? { ref, undo_token: receipt.commandId }
      : { ref };
  }
  return {
    readNetwork: readMemoryNetwork,
    conceptTraces: (id?: string) => host.readGuarded(async (tx, check) =>
      (await readProcessTraces(tx, undefined, false, paperRead?.(tx, check)))
        .filter(a => id ? a.conceptIds.includes(factId(id)) : !a.conceptIds.length).map(a => a.summary)),

    mutatePreference: async (action: PreferenceAction, input: Record<string, unknown>) => {
      if (action !== 'purposes' && input.processTrace === undefined) validateMemoryPreference(action, input);
      return preferenceWrite(action, input).catch(rethrowPreferenceError);
    },
    declareCognitiveRebuttal: async (input: Record<string, unknown>) => {
      const request = endpointRequestId(input);
      const data = parseRequest(() => cognitiveRebuttal.schema.parse({
        kind: input.kind, conceptId: input.conceptId, targetSubmissionId: input.targetSubmissionId, note: input.note,
        declaredAt: typeof input.declaredAt === 'string' && input.declaredAt.trim() ? input.declaredAt : new Date().toISOString(),
      }), '纠偏参数无效。');
      const id = factId(stableId('learner-cognitive-rebuttal', request));
      const handle = host.boundHandler(
        [await studioModule('learner')], createStudioCommandHooks({ afterFactsChanged: enqueueFacultyFactWakes }),
      );
      const receipt = await handle(
        endpointCommand('storage', declareCognitiveRebuttalCommand, stableId('cognitive-rebuttal-command', id, request), {
          id, teach: true, research: input.research !== false, data,
        } as Json),
      );
      return {
        status: 'recorded' as const, ref: receipt.wrote[0] ?? { id, rev: 1 },
        commandId: receipt.commandId, undo_token: receipt.commandId, kind: data.kind, conceptId: data.conceptId,
      };
    },
    undoCognitiveRebuttal: async (id: string, input: Record<string, unknown>) => {
      const targetCmd = commandUndoToken(input.undo_token);
      await host.snapshot(async tx => {
        const rec = await readRecordedCommand(tx, targetCmd);
        const wroteId = (rec?.receipt as CommandReceipt | undefined)?.wrote?.[0]?.id;
        if (!rec || rec.type !== declareCognitiveRebuttalCommand || wroteId !== id) {
          throw requestError(404, '这次更正已无法撤回。');
        }
      });
      const receipt = await undoLearnerCommand(db, targetCmd, ['undo-cognitive-rebuttal', id]).catch(err => {
        if (err instanceof Error && err.message.startsWith('Command already undone:')) throw requestError(409, '该纠偏已撤回。');
        rethrowPreferenceError(err);
      });
      return { status: 'undone' as const, ref: receipt.wrote[0], commandId: receipt.commandId };
    },
  };
}
