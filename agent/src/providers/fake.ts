/**
 * Deterministic fake provider. It depends only on the committed model context
 * carried by ModelRequest: no network, randomness or wall clock.
 */

import type {
  ModelMessage,
  ModelRequest,
  ModelResponse,
  Provider,
  ToolCall,
} from '../types.ts';
import { KernelError } from '../types.ts';

function intentId(turn: number): string {
  return `fake-${turn}-1`;
}

function findIntent(messages: readonly ModelMessage[], turn: number): {
  readonly index: number;
  readonly call: ToolCall;
} | null {
  const id = intentId(turn);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== 'assistant') continue;
    const call = message.calls.find((item) => item.id === id);
    if (call !== undefined) return { index, call };
  }
  return null;
}

function findToolResult(messages: readonly ModelMessage[], callId: string): ModelMessage | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'tool' && message.callId === callId) return message;
  }
  return null;
}

function errorCodeOf(result: ModelMessage & { role: 'tool' }): string {
  const colon = result.text.indexOf(':');
  if (colon > 0) return result.text.slice(0, colon).trim();
  return result.status;
}

function supplementsFor(
  messages: readonly ModelMessage[],
  intentIndex: number,
  turnInputText: string,
): string[] {
  let turnStart = -1;
  for (let index = intentIndex - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'user' && message.text === turnInputText) {
      turnStart = index;
      break;
    }
  }
  if (turnStart < 0) return [];
  // The turn's initial input and the step-1 interjections form one contiguous
  // user-message run. Walk back to its start so duplicated texts do not hide a
  // supplement.
  while (turnStart > 0 && messages[turnStart - 1].role === 'user') {
    turnStart -= 1;
  }
  const supplements: string[] = [];
  for (let index = turnStart + 1; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role === 'user') supplements.push(message.text);
  }
  return supplements;
}

export class FakeProvider implements Provider {
  readonly id = 'fake';

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.signal.aborted) {
      throw new KernelError('TOOL_CANCELED', 'fake provider canceled');
    }
    const intent = findIntent(request.messages, request.turn);
    if (intent === null) {
      const call: ToolCall = request.turnInput.text.startsWith('read:')
        ? {
            id: intentId(request.turn),
            name: 'read_file',
            args: { path: request.turnInput.text.slice('read:'.length) },
          }
        : {
            id: intentId(request.turn),
            name: 'echo',
            args: { text: request.turnInput.text },
          };
      return {
        text: '',
        calls: [call],
      };
    }

    const result = findToolResult(request.messages, intent.call.id);
    if (result === null || result.role !== 'tool') {
      throw new KernelError(
        'FAKE_STATE_INVARIANT',
        'fake tool intent exists without a committed result; the driver must settle it first',
      );
    }

    let text: string;
    if (result.status === 'ok') {
      text = `总结：${result.text}`;
    } else {
      text = `总结：工具未成功（${errorCodeOf(result)}）`;
    }
    const supplements = supplementsFor(request.messages, intent.index, request.turnInput.text);
    if (supplements.length > 0) {
      text += `\n补充：${supplements.join(' | ')}`;
    }
    if (request.signal.aborted) {
      throw new KernelError('TOOL_CANCELED', 'fake provider canceled before response');
    }
    return { text, calls: [] };
  }
}