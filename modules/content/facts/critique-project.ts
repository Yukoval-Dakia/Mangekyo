import { defineFact } from '@mangekyo/kernel';
import { parseStudioProject, studioProjectType } from '../views/critique-project.ts';

export default defineFact({ type: studioProjectType, schema: { parse: parseStudioProject } });
