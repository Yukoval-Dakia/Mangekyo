import type { Db } from '../../../../kernel/src/host-api.ts';
import { openCapturePapers } from '../../../classroom-workbook/capture-papers.ts';
import { openWorkbook } from '../../../classroom-workbook/workbook.ts';
import { createStudioCommandHooks } from '../../../host-core/command-hooks.ts';
import { openIntake } from '../../../host-core/intake.ts';
import { loadStudioTestModules } from '../modules.ts';
import { startStudioHttp } from '../fixtures/studio-http.ts';

export async function openActivityCaptureStudio(db: Db) {
  const [activity, capture, content] = await loadStudioTestModules('activity', 'capture', 'content');
  const capturePapers = openCapturePapers(db, capture, activity, createStudioCommandHooks());
  const workbook = openWorkbook(db, activity);
  const studio = await startStudioHttp(db, { workbook, capturePapers, intake: openIntake(db, capture, content) });
  return { activity, capture, content, capturePapers, papers: capturePapers, workbook, studio };
}
