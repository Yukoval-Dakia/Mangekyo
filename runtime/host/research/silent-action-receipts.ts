import {
  isRecord, listEffectRows, readable, snapshotFactReaders,
  type Db, type FactSnapshot, type LearnerId, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { AssetBasisError, checkQuestionTeachingSources } from '@mangekyo/module-content/views/asset-contract';
import {
  projectSilentActionReceipt, silentActionCandidates, silentCompletionLabels, silentMaintenanceLabel,
  silentReceiptWeekMs, summarizeSilentActionReceipts, type SilentBasisRef,
} from '@mangekyo/module-plan/views/silent-action-receipts';
import { createExternalSourceReader, externalSourceReadScope } from '../core/external-source-host.ts';
import { readSilentActionGate } from '../core/silent-action-effects.ts';

const labels = [silentMaintenanceLabel, ...Object.values(silentCompletionLabels)];

function basisTitle({ value }: FactSnapshot) {
  if (!isRecord(value)) return null;
  const title = value.title ?? value.name ?? (isRecord(value.paper) ? value.paper.title : undefined);
  return typeof title === 'string' ? title.replace(/\s+/g, ' ').trim().slice(0, 80) || null : null;
}

export function openSilentActionReceipts(
  db: Db, learner: LearnerId, carePaused?: (tx: ReadTransaction) => Promise<boolean>,
) {
  return () => externalSourceReadScope(db, learner, { readOnly: true }).read(async (tx, check) => {
    const now = Date.now();
    const gate = await readSilentActionGate(tx, now);
    const careActive = gate.careActive || Boolean(await carePaused?.(tx));
    const paused = careActive || gate.disabled;
    const rows = await listEffectRows(tx, { labels, state: 'done', order: 'ended_desc' });
    const readers = snapshotFactReaders(tx);
    const storage = createExternalSourceReader(tx, { purpose: 'storage', check, remoteOnly: true, base: readers('storage', () => true) });
    const teaching = createExternalSourceReader(tx, { purpose: 'teaching', check, remoteOnly: true, base: readers('teaching', () => true) });
    const checked = new Map<string, Promise<FactSnapshot | undefined>>();
    const reopen = (purpose: string, basis: SilentBasisRef) => {
      const key = JSON.stringify([purpose, basis.id, basis.rev, basis.accessEpoch]);
      const prior = checked.get(key);
      if (prior) return prior;
      const reader = purpose === 'storage' ? storage : teaching;
      const fact = readable(async () => {
        const opened = await reader.reopen({ ...basis, mode: 'pinned' });
        if (purpose === 'teaching') {
          await checkQuestionTeachingSources(reader, { basis: [
            { id: basis.id, rev: basis.rev, epoch: basis.accessEpoch, type: opened.type },
          ] });
        }
        return opened;
      }).catch((error: unknown) => error instanceof AssetBasisError ? undefined : Promise.reject(error));
      checked.set(key, fact);
      return fact;
    };
    const entries = [];
    let lastVisibleAt = -1;
    for (const candidate of rows.flatMap(silentActionCandidates)) {
      if (candidate.at > now || (paused && candidate.at >= gate.careStartedAt)) continue;
      if (candidate.at < now - silentReceiptWeekMs && candidate.at <= lastVisibleAt) continue;
      const facts = [];
      for (const basis of candidate.basis) {
        const fact = await reopen(candidate.purpose, basis);
        if (!fact) break;
        facts.push(fact);
      }
      const receipt = projectSilentActionReceipt(candidate, facts.map(basisTitle));
      if (receipt) {
        lastVisibleAt = Math.max(lastVisibleAt, candidate.at);
        entries.push({ candidate, receipt });
      }
    }
    return {
      ...summarizeSilentActionReceipts(entries, now, paused, gate.careStartedAt),
      carePaused: careActive, researchDisabled: gate.disabled,
    };
  });
}
