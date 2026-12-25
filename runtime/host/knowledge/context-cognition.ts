import type { EnvPolicyV6 } from '@mangekyo/contracts/wire';
import {
  factId, manifestFactInputs, parseManifest, readAvailable, readCurrentValueDerivations, revalidateManifestBatch,
  type AssembleLearnerContextInput, type FactId, type FactSnapshot, type OmissionLedgerEntry,
  type ReadTransaction, type snapshotFactReaders,
} from '@mangekyo/kernel/host-api';
import { compareAscii, compareTicksDesc, memoAsync } from '@mangekyo/module-activity/views/validation';
import { workspaceEntryType } from '@mangekyo/module-activity/views/workspace-entry-values';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEntityKinds } from '@mangekyo/module-content/views/knowledge-entity';
import { MEMORY_TYPES, type ContextCandidateItem } from '@mangekyo/module-companion/views/learner-context-assembler';
import { arr, formatErrorStageLabel, parseProbInterval, rec, str, wideMasteryInterval } from '@mangekyo/module-learner/views/mastery';
import {
  forecastConceptId, summarizeTeachingObservations, teachingObservations,
} from '@mangekyo/module-learner/views/retention';
import type { TeachingCraftSignals } from '@mangekyo/teaching/teaching-skills';
import { toWitness, ulidExact } from '../core/identity.ts';
import { trySync } from '../core/read-support.ts';
import { openFactWith } from './claim-evidence.ts';
import { permitsRecallFact } from './companion-recall.ts';
import { firstForPurpose, type TeachingFocus } from './context-focus.ts';
import type { openStudioRetrieval } from './studio-retrieval.ts';

type ContextBasis = NonNullable<ContextCandidateItem['basis']>;
type Access = {
  readonly effectivePurposeMask: readonly string[];
  readonly heldFactIds: ReadonlySet<string>;
  readonly factReaders: ReturnType<typeof snapshotFactReaders>;
  readonly recipientCheck: AssembleLearnerContextInput['recipientCheck'];
  readonly allowRecall?: (fact: FactSnapshot) => boolean;
  readonly openNode?: Awaited<ReturnType<typeof openStudioRetrieval>>['openNode'];
};

export function isTeachingConcept(fact: FactSnapshot) {
  const data = rec(fact.value);
  return (fact.type === assetType || fact.type === workspaceEntryType) && knowledgeEntityKinds.some(k => k === data.kind) &&
    !data.mergedInto && !data.merged_into;
}

export async function verifiedAnchors(input: AssembleLearnerContextInput, access: Access) {
  const { effectivePurposeMask: purposes, factReaders, heldFactIds } = access;
  const ids = new Set(input.anchorIds);
  const target = input.currentObject;
  const requested = [...new Set([...(target ? [target.id] : []), ...ids])]
    .filter(id => !heldFactIds.has(id) && ulidExact.test(id)).map(factId);
  const verified = new Map<string, FactSnapshot>();
  if (!requested.length) return verified;
  for (const purpose of purposes) await factReaders(purpose, () => true).preloadFollowing(requested);
  for (const id of requested) {
    const fact = await firstForPurpose(purposes, p => openFactWith(factReaders(p, () => true), id));
    if (!fact || MEMORY_TYPES.has(fact.type) || (target?.id === id && target.rev !== fact.ref.rev && !ids.has(id))) continue;
    if (!permitsRecallFact(fact, { allowShortTermState: true, requiredPurposes: purposes }) ||
        access.allowRecall?.(fact) === false || !await access.recipientCheck(fact)) continue;
    verified.set(id, fact);
  }
  return verified;
}

export async function firstTurnConcepts(
  candidates: ReadonlySet<string>, read: ReturnType<Access['factReaders']>, held: ReadonlySet<string>,
) {
  const ids = [...candidates].filter(id => ulidExact.test(id) && !held.has(id)).map(factId);
  const concepts = new Set<string>();
  const basis: ContextBasis[number][] = [];
  if (ids.length) await read.preloadFollowing(ids);
  for (const id of ids) {
    const fact = await openFactWith(read, id);
    if (!fact || !isTeachingConcept(fact) || !permitsRecallFact(fact)) continue;
    concepts.add(id);
    basis.push(toWitness(fact, 'following'));
  }
  return { concepts, basis };
}

