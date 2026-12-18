import { useEffect, useRef, useState } from 'react';
import { formatLearnerError, submissionId, type StudyAttachment } from '../api';
import type { useConversation } from '../conversation';
import type { Route } from '../model-route';
import { submitIntake } from '../ui/UnifiedCaptureSheet';

export const isTurnOnlySession = (input: { source?: unknown; attachment?: unknown; session?: unknown; turn?: unknown }): boolean =>
  [input.source, input.attachment, input.session, input.turn].some(v => {
    const o = v as { turnOnly?: boolean; privacyProfile?: string; purposePreset?: string; selection?: { once?: boolean } } | undefined;
    return Boolean(o?.turnOnly || o?.privacyProfile === 'turn_only' || o?.purposePreset === 'turn_only' || o?.selection?.once);
  });

export function usePrivateTurn(start: ReturnType<typeof useConversation>['start'], exploration = false) {
  const [binding, setBinding] = useState(false);
  const [bindingError, setBindingError] = useState('');
  const bindingRequest = useRef<{ text: string; id: string; controller: AbortController } | null>(null);
  useEffect(() => () => bindingRequest.current?.controller.abort(), []);

  // 服务端只从受限材料绑定首轮用途。普通 /answers 即使关闭工具也不会获得仅本轮隔离。
  async function startPrivateTurn(text: string, canBindQuestion: boolean, route: Route | undefined) {
    if (!canBindQuestion || !route?.accountRevision) {
      setBindingError('请在已确认模型账号的空白对话中使用「只聊这一轮」。');
      return false;
    }
    setBinding(true);
    setBindingError('');
    try {
      if (bindingRequest.current?.text !== text) {
        bindingRequest.current = { text, id: submissionId(), controller: new AbortController() };
      }
      const { id, controller } = bindingRequest.current;
      const saved = await submitIntake({
        id, purposePreset: 'turn_only', extraction: 'local', title: '仅本轮提问', question: true,
        text, files: [], signal: controller.signal,
      });
      if (controller.signal.aborted) return false;
      if (saved.purposePreset !== 'turn_only' || !saved.fullText) throw new Error('未确认仅本轮材料，问题没有发送。');
      const bound: StudyAttachment = {
        id: saved.id, title: saved.title, text: saved.fullText, mode: 'ask', ...(exploration && { exploration: true }),
      };
      const sent = await start(text, bound, [], route);
      if (sent) bindingRequest.current = null;
      return sent;
    } catch (error) {
      setBindingError(formatLearnerError(error, '仅本轮材料尚未确认，问题没有发送。'));
      return false;
    } finally {
      setBinding(false);
    }
  }

  return { binding, setBinding, bindingError, setBindingError, startPrivateTurn };
}
