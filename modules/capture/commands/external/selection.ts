import type { CommandContext, FactSnapshot, LearnerId } from '@mangekyo/kernel';
import { selectionUses, type SelectionSettings } from '../../facts/external/selection.ts';
import { compact } from '../../views/parse.ts';
import {
  externalSelectionFactId, externalSelectionType, readExternalSelectionRecord, type ExternalSelection, type selectionChange,
} from '../../views/external-selection.ts';

function nextContinuity(value: SelectionSettings & { active: boolean }, learner: LearnerId, epoch: string, previous?: ExternalSelection) {
  const sameRoot = previous?.active && previous.root.kind === value.root.kind && previous.root.id === value.root.id;
  return selectionUses(value, learner).map(use => {
    const existing = sameRoot && previous.continuity.find(entry => entry.id === use.id && entry.purpose === use.purpose);
    return { ...use, sinceEpoch: existing ? existing.sinceEpoch : epoch };
  });
}

export async function changeExternalSelection(ctx: CommandContext, target: ReturnType<typeof selectionChange>, grant?: SelectionSettings) {
  const found = await readExternalSelectionRecord(ctx.read, ctx.learner, target.selectionId, target.connectorId, target.selectionFactId);
  const current = found?.selection ?? null;
  if ((current?.selectionEpoch ?? '0') !== target.expectedEpoch) throw new Error('选源代次已变更。');
  if (current && grant && current.remote !== grant.remote) throw new Error('外部选源不能更改连接方式。');
  const id = found?.id ?? await externalSelectionFactId(ctx.learner, target.selectionId);
  if (!current) {
    if (!grant) throw new Error('找不到选源。');
    const data = { ...grant, active: true };
    return [{
      kind: 'create' as const, id, factType: externalSelectionType, purpose: ['storage'],
      data: { ...data, continuity: nextContinuity(data, ctx.learner, '1') },
    }];
  }
  if (!current.active && !grant) return [];
  const { connectorId, root, preset, remote } = current;
  const base = compact({ id: current.id, connectorId, root, preset, remote });
  let data: SelectionSettings & { active: boolean };
  if (grant) data = { ...grant, active: true };
  else if (target.recipient) {
    const excluded = target.recipient;
    const recipients = current.recipients.filter(use => use.id !== excluded.id || use.purpose !== excluded.purpose);
    if (recipients.length === current.recipients.length) throw new Error('找不到选定的接收方与用途。');
    data = { ...base, recipients, active: true };
  } else data = { ...base, recipients: [], active: false };
  const expectedRev = Number(current.selectionEpoch) as FactSnapshot['ref']['rev'];
  const continuity = nextContinuity(data, ctx.learner, String(expectedRev + 1), current);
  return [{ kind: 'correct' as const, id, expectedRev, data: { ...data, continuity } }];
}
