import type Anthropic from '@anthropic-ai/sdk'

import type { SendMessage } from './model-client'
import { KakaoDesktopError } from './types'

/**
 * The fallback model behind OpenRouter's OpenAI-compatible chat completions, used while the
 * Anthropic subscription is rate limited. It speaks the Messages shapes the agent already uses:
 * the request is translated to a chat request and the answer back into content blocks, so the
 * agent loop and every check on its actions stay the same.
 */
export const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions'
export const DEFAULT_FALLBACK_MODEL = '~openai/gpt-sol-latest'
export const DEFAULT_FALLBACK_EFFORT = 'high'

/** A non-2xx answer from OpenRouter, with its status so a caller can tell a rate limit or outage from a bad request. */
export class OpenRouterHttpError extends KakaoDesktopError {
  readonly status: number

  constructor(status: number, body: string) {
    super(`OpenRouter answered ${status}: ${body.slice(0, 300)}`, 'model_error')
    this.status = status
  }
}

export interface OpenRouterOptions {
  apiKey: string
  model: string
  effort: string
  fetch?: (url: string, init: RequestInit) => Promise<Response>
}

type ChatPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }
interface ChatToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}
type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | ChatPart[] }
  | { role: 'assistant'; content: string | null; tool_calls?: ChatToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string }
interface ChatTool {
  type: 'function'
  function: { name: string; description?: string; parameters: Record<string, unknown>; strict?: boolean }
}
export interface ChatRequest {
  model: string
  messages: ChatMessage[]
  tools: ChatTool[]
  tool_choice: 'auto'
  max_tokens: number
  reasoning: { effort: string }
}
interface ChatResponse {
  id?: string
  model?: string
  choices?: { message?: { content?: string | null; tool_calls?: ChatToolCall[] }; finish_reason?: string }[]
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } }
  error?: { message?: string }
}

/** The computer toolset as one function; its `action` is the name of the toolset member the agent runs. */
const COMPUTER_FUNCTION = 'computer'
const point = { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 }
const COMPUTER_TOOL: ChatTool = {
  type: 'function',
  function: {
    name: COMPUTER_FUNCTION,
    description:
      'Operate the screen. Coordinates are [x, y] pixels of the latest screenshot, whose size the task states. Actions other than screenshot, zoom and cursor_position answer OK; take a screenshot to see their effect. text is what to type, the key or combination for key and hold_key (xdotool names such as Escape, BackSpace, Down, ctrl+a), or the modifier keys held during a click or scroll.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'screenshot',
            'zoom',
            'left_click',
            'right_click',
            'middle_click',
            'double_click',
            'triple_click',
            'left_click_drag',
            'mouse_move',
            'left_mouse_down',
            'left_mouse_up',
            'cursor_position',
            'scroll',
            'type',
            'key',
            'hold_key',
            'wait',
          ],
        },
        coordinate: { ...point, description: 'Where to click, move, scroll, or where a drag ends.' },
        start_coordinate: { ...point, description: 'Where left_click_drag starts.' },
        region: {
          type: 'array',
          items: { type: 'number' },
          minItems: 4,
          maxItems: 4,
          description: 'zoom: [x0, y0, x1, y1].',
        },
        text: { type: 'string' },
        scroll_direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        scroll_amount: { type: 'integer', description: 'Wheel clicks (default 3).' },
        duration: { type: 'number', description: 'Seconds, for wait and hold_key.' },
        repeat: { type: 'integer', description: 'How many times key presses the key.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
}

export function openRouterSender(opts: OpenRouterOptions): SendMessage {
  const post = opts.fetch ?? fetch
  return async (params, signal) => {
    const res = await post(OPENROUTER_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${opts.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(toChatRequest(params, opts.model, opts.effort)),
      signal,
    })
    const text = await res.text()
    if (!res.ok) throw new OpenRouterHttpError(res.status, text)
    let body: ChatResponse
    try {
      body = JSON.parse(text) as ChatResponse
    } catch {
      throw new KakaoDesktopError('OpenRouter answered with invalid JSON.', 'model_error')
    }
    return fromChatResponse(body)
  }
}

export function toChatRequest(
  params: Anthropic.MessageCreateParamsNonStreaming,
  model: string,
  effort: string,
): ChatRequest {
  const system =
    typeof params.system === 'string' ? params.system : (params.system ?? []).map((b) => b.text).join('\n\n')
  const messages: ChatMessage[] = system ? [{ role: 'system', content: system }] : []
  for (const m of params.messages) {
    if (m.role === 'assistant') messages.push(assistantMessage(m.content))
    else messages.push(...userMessages(m.content))
  }
  return {
    model,
    messages,
    tools: (params.tools ?? []).map(chatTool),
    tool_choice: 'auto',
    max_tokens: params.max_tokens,
    reasoning: { effort },
  }
}

function chatTool(tool: Anthropic.ToolUnion): ChatTool {
  if (tool.type === 'computer_toolset_20260801') return COMPUTER_TOOL
  if ('input_schema' in tool) {
    const custom = tool as Anthropic.Tool
    return {
      type: 'function',
      function: {
        name: custom.name,
        description: custom.description,
        parameters: custom.input_schema as Record<string, unknown>,
        ...(custom.strict ? { strict: true } : {}),
      },
    }
  }
  throw new KakaoDesktopError(`The fallback model has no counterpart for the tool ${tool.type}.`, 'model_error')
}

