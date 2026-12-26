import type { Db, Json } from '@mangekyo/kernel/host-api';
import { externalLearningReader, externalSelectionWitness } from '@mangekyo/module-capture/views/external-selection';
import { prepareExternalIngest } from '@mangekyo/module-capture/views/external-source';
import { captureSourceCommand } from '@mangekyo/module-capture/views/source';
import { openStudioExternalSourceHost } from '../../../core/external-source-host.ts';
import { studioLearner } from '../../../core/identity.ts';
import { loadStudioTestModules, studioTestCommands } from '../modules.ts';

export function preparePageIngest(
  selection: Parameters<typeof prepareExternalIngest>[0], title: string, lastEditedTime: string,
  paragraphs: [id: string, text: string][],
) {
  return prepareExternalIngest(selection, {
    root: selection.root, resourceId: selection.root.id, dispatch: externalSelectionWitness(selection),
    title, lastEditedTime,
    blocks: paragraphs.map(([id, text]) => ({ id, parentId: null, text, body: { type: 'paragraph', data: {} } })),
  }, lastEditedTime, selection.connectorId);
}

export async function selectedSource(db: Db, model?: string) {
  const mods = await loadStudioTestModules('capture', 'companion', 'content');
  const [capture] = mods;
  const externalHost = openStudioExternalSourceHost(db, capture);
  const connector = externalHost.registry.list().find(c => c.descriptor.kind === 'source')!;
  const connectorId = connector.descriptor.id;
  const { sendAs } = studioTestCommands(db, mods, 'ext-guard', 'storage');
  const pageId = '11111111-1111-1111-1111-111111111111';
  const blockId = '22222222-2222-2222-2222-222222222222';
  const recipientA = externalLearningReader.id;

  const sel = {
    learner: studioLearner,
    id: 'ext-sel-1',
    connectorId,
    selectionEpoch: '1',
    active: true,
    root: { kind: 'page' as const, id: pageId },
    preset: 'learning' as const,
    recipients: [{ id: recipientA, purpose: 'learning' }, ...(model ? [{ id: model, purpose: 'teaching' }] : [])],
    continuity: [
      { id: studioLearner, purpose: 'storage', sinceEpoch: '1' },
      { id: recipientA, purpose: 'learning', sinceEpoch: '1' },
    ],
  };
  const grant = (expectedEpoch: string, selection = sel) => externalHost.mutate!(connectorId, 'grant', {
    requestId: `grant-${selection.id}-${expectedEpoch}`, deletionWatermark: '0',
    selectionId: selection.id, expectedEpoch,
    root: selection.root, preset: selection.preset, recipients: selection.recipients,
  });
  await grant('0');
  const ingest = await preparePageIngest(sel, '外部受控笔记', '2026-12-01T08:00:00.000Z', [[blockId, '保密公式 E=mc^2']]);
  await sendAs(captureSourceCommand, 'ingest-1', ingest as unknown as Json, 'learner', 'storage');
  return { externalHost, connector, connectorId, grant, sendAs, pageId, blockId, recipientA, sel, ingest };
}
