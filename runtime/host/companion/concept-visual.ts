import type { FactSnapshot } from '@mangekyo/kernel/host-api';
import type { workspaceRecordPage } from '@mangekyo/module-activity/views/workspace';
import { assetType, parseAsset } from '@mangekyo/module-content/views/asset-contract';
import { conceptVisualEnhancementFor } from '@mangekyo/module-plan/views/concept-visual';
import { compileConceptArtifact } from '../../../surfaces/shared/presentation/concept-visual.ts';

export function enhanceRecordPage(page: ReturnType<typeof workspaceRecordPage>, fact: FactSnapshot) {
  const { id, rev } = fact.ref;
  const embedded = fact.type === assetType ? parseAsset(fact.value).blocks.find(b => b.body.kind === 'interaction')?.body : undefined;
  const artifact = embedded?.kind === 'interaction' ? compileConceptArtifact(embedded.view) : undefined;
  const conceptVisual = artifact
    ? { source: 'embedded-artifact' as const, objectRef: { id, rev }, artifact }
    : conceptVisualEnhancementFor({ id, rev, title: page.title, text: page.text });
  return conceptVisual ? { ...page, conceptVisual } : page;
}
