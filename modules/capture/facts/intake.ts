import { defineFact } from '@mangekyo/kernel';
import { archivedIntake, intakeFactType } from '../views/intake-document.ts';

export default defineFact({ type: intakeFactType, schema: { parse: archivedIntake } });
