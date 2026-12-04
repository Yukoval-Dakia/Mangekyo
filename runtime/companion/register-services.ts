import { registerClassroomWorkbookServices } from '../classroom-workbook/index.ts';
import { registerKnowledgeServices } from '../knowledge/index.ts';
import { registerResearchServices } from '../research/index.ts';
import './current-learning-object.ts';
import './hypothesis-object.ts';
import './memory-claims.ts';
import './memory-gateway.ts';
import './memory-network.ts';
import './sessions.ts';

/** Ensures Tier 4 companion cross-domain services are bound. */
export function registerCompanionServices(): void {}

/** Registers all cross-domain runtime services across Tiers 1-4. */
export function registerAllStudioServices(): void {
  registerKnowledgeServices();
  registerResearchServices();
  registerClassroomWorkbookServices();
  registerCompanionServices();
}

registerAllStudioServices();
