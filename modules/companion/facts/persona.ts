import { defineFact } from '@mangekyo/kernel';
import { companionPersonaSchema, companionPersonaType } from '../views/persona.ts';

export default defineFact({
  type: companionPersonaType,
  schema: companionPersonaSchema,
});
