import { readFactCollection } from '../../kernel/src/commands/fact-collection.ts';
import {
  isFactNotFound, isFactReadDenied, isFactUnavailable, readable, readEffectReceipt, type Db, type DurableJobManager, type Json,
} from '../../kernel/src/host-api.ts';
import { recordCompletedEffect } from '../../kernel/src/work/effects.ts';
import { generateMasteryBridgeAnalogy, generateSpotTheFlawActivity } from '../../executors/teaching/skills/adversarial-skill.ts';
import type { BackgroundLlmTransport } from '../../executors/teaching/authoring-shared.ts';
import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import { parseAdversarialInput, prepareAdversarialInput } from '../../modules/activity/adversarial-inputs.ts';
import { excludeAttemptIdOf, loadPaperItemBacktrace } from '../../modules/activity/backtrace-evidence.ts';
import {
  nearMissPoolEmpty, nearMissPoolHit, readPaperItem, reopenNearMissReceipt, scanNearMissVerify,
} from '../../modules/activity/near-miss-scan.ts';
import { projectBacktraceFaultDrips } from '../../modules/plan/backtrace-drip-host.ts';
import { planRule, planRuleType, revokedDripIdsFromRules, type PlanRule } from '../../modules/plan/rules.ts';
import {
  endpointDigest, endpointFactId, endpointRequestId, openStudioEndpointHost,
  requestError, resolveAuthorizedProvider, runConfirmedEndpointEffect, type RoutePack,
} from './endpoint-kit.ts';
import { purpose, stableId, storageRead } from './identity.ts';
import { inspectQuestion, loadExposedQuestionIds, type IssueBank } from './iqdb.ts';
import { createNotionReader, verifyNotionFact } from './notion.ts';
import { loadAuthorizedRecordFlowSnapshot } from './record-flow.ts';
import { isPracticeWorkbook } from './sealed-practice.ts';

type W3Deps = {
  readonly loadProvider?: () => Promise<ProviderSettings | null>;
  readonly transport?: BackgroundLlmTransport;
  readonly jobs?: DurableJobManager;
};

export function createAdversarialActivity(db: Db, deps: Omit<W3Deps, 'jobs'> = {}) {
  const host = openStudioEndpointHost(db);
  const run = async (raw: Record<string, unknown>, signal?: AbortSignal) => {
    const requestId = endpointRequestId(raw), request = parseAdversarialInput(raw);
    const resolution = (await resolveAuthorizedProvider({ task: 'authoring', loadProvider: deps.loadProvider }))!;
    const prepared = await host.snapshot(async tx => {
      const { snap, snapshots } = await loadAuthorizedRecordFlowSnapshot(tx, { purpose, maySend: resolution.maySend });
      return { preparedInput: prepareAdversarialInput(snap, request), snapshots };
    });
    const preparedInput = prepared.preparedInput;
    return runConfirmedEndpointEffect(db, {
      scope: 'adversarial', requestId, input: { ...request, provider: resolution.provider.model } as Json,
      facts: prepared.snapshots, maySend: resolution.maySend, purpose, ...(signal ? { signal } : {}),
      missing: () => requestError(502, '模型未返回有效活动内容。'),
    }, async providerEffectId => {
      const options = { provider: resolution.provider, requestId: providerEffectId, ...deps.transport && { transport: deps.transport }, ...(signal ? { signal } : {}) };
      return preparedInput.kind === 'spot_the_flaw'
        ? generateSpotTheFlawActivity(preparedInput.input, options)
        : generateMasteryBridgeAnalogy(preparedInput.input, options);
    });
  };
  return {
    run,
    durableHandler: () => ({
      prepare: async (raw: Record<string, unknown>) => {
        const requestId = endpointRequestId(raw);
        parseAdversarialInput(raw);
        return { requestId, input: raw };
      },
      run: (ctx: { input: Record<string, unknown>; signal: AbortSignal }) => run(ctx.input, ctx.signal),
    }),
  };
}

