import { projectCurrentLearningObject } from '../../modules/companion/current-learning-object.ts';
import { registerStudioService } from '../host-core/context.ts';
import { purpose } from '../host-core/identity.ts';
import { resolveSource } from '../knowledge/source-read.ts';
import { openWorkbookDiagnosisSource } from '../classroom-workbook/workbook-diagnosis.ts';

export { currentObjectAlias, type OpenedCurrentLearningObject } from '../../modules/companion/current-learning-object.ts';

export function readCurrentLearningObject(...args: Parameters<typeof projectCurrentLearningObject> extends [unknown, ...infer Args] ? Args : never) {
  return projectCurrentLearningObject(
    {
      purpose,
      openAttempt: openWorkbookDiagnosisSource,
      openPage: (tx, ref, access) => resolveSource(tx, ref, { recipient: 'workspace', ...access }),
    },
    ...args,
  );
}

registerStudioService('readCurrentLearningObject', (tx, ...args) =>
  readCurrentLearningObject(tx, ...(args as Parameters<typeof readCurrentLearningObject> extends [unknown, ...infer Rest] ? Rest : never)));
