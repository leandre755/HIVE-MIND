/**
 * Defects that make an answer unusable, whatever the model. Anything the caller can repair or
 * execute is not a defect: rejecting it would pay a second model for nothing.
 */

import { readToolArguments } from '../../utils/toolArguments.js';
import type { AdapterChatResult } from '../types.js';

export type ResponseDefect = 'empty_response' | 'invalid_tool_json' | 'unknown_tool';

type AnsweredResponse = Pick<AdapterChatResult, 'content' | 'toolCalls'>;

interface AnsweredRequest {
  readonly messages: readonly unknown[];
  readonly tools?: readonly unknown[];
}

function fieldOf(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined;
}

const functionNameOf = (tool: unknown): unknown => fieldOf(fieldOf(tool, 'function'), 'name');

function toolCallsOf(message: unknown): readonly unknown[] {
  const calls = fieldOf(message, 'tool_calls');
  return Array.isArray(calls) ? calls : [];
}

/**
 * The tools offered change from one message to the next, but a tool already used in the
 * conversation can still be executed.
 */
function executableTools({ messages, tools = [] }: AnsweredRequest): ReadonlySet<unknown> {
  return new Set([...tools, ...messages.flatMap(toolCallsOf)].map(functionNameOf));
}

/** After a tool result, silence means that the action was the answer. */
function mayStaySilent({ messages }: AnsweredRequest): boolean {
  return fieldOf(messages.at(-1), 'role') === 'tool';
}

export function isEmptyResponse({ content, toolCalls }: AnsweredResponse): boolean {
  return !content?.trim() && !toolCalls?.length;
}

export function findResponseDefects(
  response: AnsweredResponse,
  request: AnsweredRequest,
): ResponseDefect[] {
  const defects: ResponseDefect[] = [];
  const calls = response.toolCalls ?? [];
  if (isEmptyResponse(response) && !mayStaySilent(request)) defects.push('empty_response');
  if (calls.some((call) => readToolArguments(call.function.arguments || '').error !== undefined)) {
    defects.push('invalid_tool_json');
  }
  const known = executableTools(request);
  if (calls.some((call) => !known.has(call.function.name))) defects.push('unknown_tool');
  return defects;
}
