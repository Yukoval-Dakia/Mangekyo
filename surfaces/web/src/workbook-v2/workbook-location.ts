import { readableDiagram } from './QuestionDiagram';
import { filterFocused } from './sitting-draft';
import type { WorkbookV2Detail } from './types';

export function setPaperUrlAttempt(attemptId?: string) {
  const url = new URL(location.href);
  if (attemptId) url.searchParams.set('attempt', attemptId);
  else url.searchParams.delete('attempt');
  url.searchParams.delete('attemptRev');
  url.searchParams.delete('item');
  history.replaceState(history.state, '', url);
}

export function resolveWorkbookLocation(paper: WorkbookV2Detail, search: string) {
  const params = new URLSearchParams(search);
  const requestedItem = params.get('item');
  const selected = paper.attempts?.find(a => a.id === params.get('attempt'));
  if ((params.has('attempt') && !selected) ||
      (params.has('attemptRev') && (!selected?.rev || String(selected.rev) !== params.get('attemptRev')))) {
    return { error: '这次作答已变更或无法打开，请从学习记录重新选择。' };
  }
  const history = filterFocused(selected?.questions ?? [], selected?.focusIds);
  if ((selected ? history : paper.questions).some(q => q.kind !== 'bank' && !readableDiagram(q.diagramOverlay))) {
    return { error: '原题底图不完整，请重新读取试卷后作答。' };
  }
  const index = history.findIndex(q => q.id === requestedItem);
  if (params.has('item') && index === -1) return { error: '这道原题当前无法打开。' };
  return { selected, requestedItem, index: Math.max(0, index) };
}
