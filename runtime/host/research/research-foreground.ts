export { completedCompanionTurns } from './research-reads.ts';
import { isDeepStrictEqual } from 'node:util';
import { createResearchForegroundReader } from './research-foreground-reader.ts';
import { confirmedTeachingMethod, learningToolsMethod, methodName, purpose, slotType } from '../core/identity.ts';
import { researchReader, whenAvailable } from './research-sources.ts';

export const companionTeachingMethods = [methodName, confirmedTeachingMethod, learningToolsMethod];
export const { newResearchWatermark, readResearchForeground } = createResearchForegroundReader({
  companionTeachingMethods, methodName, purpose, slotType, isDeepStrictEqual, researchReader, whenAvailable,
});
