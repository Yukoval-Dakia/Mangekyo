import { isRecord } from '@mangekyo/kernel';
import type { ToolExecutionOutput, ToolResultArchive } from '@mangekyo/executor-agent-platform';

type ResultMeta = Omit<ToolExecutionOutput, 'content' | 'isError'>;
type Publication = { archive: ToolResultArchive; name: string; step: number };

/** Keep wire bytes stable for delivery ranges, citations and old receipts. Classify before archiving. */
export function teachingToolResult(value: unknown, meta: ResultMeta = {}, publish?: Publication) {
  const content = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  let payload = value;
  if (typeof value === 'string' && value.trimStart().startsWith('{')) {
    try { payload = JSON.parse(value); } catch { /* Plain tool text. */ }
  }
  const isError = isRecord(payload) && (
    payload.ok === false || payload.state === 'rejected' || payload.isError === true || typeof payload.error === 'string'
  );
  const result = publish && !isError
    ? publish.archive.publish(publish.name, publish.step, content, undefined, publish.name === 'run_sandbox' ? 'calc' : 'res')
    : { content };
  return { ...result, ...meta, isError } satisfies ToolExecutionOutput;
}
