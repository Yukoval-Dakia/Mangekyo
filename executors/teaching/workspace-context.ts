import type { FunctionCall, ProviderTurn } from '@mangekyo/executor-llm-transport';
import type { AgentTurnMessage } from '@mangekyo/executor-agent-platform';
import type { StudyImage } from './workspace-tools.ts';

export type StudyMessage =
  | {role: 'system'; content: string; cache?: 'static' | 'dynamic'}
  | {role: 'user' | 'assistant'; content: string}
  | {role: 'assistant'; tool_calls: FunctionCall[]; providerTurn?: ProviderTurn; content: null}
  | ToolResultMessage;

export type ToolResultMessage = {role: 'tool'; tool_call_id: string; content: string; image?: StudyImage};

const defaultBudget = 48 * 1024;

// Keep provider call/result pairs intact, including signed assistant turns.
// Project only tool payloads, oldest first, without changing the original journal.
export function projectWorkspaceContext(messages: readonly StudyMessage[], previews: Pick<WeakMap<ToolResultMessage, string>, 'get'>, budgetBytes?: number): readonly StudyMessage[];
export function projectWorkspaceContext(messages: AgentTurnMessage[], previews: Pick<WeakMap<Extract<AgentTurnMessage, { role: 'tool' }>, string>, 'get'>, budgetBytes?: number): AgentTurnMessage[];
export function projectWorkspaceContext(
  messages: readonly AgentTurnMessage[],
  previews: Pick<WeakMap<Extract<AgentTurnMessage, { role: 'tool' }>, string>, 'get'>,
  budgetBytes = defaultBudget,
): readonly AgentTurnMessage[] {
  const textBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value, (key, part) => key === 'image' ? undefined : part));
  let bytes = textBytes(messages);
  if (bytes <= budgetBytes) return messages;
  const output = [...messages];
  for (const [index, message] of messages.entries()) {
    if (bytes <= budgetBytes) break;
    if (message.role !== 'tool') continue;
    const content = previews.get(message);
    if (!content || content === message.content) continue;
    const replacement = {...message, content};
    const saved = textBytes(message) - textBytes(replacement);
    if (saved <= 0) continue;
    bytes -= saved;
    output[index] = replacement;
  }
  return output;
}
