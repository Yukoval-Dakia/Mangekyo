import {
  factId, isFactUnavailable, type Db, type Json,
  type DbTransaction, type ReadTransaction, type Revision, type Tick,
} from '../../kernel/src/host-api.ts';
import { readRetrievalTierCounts } from '../../kernel/src/retrieval-tiers.ts';
import { bindStudioSessionEffectWriter } from '../../kernel/src/studio-session-host.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { buildKbGardeningPlan } from '../../modules/companion/kb-gardening.ts';
import {
  bindEffectiveSlotRead, classifyGardeningError, executeGardeningCommands, gardeningOwnerId, loadGardeningInbox, makeContentVerifier,
  gardeningHealth, parseGardeningUndoRequest, readQuestionStateRev, runGardeningUndo, runSilentGardeningPass, type SilentPorts,
  scanKbHostContent, type GardeningCommandSpec, type VerifyContentUse,
} from '../../modules/companion/kb-gardening-host.ts';
import { captureSourceType } from '../../modules/capture/source.ts';
import { transcribeSpeech } from '../../executors/teaching/speech-transcription.ts';
import { endpointDigest, openStudioEndpointHost, readJsonBody, requestError, type RoutePack } from './endpoint-kit.ts';
import { openTransparency } from './transparency.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { createNotionReader, notionReadScope, NotionReadUnconfirmed, type CheckNotionRead } from './notion.ts';
import { studioLearner } from './identity.ts';

type GardeningDeps = { readonly carePause: { paused: (tx: ReadTransaction, now?: number) => Promise<boolean> }; readonly content: LoadedModule; readonly learner: LoadedModule; readonly companion?: LoadedModule };
/** W4 thin host routes: speech transcription, exam forecast, kb gardening undo, and silent gardening. */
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

  const loadInboxResolved = async (tx: ReadTransaction, check: CheckNotionRead) =>
    loadGardeningInbox(tx, verifierFor(tx, check), [], new Set(), buildKbGardeningPlan);

  const executeCommands = (tx: ReadTransaction, requestKey: string, specs: readonly GardeningCommandSpec[]) =>
    executeGardeningCommands(host.boundHandler([deps.content, deps.learner, ...(deps.companion ? [deps.companion] : [])], createStudioCommandHooks({}), tx as never,
      { bindCommandRead: (inner, _req, base) => bindEffectiveSlotRead(inner as never, base as never) as never }) as never,
      requestKey, specs, () => { throw requestError(409, '园艺命令未落定，已整体回滚。', 'command_not_done'); });
  const routes: RoutePack = kit => {
    kit.raw('POST', '/api/speech/transcribe', async (req, res) => kit.runAbortable(res, async signal =>
      transcribeSpeech(await readJsonBody(req), signal, requestError)));
    kit.get('/api/plan/exam-forecast', openTransparency(db).examForecast);

    kit.offline('/api/kb/gardening/undo', host.offlineNotion(
      parseGardeningUndoRequest,
      async (tx, check) => { await scanKbHostContent(tx, verifierFor(tx, check)); },
      (tx, check, parsed) => runGardeningUndo(tx,
        { executeCommands, recordEffect: bindStudioSessionEffectWriter(tx, gardeningOwnerId), questionStateRev: readQuestionStateRev, verifyContent: verifierFor(tx, check) },
        async inner => new Map((await scanKbHostContent(inner, verifierFor(inner, check))).entries) as never,
        { ...parsed, effectDigest: endpointDigest(parsed.effectInput as Json) }),
    ));
  };
  return { routes, loadInboxResolved, executeCommands };
}

export const w4RoutePack = (db: Db, deps: GardeningDeps): RoutePack => openGardeningHost(db, deps).routes;

/** Zero-token always-on gardening; each step runs in its own learner-locked, Notion-fenced transaction. */
export function openSilentGardening(db: Db, deps: GardeningDeps & {
  readonly companion: LoadedModule; readonly masterySnapshot: SilentPorts<CheckNotionRead>['masterySnapshot'];
}) {
  const { loadInboxResolved, executeCommands } = openGardeningHost(db, deps);
  const open = <T>(run: (tx: DbTransaction, check: CheckNotionRead) => Promise<T>) => notionReadScope(db, studioLearner).read(async () => {}, run);
  const run = (at = new Date()) => runSilentGardeningPass({ open, masterySnapshot: deps.masterySnapshot, carePaused: (tx, _check, at) => deps.carePause.paused(tx, at.getTime()),
    gardeningDeps: (tx, check) => ({ loadInbox: inner => loadInboxResolved(inner, check), executeCommands,
      recordEffect: bindStudioSessionEffectWriter(tx as never, gardeningOwnerId), questionStateRev: readQuestionStateRev }) }, at);
  return Object.assign(run, { health: (tx: ReadTransaction, check: CheckNotionRead) =>
    gardeningHealth(tx, loadInboxResolved(tx, check), readRetrievalTierCounts(tx)) });
}
