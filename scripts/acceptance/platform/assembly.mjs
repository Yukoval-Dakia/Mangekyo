import { createEmbeddingSyncScheduler } from '../../../executors/memory-engine/embedding-backfill.ts';
import { createSettingsUnderstandingTransport, isLocalZeroCostProvider } from '../../../executors/teaching/authoring-shared.ts';
import { defaultRetentionMethod } from '../../../modules/learner/views/retention.ts';
import { openCarePause } from '../../../runtime/host/core/care-pause.ts';
import { loadSettings } from '../../../runtime/host/core/settings.ts';
import { createStudioCommandHooks } from '../../../runtime/host/core/command-hooks.ts';
import { studioLearner } from '../../../runtime/host/core/identity.ts';
import { openWorkbook, workbookBacktrace } from '../../../runtime/host/classroom-workbook/index.ts';
import { openSilentGardening } from '../../../runtime/host/knowledge/kb-gardening.ts';
import { openFacultyBudget, resolveCruiseBudgetUsd } from '../../../runtime/host/research/faculty-budget.ts';
import { enqueueFacultyFactWakes } from '../../../runtime/host/research/faculty-wake.ts';
import { onLearningChanges, onMasterySignals } from '../../../runtime/host/research/event-hooks.ts';
import {
  backgroundExtractionRecipient, bindLiftCommand, createDefaultCorrectionAuthority, createModelCompetitionScheduler,
  createStudioPreSubmitAuthority, openKnowledgeMaintenance, openResearch, openRetention, openRetentionComparison,
  openTransparency, reopenRetentionPairs, runWeeklyLiftV2,
} from '../../../runtime/host/research/index.ts';

// Mirror the web host's offline configuration. No worker, listener or external provider is started.
export async function noModel() {
  const settings = await loadSettings().catch(() => null);
  if (!settings?.providers.length || (!settings.apiKey && !isLocalZeroCostProvider(settings))) return true;
  if (settings.apiKey) return false;
  return fetch(settings.baseUrl, { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(300) })
    .then(() => false, () => true);
}

export function assemble(db, [activity, content, , capture, companion, learner], python) {
  const carePause = openCarePause(db, companion);
  const { masterySnapshot } = openTransparency(db);
  const silentGardening = openSilentGardening(db, {
    carePause, content, learner, companion, masterySnapshot, onMasterySignals,
  });
  const fallbackBudgetUsd = resolveCruiseBudgetUsd(undefined);
  const budget = openFacultyBudget(db, fallbackBudgetUsd);
  const transport = createSettingsUnderstandingTransport(() => loadSettings('background'), {
    maySend: backgroundExtractionRecipient,
  });
  const research = openResearch(db, activity, companion, transport,
    createDefaultCorrectionAuthority((tx, id, question) => workbook.issueCorrectionPractice(tx, id, question)),
    carePause, { fallbackBudgetUsd });
  const embeddings = createEmbeddingSyncScheduler(db, studioLearner, { env: {} });
  const competition = createModelCompetitionScheduler(db);
  async function afterFactUpdate(tx, tick, changes) {
    embeddings.trigger();
    await onLearningChanges(tx, tick, changes);
    competition.notifyFactsChanged(changes);
  }
  async function onStudioFactsChanged(tx, tick, changes) {
    await research.activityChanged(tx, tick, changes);
    await enqueueFacultyFactWakes(tx, tick, changes);
    await afterFactUpdate(tx, tick, changes);
  }
  const hooks = createStudioCommandHooks({ afterFactsChanged: onStudioFactsChanged });
  const maintenance = openKnowledgeMaintenance(db, {
    content, activity, learner, carePause, silentGardening, afterFactsChanged: onStudioFactsChanged,
    reserveSpend: budget.reserve,
    runLift: async (asOf, signal) => (await runWeeklyLiftV2({
      db, learner: studioLearner, python, hooks, reopenPairs: reopenRetentionPairs,
      executeCommand: bindLiftCommand(db, studioLearner, learner, hooks),
    }, { asOf, signal })).results,
  });
  const comparison = openRetentionComparison(db, python);
  const retention = openRetention(db, activity, defaultRetentionMethod, python, key =>
    comparison.start({ method: 'cognition@6', keys: [key], requestId: 'auto-shadow-v6-' + key }).then(() => undefined));
  const workbook = openWorkbook(db, activity, {
    capture, pythonHost: python, verificationConfigured: false,
    context: { backtrace: workbookBacktrace, activePosttest: retention.activePosttest },
    preSubmit: createStudioPreSubmitAuthority(db),
    onResearchFactsChanged: async (tx, tick, changes) => {
      await research.workbookChanged(tx, tick, changes);
      await afterFactUpdate(tx, tick, changes);
    },
  });
  const pulse = { python, backtrace: workbookBacktrace };
  const transparency = openTransparency(db, pulse, undefined, {
    gardening: silentGardening.health, carePaused: carePause.paused,
  });
  function stop() {
    competition.stop();
    embeddings.stop();
  }
  return { hooks, carePause, workbook, pulse, transparency, onStudioFactsChanged, stop,
    maintenanceShelf: empty => maintenance.shelf(empty) };
}
