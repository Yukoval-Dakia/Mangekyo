import { registerClassroomWorkbookServices } from '../classroom-workbook/index.ts';
import { registerKnowledgeServices } from '../knowledge/index.ts';
import { registerResearchServices } from '../research/index.ts';
import './current-learning-object.ts';
import './hypothesis-object.ts';
import './memory-claims.ts';
import './memory-gateway.ts';
import './memory-network.ts';
import './sessions.ts';

export function registerCompanionServices(): void {}
export function registerAllStudioServices(): void {
  registerKnowledgeServices();
  registerResearchServices();
  registerClassroomWorkbookServices();
  registerCompanionServices();
}

registerAllStudioServices();
