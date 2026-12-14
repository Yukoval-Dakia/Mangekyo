import { AgentError } from '@mangekyo/executor-agent-platform';
import { TeachingError } from '@mangekyo/executor-llm-transport';

// An unconfirmed dispatch must not enter the Agent's mid-flow model retry path.
export class UncertainEffect extends AgentError {
  constructor(readonly transport: boolean) {
    super('effect_unconfirmed', messages.unconfirmed);
  }
}

export class ChangedEvidence extends Error {}
export class WorkspaceAccessClosed extends TeachingError {
  constructor() { super('provider_configuration', messages.workspace); }
}

export const terminalRecoveryFailure = '执行器恢复后仍无法完成本轮教学。可开始新会话。';

const messages = {
  length: '模型回复被长度限制截断，请缩小范围或继续提问。',
  workspace: '这个模型的学习工作区访问已关闭。请开始新会话。',
  transport: '这次模型调用未能完成。',
  model: '请检查当前模型的配置和可用性。',
  evidence: '作答依据已变化，本轮结果无法使用。',
  unconfirmed: '还没确认这次生成的结果，已暂停自动重试。',
  failed: '本轮没有顺利完成。',
};

// Only known categories cross the session boundary, never provider text or request IDs.
export function turnFailureView(failure: { status: 'failed' | 'unknown'; code?: string; message: string }) {
  const { status, message } = failure;
  const code = failure.code === 'transport_error' ? 'transport' : failure.code;
  const kind = status === 'unknown' ? (code === 'transport' ? 'transport' : 'unconfirmed')
    : code && Object.hasOwn(messages, code) ? code as keyof typeof messages
    : message === messages.length ? 'length' : 'failed';
  return { failureKind: kind, error: messages[kind] };
}

export function classifyTeachingFailure(error: unknown) {
  // The companion skill translates AgentError to TeachingError, keeping the dispatch refusal as cause.
  const agent = error instanceof TeachingError && error.cause instanceof AgentError ? error.cause : error;
  if (agent instanceof UncertainEffect) {
    const code = agent.transport ? 'transport' : 'unconfirmed';
    return { status: 'unknown' as const, code, message: messages[code] };
  }
  const cause = agent instanceof AgentError ? agent.cause : agent;
  if (cause instanceof ChangedEvidence || cause instanceof WorkspaceAccessClosed) {
    const code = cause instanceof ChangedEvidence ? 'evidence' : 'workspace';
    return { status: 'failed' as const, code, message: messages[code] };
  }
  if (!(error instanceof TeachingError)) return null;
  const code = error.code === 'provider_incomplete' ? 'length'
    : error.code === 'provider_configuration' || error.code === 'provider_unavailable' ? 'model'
    : error.code === 'provider_timeout' ? 'transport' : 'failed';
  return { status: 'failed' as const, code, message: messages[code] };
}
