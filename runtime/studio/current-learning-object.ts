import { projectCurrentLearningObject } from '../../modules/companion/current-learning-object.ts';
import { purpose } from './identity.ts';
import { resolveSource } from './source-read.ts';
import { openWorkbookDiagnosisSource } from './workbook-diagnosis.ts';

export { currentObjectAlias, type OpenedCurrentLearningObject } from '../../modules/companion/current-learning-object.ts';
export function readCurrentLearningObject(...args: Parameters<typeof projectCurrentLearningObject> extends [unknown, ...infer Args] ? Args : never) {
  return projectCurrentLearningObject({ purpose, openAttempt: openWorkbookDiagnosisSource,
    openPage: (tx, ref, access) => resolveSource(tx, ref, { recipient: 'workspace', ...access }) }, ...args);
}
