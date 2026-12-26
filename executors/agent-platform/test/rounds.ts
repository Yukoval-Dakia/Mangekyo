import type { CompletionTransport, CompletionUsage, FunctionCall } from '@mangekyo/executor-llm-transport';
import {
  ToolRegistry, type AgentSpec, type AgentTurnMessage, type SuspendableOptions, type ToolSpec,
} from '../index.ts';

export const provider = { baseUrl: 'https://api.example.com/v1', model: 'auto/deepseek-v4.1-flash' };
export const text = (content: string) => [{ role: 'user' as const, content }];
export const toolCall = (id: string, name: string, args: Record<string, unknown> = {}): FunctionCall =>
  ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
export const mkTool = (name: string, execute: ToolSpec['execute'], extra: Partial<ToolSpec> = {}): ToolSpec => ({
  name, label: name, description: name, access: 'serial', parameters: {}, execute, ...extra,
});
export const agentSpec = (id: string, tools: ToolRegistry | ToolSpec[], content = 'test',
  extra: Partial<AgentSpec<null, string>> = {}): AgentSpec<null, string> => ({
  id, tools: () => Array.isArray(tools) ? new ToolRegistry({ specs: tools }) : tools,
  buildInitialMessages: () => text(content), finalize: s => s.lastText, ...extra,
});

export function jsonCheckpoint(): SuspendableOptions['checkpointStore'] {
  let pending: unknown;
  return {
    sessionId: 'one', begin: async () => {}, abandon: async () => false, finish: async () => {},
    save: async (_, data) => { pending = JSON.parse(JSON.stringify(data)); },
    take: async () => ({ kind: 'resumed', pending }),
  };
}

type Request = { messages: AgentTurnMessage[]; tools?: { function: { name: string } }[] };
type Reply = string | FunctionCall | FunctionCall[];
type Round = Reply | (() => Reply);

export function toolRounds(
  calls: Round[], usage?: CompletionUsage | CompletionUsage[], content: string | null = 'done', sent: string[] = [],
) {
  const requests: Request[] = [];
  const transport: CompletionTransport = async (_, body, _key, _id, _hooks, { model }) => {
    const reply = requests.length === calls.length ? content : calls[requests.length];
    const charge = Array.isArray(usage) ? usage[requests.length] : usage;
    sent.push(body);
    requests.push(JSON.parse(body));
    if (reply == null) throw new Error('Unexpected extra model round');
    const next = typeof reply === 'function' ? reply() : reply;
    const result = typeof next === 'string' ? { content: next } : { toolCalls: Array.isArray(next) ? next : [next] };
    return { model, ...result, ...(charge && { usage: charge }) };
  };
  const offers = (name: string) => requests.map(req => req.tools?.some(t => t.function.name === name) ?? false);
  return { requests, transport, offers, sent };
}