export function conceptLookup(access: Access) {
  return memoAsync(async (id: string) => {
    if (!ulidExact.test(id) || access.heldFactIds.has(id)) return;
    return firstForPurpose(access.effectivePurposeMask, async purpose => {
      const fact = await openFactWith(access.factReaders(purpose, () => true), id as FactId);
      if (!fact || access.allowRecall?.(fact) === false || !await access.recipientCheck(fact)) return;
      if (access.openNode) {
        const node = await access.openNode(id);
        if (node?.concept && node.label) return { label: node.label, basis: node.witnesses };
        return;
      }
      if (!isTeachingConcept(fact)) return;
      const data = rec(fact.value);
      const label = (str(data.title) || str(data.canonicalName)).replace(/\s+/gu, ' ').trim().slice(0, 24);
      if (label) return { label, basis: [toWitness(fact, 'following')] };
      return;
    });
  });
}

function stoppingSignal(raw: unknown, basis: ContextBasis) {
  const s = rec(raw);
  const reason = str(s.reason).slice(0, 40);
  if (typeof s.stop_recommended !== 'boolean' || !reason) return;
  if (!s.stop_recommended) return { text: '', basis, fatigueKind: null, fatigue: false };
  const fatigueKind: ContextCandidateItem['fatigue_kind'] = s.stop_recommended && reason === 'fatigue_early_stop'
    && (s.fatigue_kind === 'rush' || s.fatigue_kind === 'slow') ? s.fatigue_kind : null;
  const counts = `(d=${Number(s.due_count) || 0} u=${Number(s.high_uncertainty_count) || 0} e=${Number(s.exam_urgent_count) || 0})`;
  const fatigue = reason === 'fatigue_early_stop';
  const message = fatigue ? 'fatigue_early_stop 疲惫早停，建议收工' : `建议收工(${reason})`;
  return { text: `${message} ${counts}`, basis, fatigueKind, fatigue };
}

type Observation = ReturnType<typeof teachingObservations>[number];
type Belief = {
  id: string;
  state: NonNullable<TeachingCraftSignals['beliefState']>;
  control: unknown;
  policy: unknown;
  interval: unknown;
  basis: ContextBasis;
  observations: Observation[];
};

function actionOf(policy: unknown): EnvPolicyV6['action'] {
  const { action } = rec(policy);
  switch (action) {
    case 'silent': case 'neutral_probe': case 'retrieval_cue': case 'representation_shift':
    case 'counterexample': case 'micro_etude': return action;
    default: return;
  }
}

function describe(belief: Belief, label: string) {
  const { state, observations } = belief;
  const performance = summarizeTeachingObservations(observations);
  const { independent, correct, assisted } = performance;
  const observed = state === 'observed';
  const recent = observed ? performance.recent : undefined;
  const success = recent === 'correct';
  const solved = success && performance.transferSolved;
  const ctrl = rec(belief.control);
  const risk = observed && ctrl.cramming_risk === true;
  const uncertain = observed && wideMasteryInterval(parseProbInterval(belief.interval));
  const stage = observed && formatErrorStageLabel(ctrl.dominant_error_stage);
  const action = observed ? actionOf(belief.policy) : undefined;
  const evidence = [
    state === 'prior_belief' ? '仅有先验，待独立验证' : !observed ? '掌握未知' : '有观测',
    observed && independent > 0 && '独立答对' + correct + '/' + independent,
    assisted > 0 && '受助' + assisted + '次，另计',
    solved ? '最近独立迁移成功' : success && '最近独立答对',
    recent === 'incorrect' && '最近独立失误',
    uncertain && '估计不稳', risk && '警惕短期熟练', !success && stage && '留意' + stage,
    !solved && action && '建议' + action,
  ].filter(Boolean);
  const signals: TeachingCraftSignals = {
    beliefState: state,
    ...(!observed && { targetConceptState: 'untested' }),
    ...(observed && !success && (risk || uncertain || recent === 'incorrect') && { targetConceptState: 'fragile' }),
    ...(success && { recentIndependentSuccess: true }),
    ...(solved && { independentTransferSolved: true }),
    ...(!solved && action && { suggestedAction: action }),
  };
  return {
    text: label + ' · ' + evidence.join('，'), signals,
    consecutiveFailures: observed && performance.consecutiveFailures,
  };
}

