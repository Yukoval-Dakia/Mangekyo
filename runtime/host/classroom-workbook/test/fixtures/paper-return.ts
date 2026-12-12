import { factId } from '@mangekyo/kernel/host-api';
import { digest } from '../../../../../executors/document-extraction/original.ts';
import { stableId } from '../../../core/identity.ts';
import { loadStudioTestModules, studioTestCommands } from '../../../companion/test/modules.ts';
import type { openCapturePapers } from '../../capture-papers.ts';
import type { PaperProcessPage } from '@mangekyo/module-capture/views/paper-process';

export const at = '2026-12-01T12:00:00.000Z';
export const id = (name: string) => factId(stableId('man56-paper-async', name));
export const sampleBytes = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 \x18\x00\x00\x00fake-paper-image', 'binary');
export const sampleSha = digest(sampleBytes);
export const sampleOriginal = { name: 'page-1.webp', mediaType: 'image/webp' as const, size: sampleBytes.length, sha256: sampleSha };

export function makeReadyProcess(sha256: string): PaperProcessPage {
  return {
    page: 1, sha256, width: 400, height: 300, state: 'ready',
    questions: [{
      index: 1, number: '1', audits: [],
      steps: [{
        text: '2', ink: 'student', trace: 'clear', changesConclusion: false, downstreamResolves: false,
        evidenceCropRef: { sha256, page: 1, bbox: [10, 10, 80, 80] },
      }],
    }],
  };
}

export async function seedIssuedPaper(db: Parameters<typeof openCapturePapers>[0]) {
  const [activity, capture] = await loadStudioTestModules('activity', 'capture');
  const { send } = studioTestCommands(db, [activity, capture], 'man56-paper', 'storage');
  const paper = id('workbook');
  await send('activity.saveWorkbookPaper', 'workbook', {
    id: paper,
    data: {
      title: '异步拍回试卷', materialId: null, savedAt: at,
      questions: [{ id: 'q1', kind: 'numeric', prompt: '1 + 1 = ?', answer: 2, tolerance: 0, unit: null }],
    },
  });
  const issued = await send('capture.issuePaper', 'issue', {
    source: { id: paper, rev: 1 }, epoch: '0', layout: { lines: 60, columns: 80 },
  });
  return { activity, capture, issuanceId: issued.wrote[0]!.id };
}
