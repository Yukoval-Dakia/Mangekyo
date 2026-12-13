import { api, submissionId } from './api';
import { runOptimisticUndoAction } from './ui';
import { defineWindowEvent } from './ui/event-bus';

const changed = defineWindowEvent('mangekyo:standing-directives-changed');
export const directivePath = '/research/standing-directives';

export function subscribeDirectives(reload: () => void) {
  const refresh = () => reload();
  window.addEventListener(changed.name, refresh);
  return () => window.removeEventListener(changed.name, refresh);
}

export function postDirective<T>(body: object) {
  return api<T>(directivePath, { method: 'POST', body: { ...body, requestId: submissionId() } });
}

export function changeStandingDirective(body: object, successMessage: string) {
  return runOptimisticUndoAction({
    pendingMessage: '正在更新嘱托…', successMessage,
    execute: async () => {
      const result = await postDirective<{ undo_token: string }>(body);
      changed.dispatch();
      return result;
    },
    getUndoToken: result => result.undo_token,
    onUndo: async undo_token => {
      await postDirective({ action: 'undo', undo_token });
      changed.dispatch();
    },
  });
}
