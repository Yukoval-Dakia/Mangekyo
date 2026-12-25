import { defineToolSpec, guidedFailure, type ToolSpec } from '@mangekyo/executor-agent-platform';
import {
  canonicalJsonString, commandId, createCommandReadContext, factId, readAvailable, readRecordedCommand,
  type Db, type ExternalSourceRecipient, type FactId, type FactSnapshot, type Json, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { classroomType } from '@mangekyo/module-activity/views/classroom-values';
import { workbookCorrectionType } from '@mangekyo/module-activity/views/workbook-correction-values';
import { manageOffering, type Offering } from '@mangekyo/module-companion/views/offering';
import { researchPurpose } from '@mangekyo/module-companion/views/research';
import { blackboardEntryType } from '@mangekyo/module-companion/views/research-blackboard';
import { offeringHead } from '@mangekyo/module-companion/views/surface-activity';
import { studioProjectType } from '@mangekyo/module-content/views/critique-project';
import { dayDistance, localDay } from '@mangekyo/module-plan/views/validation';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { RequestError, stableId, studioHost, studioModule, toWitness, ulidExact } from '../core/identity.ts';
import { citationSigner } from '../core/settings.ts';
import { currentResearchSettings } from '../knowledge/research-settings.ts';
import { backgroundBlock } from './faculty-budget.ts';
import {
  computeAvailableOfferingModes, defaultAudioProbe, isRestrictedOfferingFact, projectVerifiedFact,
  type OfferingArtifactMode, type ProjectedOfferingFact,
} from './offering-artifact-checks.ts';
import { composeOfferingDraft } from './offering-artifacts.ts';
import { openTrackedSource, recheckFactBasis } from './research-shared.ts';
import { currentAttention, observedSlot, reviewObservation, surfaceBoundary, surfaceRhythm } from './surface-policy.ts';

type Scope = {
  run: string; background: boolean; known(id: string): boolean; maySend: ExternalSourceRecipient;
  authorize(tx: ReadTransaction): Promise<void>; track(fact: FactSnapshot): void;
};
const anchors = ['focus', 'inline', 'shelf', 'note'] as const;
const modes: readonly OfferingArtifactMode[] = [
  'reminder', 'evidence', 'compare', 'mkx', 'audio', 'transcript', 'paper', 'practice',
];
const intents: readonly Offering['intent'][] = ['resume', 'review', 'compare', 'practice'];
const directTypes: readonly string[] = [
  studioProjectType, classroomType, workbookCorrectionType, blackboardEntryType,
];
const discoveryTopic = '今天页安静复习提醒与教材续读';
const targetField = {
  type: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{26}$',
  description: '主对象 id（已见的概念、教材、作答、草稿、题卷或课堂）。',
};
const compareWithField = {
  type: 'array', maxItems: 7, items: { type: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{26}$' },
  description: '可选对照对象 id 列表（如两次作答或两稿作文），均须在本轮已打开。',
};
const denied = () => guidedFailure('inspect_surface', 'access_revoked', 'target');
const invalid = (field: string) => guidedFailure('manage_offering', 'invalid_args', field);
const success = (data: unknown) => ({ content: JSON.stringify({ ok: true, data }) });

function parseCompareWith(raw: unknown): FactId[] | 'invalid' {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 7) return 'invalid';
  const ids: FactId[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !ulidExact.test(item)) return 'invalid';
    ids.push(factId(item));
  }
  return [...new Set(ids)];
}

function inferIntent(primary: ProjectedOfferingFact, hasCompare: boolean, mode?: OfferingArtifactMode):
  Offering['intent'] | undefined {
  if (mode === 'practice') return 'practice';
  if (mode === 'compare' || hasCompare) return 'compare';
  if (primary.role === 'textbook' || primary.role === 'classroom') return 'resume';
  if (
    primary.role === 'emergency_card' || primary.role === 'surgery_plan' ||
    primary.role === 'concept' || primary.role === 'attempt' || primary.role === 'draft' ||
    primary.role === 'note' || primary.role === 'material' || primary.role === 'paper' ||
    primary.role === 'question'
  ) return 'review';
  return undefined;
}

