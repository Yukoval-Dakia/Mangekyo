import { defineFact } from '@mangekyo/kernel';
import { companionPersonaSchema, companionPersonaType } from '../persona.ts';

export default defineFact({
  type: companionPersonaType,
  schema: companionPersonaSchema,
});
