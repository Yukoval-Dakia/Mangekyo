import {
  commandId, isRecord, isUneditedCompanionDraft, listEffectRows, readAvailable, readCurrentValueDerivations,
  readLearnerClock, readRecordedCommand, recordCompletedEffect, stableId, type Db, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { archiveHypothesisCommand, inactiveHypothesis } from '@mangekyo/module-companion/views/belief';
import { hypothesisIsHead } from '@mangekyo/module-companion/views/memory-claims';
import { DAY_MS } from '@mangekyo/module-learner/views/mastery';
import { projectBiweeklyLetter, quietLetterText } from '@mangekyo/module-learner/views/mastery-mirror';
import { isModelCompetitionOutput, modelCompetitionType } from '@mangekyo/module-learner/views/model-competition';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { commandUndoToken, undoLearnerCommand } from '../core/decisions.ts';
import { RequestError, storageRead, studioHost, studioModule } from '../core/identity.ts';
import { listMemoryHolds } from '../core/memory-holds.ts';
import { readSilentActionGate } from '../core/silent-action-effects.ts';
import type { openTransparency } from './transparency.ts';

type ReadOverview = ReturnType<typeof openTransparency>['memoryOverview'];
const delivery = { ownerKind: 'session', ownerId: 'biweekly-continuity', label: 'learner/biweekly-continuity@1' } as const;

async function due(tx: ReadTransaction) {
  const [last] = await listEffectRows(tx, { ...delivery, state: 'done', order: 'ended_desc', limit: 1 });
  const shown = isRecord(last?.result) && typeof last.result.shownAt === 'string' ? last.result.shownAt : undefined;
  if (last && (!shown || !(Date.now() - Date.parse(shown) >= 14 * DAY_MS))) return;
  // 快速排除，不能代替总览的用途、暂缓、清单及原题核验。
  const rows = await readCurrentValueDerivations(tx, modelCompetitionType, 64);
  if (!rows.some(({ value }) => value.kind === 'value' && isModelCompetitionOutput(value.value) &&
      value.value.relapse_state === 'inhibited_under_load')) return;
  if ((await readSilentActionGate(tx, Date.now())).paused) return;
  return { shown, tick: await readLearnerClock(tx) };
}

async function staleDraft(tx: ReadTransaction, items: Awaited<ReturnType<ReadOverview>>['hypotheses']) {
  const held = await listMemoryHolds(tx);
  const read = storageRead(tx);
  for (const { id, rev, accessEpoch, text, sticky, basis, conclusionTier } of items) {
    if (rev !== 1 || sticky || conclusionTier === 'explicit' || held.has(id) || basis.some(ref => held.has(ref.id))) continue;
    if (!await isUneditedCompanionDraft(tx, id) || !await hypothesisIsHead(tx, id)) continue;
    const fact = await readAvailable(() => read.fact(id, { mode: 'following' }));
    if (!fact || fact.ref.rev !== rev || fact.accessEpoch !== accessEpoch || !isRecord(fact.value) || !fact.value.belief) continue;
    const data = await readAvailable(() => inactiveHypothesis(read, fact, Date.now()));
    const short = quietLetterText(text);
    if (short && data && !held.has(data.belief.turn)) return { ref: { id, rev, accessEpoch }, short };
  }
  return undefined;
}

export async function deliverBiweeklyLetter(db: Db, overview: ReadOverview, zone: unknown) {
  const host = studioHost(db, { actor: 'companion' });
  const window = await host.snapshot(due);
  if (!window) return null;
  const view = await overview(new URLSearchParams(typeof zone === 'string' ? { timeZone: zone } : {}));
  if (view.carePaused || view.calmShieldActive) return null;
  const letter = projectBiweeklyLetter(view.thresholdAnthology, window.shown);
  if (!letter) return null;
  return host.lockedCommand([await studioModule('companion')], createStudioCommandHooks(), async (tx, handle) => {
    // 并发投递、来源变更或撤权一律等下次重读。
    if (await readLearnerClock(tx) !== window.tick) return null;
    const draft = await staleDraft(tx, view.hypotheses);
    const stepKey = stableId(delivery.label, letter.id);
    let archive;
    if (draft) {
      const id = commandId(stableId(archiveHypothesisCommand, stepKey, draft.ref.id));
      const result = await host.runCommand(handle, {
        id, type: archiveHypothesisCommand, input: draft.ref, purpose: 'storage',
      });
      if (result.state !== 'done' || result.wrote[0]?.id !== draft.ref.id) throw new RequestError(409, '假设已变化。');
      archive = { undo_token: id, second: `「${draft.short}」已三周没有新依据，先收进历史。` };
    }
    await tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
      ...delivery, stepKey, input: {}, result: { shownAt: view.asOf },
    }));
    return { ...letter, ...(archive ?? { second: '两次的作答都保留在原卷里。' }) };
  });
}

export async function keepHypothesis(db: Db, raw: unknown) {
  const id = commandUndoToken(raw);
  const record = await studioHost(db).snapshot(tx => readRecordedCommand(tx, id));
  if (record?.type !== archiveHypothesisCommand) throw new RequestError(404, '未找到这次归档。');
  return undoLearnerCommand(db, id, ['keep-hypothesis']);
}