async function inspect(
  tx: ReadTransaction,
  scope: Scope,
  target: FactId,
  compareWith: readonly FactId[] = [],
  requestedMode?: OfferingArtifactMode,
) {
  await scope.authorize(tx);
  const now = Date.now();
  if (scope.background && (await backgroundBlock(tx, now) || !(await currentResearchSettings(tx))?.enabled)) return;
  const allIds = [...new Set([target, ...compareWith])];
  if (allIds.some(id => !scope.known(id))) return guidedFailure('inspect_surface', 'evidence_not_opened', 'target');
  const purpose = scope.background ? researchPurpose : 'teaching';
  const rhythm = await surfaceRhythm(tx, now);
  const boundary = await surfaceBoundary(tx, now, rhythm.timeZone);
  if (!boundary) return;
  const held = boundary.held;
  const reader = createCommandReadContext(tx, purpose);
  const facts = new Map<FactId, FactSnapshot>();
  const projected: ProjectedOfferingFact[] = [];
  const permitted = (fact: FactSnapshot) => {
    if (!scope.maySend(fact) || isRestrictedOfferingFact(fact, now) || boundary.excluded(fact.ref.id, fact.value)) {
      return false;
    }
    facts.set(fact.ref.id, fact);
    return true;
  };
  for (const id of allIds) {
    const direct = await readAvailable(() => reader.fact(id, { mode: 'following' }));
    if (!direct || !permitted(direct)) return;
    if (!directTypes.includes(direct.type)) {
      const opened = await openTrackedSource(tx, id, purpose, permitted, fact => facts.set(fact.ref.id, fact), held);
      if (!opened || opened.rev !== direct.ref.rev) return;
    }
    const item = await readAvailable(() => projectVerifiedFact(
      tx, direct, purpose, permitted, witness => facts.set(witness.ref.id, witness), now, held,
    ));
    if (!item) return;
    projected.push(item);
  }
  const root = projected[0];
  if (!root || facts.size > 31) return;
  const intent = inferIntent(root, projected.length > 1, requestedMode);
  if (!intent) return;
  const slot = root.role === 'concept' && (intent === 'review' || intent === 'practice')
    ? await observedSlot(tx, target, purpose, scope.maySend) : undefined;
  const observation = root.role === 'concept' && intent === 'review' && !slot
    ? await reviewObservation(tx, target, purpose, scope.maySend, boundary, now) : undefined;
  if (root.role === 'concept' && (intent === 'review' || intent === 'practice') && !slot && !observation) return;
  observation?.facts.forEach(f => facts.set(f.ref.id, f));
  const slots = slot ? [slot] : observation?.slots ?? [];
  if (facts.size + slots.length > 32) return;
  await recheckFactBasis(tx, 'teaching', facts.values(), scope.maySend, { held });
  if (purpose === researchPurpose) await recheckFactBasis(tx, researchPurpose, facts.values(), scope.maySend, { held });
  if ([...facts.values()].some(f => boundary.excluded(f.ref.id, f.value))) return;
  const { goal } = boundary;
  const { id, intentKey, expectedRev, canWithdraw } = await offeringHead(tx, goal, target, intent);
  const day = localDay(new Date(now).toISOString(), rhythm.timeZone)!;
  const days = rhythm.taper ? dayDistance(day, rhythm.taper.date) : null;
  const t2ReadOnly = Boolean(rhythm.taper && days === 2 && rhythm.taper.stage === 'steady');
  const computed = await computeAvailableOfferingModes(projected, {
    learnerId: tx.learner, day, now, timeZone: rhythm.timeZone, intent, readOnlyOnly: t2ReadOnly,
    allowPractice: !t2ReadOnly && intent === 'practice',
    taper: t2ReadOnly ? rhythm.taper : null,
    witnesses: facts.values(),
    probeAudio: defaultAudioProbe,
  });
  const availableModes = computed.modes;
  const blocked = boundary.refused(intentKey) || rhythm.carePaused ||
    Boolean(rhythm.taper && (!t2ReadOnly || intent === 'practice')) ||
    (t2ReadOnly && !availableModes.length);
  const attention = await currentAttention(tx, rhythm, boundary, held);
  const open = anchors.filter(anchor => !rhythm.base.some(b => b.anchor === anchor && b.locked));

  const sources = { facts: [...facts.values()].map(f => toWitness(f)), slots };
  const basis = citationSigner.sign(canonicalJsonString({
    run: scope.run, purpose, goal, goalTick: boundary.tick, target, compareWith: allIds.slice(1),
    mode: requestedMode ?? null, intent, sources, expectedRev, watermark: rhythm.watermark,
  }));
  facts.forEach(scope.track);
  return {
    id, goal, now, sources, watermark: rhythm.watermark, canWithdraw, compareWith: allIds.slice(1),
    held: boundary.held,
    view: {
      target, revision: root.rev, intent, basis, expectedRev, blocked, anchors: open, modes: availableModes,
      remaining: attention.remaining - Number(attention.lease?.action === 'claim'),
      available: !blocked && attention.available,
      stage: rhythm.taper?.stage ?? null, paused: rhythm.carePaused,
    } as const,
  };
}

