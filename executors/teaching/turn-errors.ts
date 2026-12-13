import { TeachingError } from '@mangekyo/executor-llm-transport';

export class UncertainEffect extends Error {
  constructor(requestId: string | null) {
    super('还没确认这次生成的结果，已暂停自动重试。' + (requestId ? '查询编号 ' + requestId : ''));
  }
}

export class ChangedEvidence extends Error {}

export const terminalRecoveryFailure = '执行器恢复后仍无法完成本轮教学。可开始新会话。';

export function classifyTeachingFailure(error: unknown): { status: 'failed' | 'unknown'; message: string } | null {
  if (error instanceof UncertainEffect) return { status: 'unknown', message: error.message };
  if (error instanceof ChangedEvidence) return { status: 'failed', message: '作答依据已变化，本轮结果无法使用。' };
  if (error instanceof TeachingError) return { status: 'failed', message: error.message };
  return null;
}
