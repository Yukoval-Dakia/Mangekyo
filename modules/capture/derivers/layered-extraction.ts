import { defineDeriver } from '@mangekyo/kernel';
import { layeredExtractionDeriver, layeredExtractionSlot } from '../views/extraction.ts';
import { deriveLayeredExtraction, gatherLayeredExtraction, visualExtractionVersion } from './extraction/layered.ts';

export default defineDeriver({
  name: layeredExtractionDeriver,
  version: visualExtractionVersion,
  slot: layeredExtractionSlot,
  gather: gatherLayeredExtraction,
  derive: deriveLayeredExtraction,
});