export function offeringTools(db: Db, scope: Scope): ToolSpec[] {
  const host = studioHost(db, { actor: 'companion' });
  const guarded = async (
    target: unknown, run: (id: FactId) => Promise<{ content: string }>, signal?: AbortSignal,
  ) => {
    if (typeof target !== 'string' || !ulidExact.test(target))
      return guidedFailure('inspect_surface', 'invalid_args', 'target');
    try { return await run(factId(target)); }
    catch (error) {
      signal?.throwIfAborted();
      if (error instanceof RequestError && error.responseCode === 'basis_stale')
        return guidedFailure('inspect_surface', 'basis_stale', 'target');
      return denied();
    }
  };
  return [
    defineToolSpec({ type: 'function', function: {
      name: 'inspect_surface',
      description: '查看本轮已读对象的呈递锚点、可用载体、节律、禁入、余量与本轮依据。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          target: targetField,
          compareWith: compareWithField,
          mode: { type: 'string', enum: modes },
        },
        required: ['target'],
      },
    } }, {
      label: '查看呈递资格', discoveryTopic, discoverable: true, access: 'read', journaled: false,
      guidedErrors: true,
      execute: (args, ctx) => guarded(args.target, async target => {
        const keys = ['target', 'compareWith', 'mode'];
        if (Object.keys(args).some(k => !keys.includes(k))) {
          return guidedFailure('inspect_surface', 'invalid_args', 'arguments');
        }
        const compareWith = parseCompareWith(args.compareWith);
        if (compareWith === 'invalid') return guidedFailure('inspect_surface', 'invalid_args', 'compareWith');
        const mode = args.mode === undefined ? undefined : modes.find(m => m === args.mode);
        if (args.mode !== undefined && !mode) return guidedFailure('inspect_surface', 'invalid_args', 'mode');
        const result = await host.snapshot(tx => inspect(tx, scope, target, compareWith, mode));
        return result && 'view' in result ? success(result.view) : result ?? denied();
      }, ctx.signal),
    }),
    defineToolSpec({ type: 'function', function: {
      name: 'manage_offering',
      description: '凭 inspect_surface 结果安静登记或撤回。登记须选 anchor 与有效小时数。不会展示或执行操作。',
      parameters: {
        type: 'object', additionalProperties: false, required: ['op', 'target', 'intent', 'basis', 'expectedRev'],
        properties: {
          op: { type: 'string', enum: ['upsert', 'withdraw'] }, target: targetField,
          compareWith: compareWithField,
          intent: { type: 'string', enum: intents },
          mode: { type: 'string', enum: modes },
          expectedRev: { type: 'integer', minimum: 0 }, basis: { type: 'string' },
          anchor: { type: 'string', enum: anchors }, hours: { type: 'integer', minimum: 1, maximum: 168 },
        },
      },
    } }, {
      label: '管理呈递', discoveryTopic, discoverable: true, access: 'serial', journaled: false,
      guidedErrors: true,
      execute: (args, ctx) => guarded(args.target, async target => {
        const { op, intent, expectedRev, anchor, hours } = args;
        const keys = ['op', 'target', 'intent', 'expectedRev', 'basis', 'compareWith', 'mode'];
        if (op === 'upsert') keys.push('anchor', 'hours');
        if (op !== 'withdraw' && op !== 'upsert') return invalid('op');
        if (Object.keys(args).some(k => !keys.includes(k))) return invalid('arguments');
        if (!intents.includes(intent as Offering['intent'])) return invalid('intent');
        if (typeof expectedRev !== 'number' || !Number.isSafeInteger(expectedRev) || expectedRev < 0)
          return invalid('expectedRev');
        if (typeof args.basis !== 'string' || !args.basis) return invalid('basis');
        const compareWith = parseCompareWith(args.compareWith);
        if (compareWith === 'invalid') return invalid('compareWith');
        const mode = args.mode === undefined ? undefined : modes.find(m => m === args.mode);
        if (args.mode !== undefined && !mode) return invalid('mode');
        const command = commandId(stableId(manageOffering, scope.run, String(ctx.step)));
        return host.lockedCommand([await studioModule('companion')], createStudioCommandHooks(), async (tx, handle) => {
          ctx.signal?.throwIfAborted();
          const prepared = await inspect(tx, scope, target, compareWith, mode);
          if (!prepared) return denied();
          if ('content' in prepared) return prepared;
          if (prepared.view.expectedRev !== expectedRev || await readRecordedCommand(tx, command))
            return guidedFailure('inspect_surface', 'version_conflict', 'expectedRev');
          if (prepared.view.intent !== intent || prepared.view.basis !== args.basis)
            return guidedFailure('inspect_surface', 'basis_stale', 'basis');
          const { id, view, now, watermark } = prepared;
          let input: Json;
          if (op === 'withdraw') {
            if (!prepared.canWithdraw) return guidedFailure('inspect_surface', 'not_found', 'target');
            input = { op, id, expectedRev };
          } else {
            const position = view.anchors.find(a => a === anchor);
            if (view.blocked || (!position && anchors.some(a => a === anchor))) return denied();
            if (!position) return invalid('anchor');
            if (typeof hours !== 'number' || !Number.isInteger(hours) || hours < 1 || hours > 168)
              return invalid('hours');
            const preferredMode: OfferingArtifactMode = mode
              ?? (view.intent === 'compare' ? 'compare'
                : view.intent === 'practice' ? 'practice' : 'reminder');
            const composed = await composeOfferingDraft(tx, {
              target, compareWith: prepared.compareWith, intent: view.intent, preferredMode,
              anchor: position, hours, now, background: scope.background, maySend: scope.maySend,
              held: prepared.held,
            });
            if (!composed || composed.expectedRev !== view.expectedRev) return denied();
            if (canonicalJsonString(composed.sources) !== canonicalJsonString(prepared.sources))
              return guidedFailure('inspect_surface', 'basis_stale', 'basis');
            input = composed.preparedInput as unknown as Json;
          }
          ctx.signal?.throwIfAborted();
          const receipt = await host.runCommand(handle, {
            type: manageOffering, purpose: 'teaching', id: command, deletionWatermark: watermark, input,
          });
          return receipt.state === 'done' ? success({ op, revision: receipt.wrote[0]?.rev }) : denied();
        });
      }, ctx.signal),
    }),
  ];
}