/** W3 thin host routes: workbook dual backtrace, adversarial activities and 0-LLM near-miss verification. */
export function w3RoutePack(db: Db, issueBank: IssueBank, deps: W3Deps = {}): RoutePack {
  const host = openStudioEndpointHost(db), nearMissOwner = stableId('studio-near-miss-verify');
  const adversarial = createAdversarialActivity(db, deps);
  const unavailable = (error: unknown) => isFactNotFound(error) || isFactReadDenied(error) || isFactUnavailable(error);
  const readChecks = { isReadDenied: isFactReadDenied, isNotFound: isFactNotFound, isUnavailable: unavailable };

  return kit => {
    kit.get('/api/papers/:ulid/items/:item/backtrace', async ([rawPaper, rawItem], url) =>
      host.readNotion(async (tx, check) => {
        const paperId = endpointFactId(rawPaper!, '试卷标识'), excludeAttemptId = excludeAttemptIdOf(url.searchParams.get('attemptId'));
        const { snap, snapshots } = await loadAuthorizedRecordFlowSnapshot(tx, {
          purpose: 'storage',
          include: async (_, fact) => Boolean(await readable(() => verifyNotionFact(tx, fact, 'storage', check, true))),
        });
        const result = (await loadPaperItemBacktrace({
          tx, read: createNotionReader(tx, { purpose: 'storage', check, remoteOnly: true }), paperId, itemId: rawItem!, snap, snapshots, unavailable, readChecks,
          ...(excludeAttemptId !== undefined ? { excludeAttemptId } : {}), practice: await isPracticeWorkbook(tx, paperId),
        })).result;
        const planRules: PlanRule[] = [];
        for await (const fact of readFactCollection(tx, storageRead(tx), [planRuleType])) {
          try { planRules.push(planRule(fact.value)); } catch { /* ignore invalid rule */ }
        }
        const faultMicrocardDrips = projectBacktraceFaultDrips(result, { revokedIds: revokedDripIdsFromRules(planRules) });
        return faultMicrocardDrips.length ? { ...result, faultMicrocardDrips } : result;
      }));

    kit.post('/api/activities/adversarial', raw =>
      deps.jobs ? deps.jobs.runAndWait('adversarial_activity', raw) : adversarial.run(raw));

    kit.offline('/api/papers/:ulid/items/:item/near-miss-verify', async (raw, watermark, [rawPaper, rawItem]) => {
      const requestId = endpointRequestId(raw), paperId = endpointFactId(rawPaper!, '试卷标识'), itemId = rawItem!;
      const effectInput = { paperId, itemId };
      const digest = endpointDigest(effectInput);
      return host.writeAtWatermark(watermark, async tx => {
        const read = storageRead(tx), opened = await readPaperItem(read, paperId, itemId, readChecks);
        const receipt = { ownerKind: 'session', ownerId: nearMissOwner, stepKey: requestId, label: 'near-miss-verify' } as const;
        const saved = await readEffectReceipt(tx, receipt);
        if (saved) {
          if (saved.input_digest !== digest || saved.state !== 'done')
            throw requestError(409, '同一请求标识已用于不同题项。', 'duplicate_request_conflict');
          return reopenNearMissReceipt(read, saved.result, readChecks);
        }
        const { snap, snapshots } = await loadAuthorizedRecordFlowSnapshot(tx, { purpose });
        const scanned = await scanNearMissVerify({
          opened, paperId, itemId, snap, snapshots, exposed: () => loadExposedQuestionIds(tx),
          isPoolQuestion: async id => { const i = await inspectQuestion(tx, id); return Boolean(i && i.public.status === 'release_ready'); },
        });
        const outcome = scanned.hit && scanned.candidate
          ? nearMissPoolHit(scanned.hit, (await issueBank(tx, {
            requestId: stableId('near-miss-paper', requestId),
            questionRefs: [{ id: scanned.candidate.id, rev: scanned.candidate.rev }], deletionWatermark: watermark,
          })).id, scanned.errorStage)
          : nearMissPoolEmpty(scanned.sourceQuestionId, scanned.errorStage);
        await tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
          ...receipt,
          input: effectInput, result: outcome as Json,
        }));
        return outcome;
      });
    }, (result: unknown) => (result as { source: string }).source === 'variant_pool' ? 201 : 200);
  };
}