export async function collectCognitionB6Signals(
  tx: ReadTransaction, access: Access, focus: TeachingFocus, lookup: ReturnType<typeof conceptLookup>, nowMs: number,
) {
  const recentLimit = 24;
  const [forecasts, rawCognition] = await Promise.all([
    readCurrentValueDerivations<unknown>(tx, 'predict.forecast', recentLimit),
    readCurrentValueDerivations<unknown>(tx, 'learner.cognition', 8),
  ]);
  // Keep the global window for stop signals. A busy unrelated subject cannot evict
  // the newest effective window of a directly requested or witnessed concept.
  const targetLimit = 12;
  const oneOf: string[] = [];
  if (forecasts.length === recentLimit) {
    const missing = new Set([...focus.direct, ...focus.related].filter(id => ulidExact.test(id)));
    for (const row of forecasts) {
      if (row.value.kind === 'value') missing.delete(forecastConceptId(rec(row.value.value)));
    }
    // A paper, an attachment, or a denied source cannot be a teaching concept.
    for (const id of missing) {
      if (await lookup(id)) oneOf.push(id);
      if (oneOf.length === targetLimit) break;
    }
  }
  const focused = oneOf.length
    ? await readCurrentValueDerivations<unknown>(tx, 'predict.forecast', {
        limit: targetLimit, valuePath: ['input', 'target', 'dimensions', 'kcId'], oneOf,
      })
    : [];
  const distinct = new Map([...forecasts, ...focused, ...rawCognition].map(row => [row.id, row]));
  const merged = [...distinct.values()].sort((a, b) =>
    compareTicksDesc(a.effective_tick, b.effective_tick) || compareAscii(a.id, b.id));
  const items: ContextCandidateItem[] = [];
  const omissions: OmissionLedgerEntry[] = [];
  const signals = new Map<string, { concept?: string; craft: TeachingCraftSignals }>();
  const beliefs = new Map<string, Belief>();
  let stopping: ReturnType<typeof stoppingSignal>;

  const windows = merged.flatMap(row => {
    if (row.value.kind !== 'value') return [];
    const value = rec(row.value.value);
    const method = rec(value.method);
    const forecast = method.id === 'cognition' && (method.version === '6.1' || method.version === '6');
    if (!forecast && value.method_version !== 'cognition@6.1' && value.method_version !== 'cognition@6') return [];
    const manifest = trySync(() => parseManifest(row.manifest));
    return manifest ? [{ value, forecast, manifest }] : [];
  });
  type Inputs = Awaited<ReturnType<typeof manifestFactInputs>>;
  const approved = new Map<number, { purpose: string; inputs: Inputs } | 'held'>();
  for (const purpose of access.effectivePurposeMask) {
    const pending = windows.flatMap(({ manifest }, index) => approved.has(index) ? [] : [{ manifest, index, purpose }]);
    if (!pending.length) break;
    const verdicts = await revalidateManifestBatch(tx, pending);
    const following: FactId[] = [], pinned: Inputs[number][] = [];
    for (const [i, { manifest, index }] of pending.entries()) {
      if (verdicts[i]?.kind !== 'valid') continue;
      const inputs = await manifestFactInputs(tx, manifest.inputs);
      if (inputs.some(ref => access.heldFactIds.has(ref.id))) {
        approved.set(index, 'held');
        continue;
      }
      approved.set(index, { purpose, inputs });
      for (const ref of inputs) {
        if (ref.mode === 'following') following.push(ref.id);
        else pinned.push(ref);
      }
    }
    const read = access.factReaders(purpose, () => true);
    await read.preloadFollowing(following);
    await read.preloadPinned(pinned);
  }
  async function openBasis(index: number) {
    const approval = approved.get(index);
    if (!approval || approval === 'held') return approval ?? 'purpose_denied';
    const basis: ContextBasis[number][] = [];
    const read = access.factReaders(approval.purpose, () => true);
    for (const { id, rev, accessEpoch, mode } of approval.inputs) {
      const fact = await readAvailable(() => read.reopen({ id, rev, accessEpoch, mode }));
      if (!fact || access.allowRecall?.(fact) === false || !await access.recipientCheck(fact)) return 'purpose_denied';
      basis.push(toWitness(fact, mode));
    }
    return basis;
  }

  // The newest effective estimate owns its frozen window. An older success cannot fill a new unknown.
  for (const [index, { value, forecast }] of windows.entries()) {
    const estimate = rec(value.estimate);
    const targetId = forecastConceptId(value);
    if (forecast && beliefs.has(targetId) && (stopping || !estimate.stoppingSignal)) continue;
    const basis = await openBasis(index);
    if (typeof basis === 'string') {
      omissions.push({ cause: basis, blockId: 'B6', count: 1 });
      continue;
    }
    if (!basis.length) continue;
    if (forecast) {
      const id = targetId;
      stopping ??= stoppingSignal(estimate.stoppingSignal, basis);
      if (!id || beliefs.has(id)) continue;
      const observations = teachingObservations(value.input, basis, nowMs).filter(o => o.kcId === id);
      const observed = estimate.kind === 'probabilistic' && observations.some(o => o.independent);
      const prior = estimate.kind === 'unknown' && str(rec(estimate.priorBelief).priorReason);
      beliefs.set(id, {
        id, state: observed ? 'observed' : prior ? 'prior_belief' : 'unknown',
        control: estimate.controlState, interval: estimate.interval, policy: estimate.envPolicy, observations, basis,
      });
    } else {
      stopping ??= stoppingSignal(value.stopping_signal, basis);
      for (const raw of arr(value.beliefs_v2)) {
        const b = rec(raw);
        const id = str(b.kc_id);
        if (!id || beliefs.has(id)) continue;
        const observations = teachingObservations(value.input, basis, nowMs).filter(o => o.kcId === id);
        const state = b.state === 'observed' && observations.some(o => o.independent)
          ? 'observed' : b.state === 'prior_belief' ? 'prior_belief' : 'unknown';
        beliefs.set(id, { id, state, control: b.control_state, interval: b.interval, policy: b.env_policy, observations, basis });
      }
    }
  }

  if (stopping?.text) {
    items.push({
      blockId: 'B6', provenance: 'system_inferred', conclusionTier: 'deductive', priority: 20,
      selectionKey: 'stop', text: stopping.text, sourceLabel: '早停信号', basis: stopping.basis, fatigue_kind: stopping.fatigueKind,
    });
    if (stopping.fatigue) signals.set('stop', { craft: { fatigueStop: true } });
  }
  const ranked = [];
  for (const belief of beliefs.values()) {
    if (access.heldFactIds.has(belief.id)) {
      omissions.push({ cause: 'held', blockId: 'B6', count: 1 });
      continue;
    }
    const concept = await lookup(belief.id);
    const priority = focus.relevance(belief.id, concept?.label, belief.id, belief.observations.map(o => o.id));
    if (priority === undefined || (!concept && access.allowRecall)) continue;
    const label = concept?.label ?? (access.allowRecall ? '当前知识点' : belief.id.slice(0, 12));
    const basis = [...belief.basis, ...concept?.basis ?? [], ...priority === 4 ? focus.supportFor([belief.id]) : []];
    ranked.push({ ...describe(belief, label), basis, priority, id: belief.id });
  }
  ranked.sort((a, b) => a.priority - b.priority);
  for (const [i, cue] of ranked.slice(0, 3).entries()) {
    const selectionKey = 'belief/' + cue.id;
    signals.set(selectionKey, { concept: cue.id, craft: cue.signals });
    items.push({
      blockId: 'B6', provenance: 'system_inferred', conclusionTier: 'deductive', priority: 25 + cue.priority + i / 10,
      selectionKey, sourceLabel: '学情', text: cue.text, basis: cue.basis,
    });
  }
  const first = ranked[0];
  return { items, omissions, signals, failureBasis: first?.consecutiveFailures && focus.scoped ? first.basis : undefined };
}
