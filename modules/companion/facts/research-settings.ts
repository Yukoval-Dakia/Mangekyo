import { defineFact } from '@mangekyo/kernel';
import { researchSettings, researchSettingsType } from '../views/research.ts';

export default defineFact({ type: researchSettingsType, schema: { parse: researchSettings } });
