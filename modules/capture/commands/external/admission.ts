import type { CommandContext, FactId, FactSnapshot } from '@mangekyo/kernel';
import { externalRetainedPurposes } from '../../facts/external/selection.ts';
import { readExternalSelection } from '../../views/external-selection.ts';
import { type externalSourceTarget, matchesRoot } from '../../views/external-source.ts';
import { externalSourceId } from '../../views/external-values.ts';
import { captureSourceType, isExternalSourceData, sourceEnvelope, type SourceEnvelope } from '../../views/source.ts';

export async function checkExternalAdmission(ctx: CommandContext, id: FactId, source: SourceEnvelope, purposes: readonly string[]) {
  if (!source.sourceSelectionId || !source.externalId) throw new Error('外部选源不可用。');
  const selection = await readExternalSelection(ctx.read, ctx.learner, source.sourceSelectionId, source.connectorId);
  if (
    !selection ||
    !matchesRoot(selection, source) ||
    selection.selectionEpoch !== source.sourceSelectionEpoch ||
    (await externalSourceId(ctx.learner, selection.id, source.externalId, selection.selectionEpoch)) !== id ||
    !purposes.every(use => externalRetainedPurposes(selection.preset).includes(use))
  )
    throw new Error('外部选源或用途已变更。');
}

export async function readExternalSourceTarget(ctx: CommandContext, target: ReturnType<typeof externalSourceTarget>) {
  const current = await ctx.read.fact(target.id, { mode: 'following' });
  if (current.type !== captureSourceType || current.ref.rev !== target.expectedRev || current.accessEpoch !== target.accessEpoch) {
    throw new Error('外部原件版本或授权已变更。');
  }
  const source = sourceEnvelope(current.value);
  if (!isExternalSourceData(source) || source.sourceSelectionId !== target.selectionId) throw new Error('外部授权来源已变更。');
  return { current, source };
}

export function reviseSourceWrite(current: FactSnapshot, expectedRev: number, envelope: unknown) {
  if (current.type !== captureSourceType || current.ref.rev !== expectedRev) throw new Error('原件版本已变更。');
  const prior = sourceEnvelope(current.value);
  const data = sourceEnvelope(envelope);
  if (!isExternalSourceData(prior) || data.kind !== prior.kind || data.externalId !== prior.externalId ||
      data.sourceSelectionEpoch !== prior.sourceSelectionEpoch || data.sourceRoot?.kind !== prior.sourceRoot?.kind ||
      data.sourceRoot?.id !== prior.sourceRoot?.id || data.sourceSelectionId !== prior.sourceSelectionId ||
      !prior.occurredAt || !data.occurredAt || data.occurredAt < prior.occurredAt ||
      !prior.recordedAt || !data.recordedAt || data.recordedAt < prior.recordedAt) {
    throw new Error('外部原件来源或时间不匹配。');
  }
  return { kind: 'revise' as const, id: current.ref.id, expectedRev: current.ref.rev, data };
}
