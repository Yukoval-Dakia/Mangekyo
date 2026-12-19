import { defineToolSpec, guidedFailure, type ToolSpec } from '@mangekyo/executor-agent-platform';
import {
  canonicalJsonString, commandId, factId, readRecordedCommand,
  type Db, type ExternalSourceRecipient, type FactId, type FactSnapshot, type Json, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { captureSourceType, isExternalSourceData } from '@mangekyo/module-capture/views/source';
import { manageOffering, prepareOffering, type Offering } from '@mangekyo/module-companion/views/offering';
import { researchPurpose } from '@mangekyo/module-companion/views/research';
import { offeringHead } from '@mangekyo/module-companion/views/surface-activity';
import { assetType, textbookPageType } from '@mangekyo/module-content/views/asset-contract';
import { asRecord } from '@mangekyo/module-plan/views/validation';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { RequestError, stableId, studioHost, studioModule, toWitness, ulidExact } from '../core/identity.ts';
import { citationSigner } from '../core/settings.ts';
import { currentResearchSettings } from '../knowledge/research-settings.ts';
import { backgroundBlock } from './faculty-budget.ts';
import { openTrackedSource, recheckFactBasis } from './research-shared.ts';
import { currentAttention, observedSlot, surfaceBoundary, surfaceRhythm } from './surface-policy.ts';

type Scope = {
  run: string; background: boolean; known(id: string): boolean; maySend: ExternalSourceRecipient;
  authorize(tx: ReadTransaction): Promise<void>; track(fact: FactSnapshot): void;
};
const anchors = ['focus', 'inline', 'shelf', 'note'] as const;
const discoveryTopic = '今天页安静复习提醒与教材续读';
const targetField = {
  type: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{26}$',
  description: '回顾用已见的概念 id，续读用教材 id。只有试卷或交卷时，先查找并打开关联概念。',
};
const denied = () => guidedFailure('inspect_surface', 'access_revoked', 'target');
const invalid = (field: string) => guidedFailure('manage_offering', 'invalid_args', field);
const success = (data: unknown) => ({ content: JSON.stringify({ ok: true, data }) });

async function inspect(tx: ReadTransaction, scope: Scope, target: FactId) {
  await scope.authorize(tx);
  const now = Date.now();
  if (scope.background && (await backgroundBlock(tx, now) || !(await currentResearchSettings(tx))?.enabled)) return;
  if (!scope.known(target)) return guidedFailure('inspect_surface', 'evidence_not_opened', 'target');
  const purpose = scope.background ? researchPurpose : 'teaching';
  const facts = new Map<FactId, FactSnapshot>();
  const permitted = (fact: FactSnapshot) => {
    if (!scope.maySend(fact) || (fact.type === captureSourceType && isExternalSourceData(fact.value))) return false;
    facts.set(fact.ref.id, fact);
    return true;
  };
  const page = await openTrackedSource(tx, target, purpose, permitted, fact => facts.set(fact.ref.id, fact));
  const root = facts.get(target);
  if (!page || !root || root.ref.rev !== page.rev || asRecord(root.value).archived === true || facts.size > 31) return;
  const intent = root.type === textbookPageType ? 'resume' :
    root.type === assetType && asRecord(root.value).kind === 'concept' ? 'review' : undefined;
  if (!intent) return;
  await recheckFactBasis(tx, 'teaching', facts.values(), scope.maySend);
  const slot = intent === 'review' ? await observedSlot(tx, target, purpose, scope.maySend) : undefined;
  if (intent === 'review' && !slot) return;
  const rhythm = await surfaceRhythm(tx, now);
  const boundary = await surfaceBoundary(tx, now, rhythm.timeZone);
  if (!boundary || [...facts.values()].some(f => boundary.excluded(f.ref.id, f.value))) return;
  const { goal } = boundary;
  const { id, intentKey, expectedRev, canWithdraw } = await offeringHead(tx, goal, target, intent);
  const blocked = boundary.refused(intentKey) || rhythm.carePaused || !!rhythm.taper;
  const attention = await currentAttention(tx, rhythm, boundary);
  const open = anchors.filter(anchor => !rhythm.base.some(b => b.anchor === anchor && b.locked));
  const sources = { facts: [...facts.values()].map(f => toWitness(f)), slots: slot ? [slot] : [] };
  const basis = citationSigner.sign(canonicalJsonString({
    run: scope.run, purpose, goal, goalTick: boundary.tick, target, intent, sources, expectedRev, watermark: rhythm.watermark,
  }));
  facts.forEach(scope.track);
  return {
    id, goal, now, sources, watermark: rhythm.watermark, canWithdraw,
    view: { target, revision: page.rev, intent, basis, expectedRev, blocked, anchors: open,
      remaining: attention.remaining - Number(attention.lease?.action === 'claim'), available: !blocked && attention.available,
      stage: rhythm.taper?.stage ?? null, paused: rhythm.carePaused } as const,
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
      name: 'inspect_surface', description: '查看本轮已读教材页或已观测概念的呈递锚点、节律、禁入、余量与本轮依据。',
      parameters: { type: 'object', additionalProperties: false, properties: { target: targetField }, required: ['target'] },
    } }, {
      label: '查看呈递资格', discoveryTopic, discoverable: true, access: 'read', journaled: false,
      guidedErrors: true,
      execute: (args, ctx) => guarded(args.target, async target => {
        if (Object.keys(args).length !== 1) return guidedFailure('inspect_surface', 'invalid_args', 'arguments');
        const result = await host.snapshot(tx => inspect(tx, scope, target));
        return result && 'view' in result ? success(result.view) : result ?? denied();
      }, ctx.signal),
    }),
    defineToolSpec({ type: 'function', function: {
      name: 'manage_offering', description: '凭 inspect_surface 结果安静登记或撤回。登记须选 anchor 与有效小时数。不会展示或执行操作。',
      parameters: {
        type: 'object', additionalProperties: false, required: ['op', 'target', 'intent', 'basis', 'expectedRev'],
        properties: {
          op: { type: 'string', enum: ['upsert', 'withdraw'] }, target: targetField, intent: { type: 'string', enum: ['resume', 'review'] },
          expectedRev: { type: 'integer', minimum: 0 }, basis: { type: 'string' },
          anchor: { type: 'string', enum: anchors }, hours: { type: 'integer', minimum: 1, maximum: 168 },
        },
      },
    } }, {
      label: '管理呈递', discoveryTopic, discoverable: true, access: 'serial', journaled: false,
      guidedErrors: true,
      execute: (args, ctx) => guarded(args.target, async target => {
        const { op, intent, expectedRev, anchor, hours } = args;
        const keys = ['op', 'target', 'intent', 'expectedRev', 'basis'];
        if (op === 'upsert') keys.push('anchor', 'hours');
        if (op !== 'withdraw' && op !== 'upsert') return invalid('op');
        if (Object.keys(args).some(k => !keys.includes(k))) return invalid('arguments');
        if (intent !== 'review' && intent !== 'resume') return invalid('intent');
        if (typeof expectedRev !== 'number' || !Number.isSafeInteger(expectedRev) || expectedRev < 0)
          return invalid('expectedRev');
        if (typeof args.basis !== 'string' || !args.basis) return invalid('basis');
        const command = commandId(stableId(manageOffering, scope.run, String(ctx.step)));
        return host.lockedCommand([await studioModule('companion')], createStudioCommandHooks(), async (tx, handle) => {
          ctx.signal?.throwIfAborted();
          const prepared = await inspect(tx, scope, target);
          if (!prepared) return denied();
          if ('content' in prepared) return prepared;
          if (prepared.view.expectedRev !== expectedRev || await readRecordedCommand(tx, command))
            return guidedFailure('inspect_surface', 'version_conflict', 'expectedRev');
          if (prepared.view.intent !== intent || prepared.view.basis !== args.basis)
            return guidedFailure('inspect_surface', 'basis_stale', 'basis');
          const { id, goal, view, sources, now, watermark } = prepared;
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
            const primary: Offering['artifact']['primary'] = {
              kind: 'reminder', refs: [target], actions: [{ kind: 'source', ref: target }],
            };
            input = await prepareOffering(tx, {
              goal, target, intent: view.intent, validFrom: now, expiresAt: now + hours * 3600_000,
              artifact: { primary, fallback: null, preparedAt: now },
              placement: { anchor: position, group: 0, order: 0, prominence: 'normal', density: 'compact' },
            }, sources, view.expectedRev);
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
