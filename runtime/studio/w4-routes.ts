import {
  factId, isFactUnavailable, type Db, type FactSnapshot, type Json,
  type DbTransaction, type ReadTransaction, type Revision, type Tick,
} from '../../kernel/src/host-api.ts';
import { readRetrievalTierCounts } from '../../kernel/src/retrieval-tiers.ts';
import { bindStudioSessionEffectWriter } from '../../kernel/src/studio-session-host.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { buildKbGardeningPlan } from '../../modules/companion/kb-gardening.ts';
import {
  bindEffectiveSlotRead, classifyGardeningError, executeGardeningCommands, gardeningOwnerId, loadGardeningInbox, makeContentVerifier,
  gardeningHealth, parseGardeningActionRequest, parseGardeningUndoRequest, readQuestionStateRev, runGardeningActions, runGardeningUndo, runSilentGardeningPass, type SilentPorts,
  scanKbHostContent, type GardeningCommandSpec, type VerifyContentUse,
} from '../../modules/companion/kb-gardening-host.ts';
import {
  createNotionFlowInclude, evaluatePlaybookHost, loadPlaybookRetireContext, readLivingMineRadarHost, scanPlaybookEntries,
} from '../../modules/companion/living-mine-host.ts';
import { captureSourceType } from '../../modules/capture/source.ts';
import { transcribeSpeech } from '../../executors/teaching/speech-transcription.ts';
import { endpointDigest, openStudioEndpointHost, readJsonBody, requestError, type RoutePack } from './endpoint-kit.ts';
import { openTransparency } from './transparency.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { createNotionReader, notionReadScope, NotionReadUnconfirmed, verifyNotionFact, type CheckNotionRead } from './notion.ts';
import { loadAuthorizedRecordFlowSnapshot } from './record-flow.ts';
import { currentResearchSettings } from './research-sources.ts';
import { studioLearner } from './identity.ts';

