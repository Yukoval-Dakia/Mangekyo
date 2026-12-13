import { defineFact } from '@mangekyo/kernel';
import { workspaceEntry, type WorkspaceEntry } from './workspace/entry.ts';

export default defineFact<WorkspaceEntry>({
  type: 'activity.workspaceEntry', schema: { parse: workspaceEntry },
  correctableFields: () => ['/title', '/body', '/tags', '/links', '/answer', '/rubric', '/basis'],
});
