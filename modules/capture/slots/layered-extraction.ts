import { defineSlot, factId } from '@mangekyo/kernel';
import { layeredExtractionSlot } from '../views/extraction.ts';
import { captureSourceType } from '../views/source.ts';

export default defineSlot({
  type: layeredExtractionSlot,
  key: ({ sourceId }: { readonly sourceId: string }) => factId(sourceId),
  policy: 'eager',
  triggers: [{ kind: 'fact', factType: captureSourceType }],
});