type ToolsetBlock = { toolset_name?: string | null }

function assistantMessage(content: string | Anthropic.ContentBlockParam[]): ChatMessage {
  if (typeof content === 'string') return { role: 'assistant', content }
  const text = content
    .flatMap((b) => (b.type === 'text' ? [b.text] : []))
    .join('\n')
    .trim()
  const calls: ChatToolCall[] = content.flatMap((b) => {
    if (b.type !== 'tool_use') return []
    const computer = (b as ToolsetBlock).toolset_name === 'computer'
    const input = (b.input ?? {}) as Record<string, unknown>
    return [
      {
        id: b.id,
        type: 'function' as const,
        function: {
          name: computer ? COMPUTER_FUNCTION : b.name,
          arguments: JSON.stringify(computer ? { action: b.name, ...input } : input),
        },
      },
    ]
  })
  return { role: 'assistant', content: text || null, ...(calls.length > 0 ? { tool_calls: calls } : {}) }
}

/**
 * Tool results become tool messages, which carry text only, so the images they return (screenshots,
 * zooms) follow in one user message, after every tool message of the turn, as chat requests require.
 */
function userMessages(content: string | Anthropic.ContentBlockParam[]): ChatMessage[] {
  if (typeof content === 'string') return [{ role: 'user', content }]
  const out: ChatMessage[] = []
  const parts: ChatPart[] = []
  for (const block of content) {
    if (block.type === 'tool_result') {
      const blocks =
        typeof block.content === 'string' ? [{ type: 'text' as const, text: block.content }] : (block.content ?? [])
      const text = blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n')
      const images = blocks.filter((b): b is Anthropic.ImageBlockParam => b.type === 'image')
      const body = text || (images.length > 0 ? 'The image follows in the next message.' : 'OK')
      out.push({ role: 'tool', tool_call_id: block.tool_use_id, content: block.is_error ? `Error: ${body}` : body })
      if (images.length > 0) {
        parts.push(
          { type: 'text', text: `Image returned by tool call ${block.tool_use_id}:` },
          ...images.map(imagePart),
        )
      }
    } else if (block.type === 'text') {
      parts.push({ type: 'text', text: block.text })
    } else if (block.type === 'image') {
      parts.push(imagePart(block))
    }
  }
  if (parts.length > 0) out.push({ role: 'user', content: parts })
  return out
}

function imagePart(block: Anthropic.ImageBlockParam): ChatPart {
  const { source } = block
  if (source.type === 'base64') {
    return { type: 'image_url', image_url: { url: `data:${source.media_type};base64,${source.data}` } }
  }
  if (source.type === 'url') return { type: 'image_url', image_url: { url: source.url } }
  throw new KakaoDesktopError(`The fallback model cannot take an image from a ${source.type} source.`, 'model_error')
}

export function fromChatResponse(res: ChatResponse): Anthropic.Message {
  if (res.error) throw new KakaoDesktopError(`OpenRouter error: ${res.error.message ?? 'unknown'}`, 'model_error')
  const choice = res.choices?.[0]
  if (!choice?.message) throw new KakaoDesktopError('OpenRouter answered without a choice.', 'model_error')
  const { message } = choice
  const content: unknown[] = []
  if (message.content?.trim()) content.push({ type: 'text', text: message.content, citations: null })
  for (const call of message.tool_calls ?? []) content.push(toolUse(call))
  const stop: Anthropic.StopReason = content.some((b) => (b as { type: string }).type === 'tool_use')
    ? 'tool_use'
    : choice.finish_reason === 'length'
      ? 'max_tokens'
      : choice.finish_reason === 'content_filter'
        ? 'refusal'
        : 'end_turn'
  const cached = res.usage?.prompt_tokens_details?.cached_tokens ?? 0
  return {
    id: res.id ?? 'openrouter',
    type: 'message',
    role: 'assistant',
    model: res.model ?? '',
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: {
      input_tokens: Math.max(0, (res.usage?.prompt_tokens ?? 0) - cached),
      output_tokens: res.usage?.completion_tokens ?? 0,
      cache_read_input_tokens: cached,
      cache_creation_input_tokens: 0,
    },
  } as unknown as Anthropic.Message
}

function toolUse(call: ChatToolCall): unknown {
  let args: unknown
  try {
    args = JSON.parse(call.function.arguments || '{}')
  } catch {
    throw new KakaoDesktopError(`The fallback model sent invalid arguments for ${call.function.name}.`, 'model_error')
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new KakaoDesktopError(`The fallback model sent invalid arguments for ${call.function.name}.`, 'model_error')
  }
  const base = { type: 'tool_use', id: call.id, caller: { type: 'direct' } }
  if (call.function.name !== COMPUTER_FUNCTION) return { ...base, name: call.function.name, input: args }
  const { action, ...input } = args as Record<string, unknown>
  if (typeof action !== 'string') {
    throw new KakaoDesktopError('The fallback model called the computer without an action.', 'model_error')
  }
  return { ...base, name: action, input, toolset_name: 'computer' }
}