type GardeningDeps = { readonly carePause: { paused: (tx: ReadTransaction, now?: number) => Promise<boolean> }; readonly content: LoadedModule; readonly learner: LoadedModule; readonly companion?: LoadedModule };
/** W4 thin host routes: kb gardening inbox/actions/undo plus living-mine radar and playbook effectiveness reads. */
function openGardeningHost(db: Db, deps: GardeningDeps) {
  const errChecks = { isUnavailable: isFactUnavailable, isNotionUnconfirmed: (e: unknown) => e instanceof NotionReadUnconfirmed };
  const host = openStudioEndpointHost(db, error => classifyGardeningError(error, errChecks));

  const verifierFor = (tx: ReadTransaction, check: CheckNotionRead): VerifyContentUse => {
    const reader = createNotionReader(tx, { purpose: 'storage', check, remoteOnly: true });
    return makeContentVerifier(tx, {
      captureSourceType, ...errChecks,
      reopenCapture: use => reader.reopen({
        id: factId(use.id), rev: use.rev as Revision, accessEpoch: String(use.accessEpoch) as Tick, mode: 'pinned', type: captureSourceType,
      }),
    });
  };

  const loadInboxResolved = async (tx: ReadTransaction, check: CheckNotionRead) => {
    const verify = verifierFor(tx, check);
    const pb = await loadPlaybookRetireContext(tx, verify, await deps.carePause.paused(tx));
    return loadGardeningInbox(tx, verify, pb.proposals, pb.stickyIds, buildKbGardeningPlan);
  };

  const executeCommands = (tx: ReadTransaction, requestKey: string, specs: readonly GardeningCommandSpec[]) =>
    executeGardeningCommands(host.boundHandler([deps.content, deps.learner, ...(deps.companion ? [deps.companion] : [])], createStudioCommandHooks({}), tx as never,
      { bindCommandRead: (inner, _req, base) => bindEffectiveSlotRead(inner as never, base as never) as never }) as never,
      requestKey, specs, () => { throw requestError(409, '园艺命令未落定，已整体回滚。', 'command_not_done'); });
  const routes: RoutePack = kit => {
    kit.raw('POST', '/api/speech/transcribe', async (req, res) => kit.runAbortable(res, async signal =>
      transcribeSpeech(await readJsonBody(req), signal, requestError)));
    kit.get('/api/plan/exam-forecast', openTransparency(db).examForecast);
    kit.get('/api/kb/gardening', () => host.readNotion(async (tx, check) => (await loadInboxResolved(tx, check)).plan));

    kit.offline('/api/kb/gardening/actions', host.offlineNotion(
      parseGardeningActionRequest,
      async (tx, check) => { await loadInboxResolved(tx, check); },
      (tx, check, parsed) => runGardeningActions(tx,
        { loadInbox: inner => loadInboxResolved(inner, check), executeCommands, recordEffect: bindStudioSessionEffectWriter(tx, gardeningOwnerId), questionStateRev: readQuestionStateRev },
        { ...parsed, effectDigest: endpointDigest(parsed.effectInput as Json) }),
    ));

    kit.offline('/api/kb/gardening/undo', host.offlineNotion(
      parseGardeningUndoRequest,
      async (tx, check) => { await scanKbHostContent(tx, verifierFor(tx, check)); },
      (tx, check, parsed) => runGardeningUndo(tx,
        { executeCommands, recordEffect: bindStudioSessionEffectWriter(tx, gardeningOwnerId), questionStateRev: readQuestionStateRev, verifyContent: verifierFor(tx, check) },
        async inner => new Map((await scanKbHostContent(inner, verifierFor(inner, check))).entries) as never,
        { ...parsed, effectDigest: endpointDigest(parsed.effectInput as Json) }),
    ));

    kit.get('/api/research/radar', () => host.readNotion(async (tx, check) => {
      const verify = verifierFor(tx, check);
      const kbEntropyRadar = buildKbGardeningPlan((await scanKbHostContent(tx, verify)).snapshot).radar;
      const gate = createNotionFlowInclude<FactSnapshot>(fact => verifyNotionFact(tx, fact, 'storage', check, true), errChecks);
      const { snap } = await loadAuthorizedRecordFlowSnapshot(tx, { purpose: 'storage', include: gate.include });
      gate.assertConfirmed();
      return readLivingMineRadarHost(tx, { snap, carePaused: await deps.carePause.paused(tx), kbEntropyRadar, verifyContent: verify,
        pace: (await currentResearchSettings(tx))?.pace ?? 'standard' });
    }));

    kit.get('/api/research/playbooks/effectiveness', () => host.readNotion(async (tx, check) =>
      evaluatePlaybookHost(await scanPlaybookEntries(tx, verifierFor(tx, check)), await deps.carePause.paused(tx))));
  };
  return { routes, loadInboxResolved, executeCommands };
}

export const w4RoutePack = (db: Db, deps: GardeningDeps): RoutePack => openGardeningHost(db, deps).routes;

/** Zero-token always-on gardening; each step runs in its own learner-locked, Notion-fenced transaction. */
export function openSilentGardening(db: Db, deps: GardeningDeps & {
  readonly companion: LoadedModule; readonly masterySnapshot: SilentPorts<CheckNotionRead>['masterySnapshot'];
}) {
  const { loadInboxResolved, executeCommands } = openGardeningHost(db, deps);
  const open = <T>(run: (tx: ReadTransaction, check: CheckNotionRead) => Promise<T>) => notionReadScope(db, studioLearner).read(async () => {}, run);
  const run = (at = new Date()) => runSilentGardeningPass({ open, masterySnapshot: deps.masterySnapshot, carePaused: (tx, _check, at) => deps.carePause.paused(tx, at.getTime()),
    gardeningDeps: (tx, check) => ({ loadInbox: inner => loadInboxResolved(inner, check), executeCommands,
      recordEffect: bindStudioSessionEffectWriter(tx as never, gardeningOwnerId), questionStateRev: readQuestionStateRev }) }, at);
  return Object.assign(run, { health: (tx: ReadTransaction, check: CheckNotionRead) =>
    gardeningHealth(tx, loadInboxResolved(tx, check), readRetrievalTierCounts(tx)) });
}
