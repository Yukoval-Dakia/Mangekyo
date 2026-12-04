export { completedCompanionTurns } from '../../kernel/src/commands/studio-research-reads.ts';
import { isDeepStrictEqual } from 'node:util';
import { createResearchForegroundReader } from '../../modules/companion/research-foreground.ts';
import { confirmedTeachingMethod, learningToolsMethod, methodName, purpose, slotType } from '../host-core/identity.ts';
import { researchReader, whenAvailable } from './research-sources.ts';

export const companionTeachingMethods = [methodName, confirmedTeachingMethod, learningToolsMethod];
export const { newResearchWatermark, readResearchForeground } = createResearchForegroundReader({
  companionTeachingMethods,
  methodName,
  purpose,
  slotType,
  isDeepStrictEqual,
  researchReader: tx => researchReader(tx),
  whenAvailable: run => whenAvailable(run),
});
