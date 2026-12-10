import { defineFact } from '@mangekyo/kernel';
import { orchestratorWatch, orchestratorWatchType } from '../views/orchestrator-watch.ts';

export default defineFact({ type: orchestratorWatchType, schema: { parse: orchestratorWatch } });
