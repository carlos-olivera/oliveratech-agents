import { randomUUID } from 'node:crypto';
import {
  Usage,
  type AgentOutputItem,
  type Model,
  type ModelRequest,
  type ModelResponse,
  type StreamEvent,
} from '@openai/agents';

/**
 * Fake model implementing the SDK `Model` interface with scripted turns: no OpenAI key, no network.
 * Each call to getResponse consumes the next step; a step returns the output items of that turn
 * (tool calls, handoff calls or a final assistant message).
 */
export type Step = (req: ModelRequest) => AgentOutputItem[];

export function call(name: string, args: Record<string, unknown> = {}): AgentOutputItem {
  return {
    type: 'function_call',
    callId: `call_${randomUUID().slice(0, 8)}`,
    name,
    arguments: JSON.stringify(args),
    status: 'completed',
  };
}

export function say(text: string): AgentOutputItem {
  return {
    type: 'message',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text }],
  };
}

export const step =
  (...items: AgentOutputItem[]): Step =>
  () =>
    items;

export class ScriptedModel implements Model {
  readonly requests: ModelRequest[] = [];
  constructor(
    private readonly steps: Step[],
    private readonly usagePerCall = { inputTokens: 100, outputTokens: 20 },
  ) {}

  get calls() {
    return this.requests.length;
  }

  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    const next = this.steps.shift();
    const output = next ? next(request) : [say('(fin del guion)')];
    return {
      output,
      usage: new Usage({
        requests: 1,
        inputTokens: this.usagePerCall.inputTokens,
        outputTokens: this.usagePerCall.outputTokens,
        totalTokens: this.usagePerCall.inputTokens + this.usagePerCall.outputTokens,
      }),
      responseId: `resp_${randomUUID().slice(0, 8)}`,
    };
  }

  // eslint-disable-next-line require-yield
  async *getStreamedResponse(): AsyncIterable<StreamEvent> {
    throw new Error('not used');
  }
}

/** Names of the function tools (MCP tools + handoffs) the model was offered in a request. */
export function offeredTools(req: ModelRequest): string[] {
  return [...req.tools.map((t) => t.name), ...req.handoffs.map((h) => h.toolName)].sort();
}
