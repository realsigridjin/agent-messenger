import { describe, expect, it } from 'bun:test'

import { z } from 'zod'

import { ComputerAgent } from './computer-agent'
import { OPENROUTER_URL, openRouterSender } from './openrouter-messages'
import { ActionPacer } from './pacing'
import { FakeDesktop, noSleep } from './test-helpers'

interface Recorded {
  url: string
  headers: Record<string, string>
  body: {
    model: string
    reasoning: unknown
    tools: { function: { name: string; strict?: boolean } }[]
    messages: { role: string; content: unknown; tool_calls?: unknown; tool_call_id?: string }[]
  }
}

function fakeFetch(answers: { status?: number; body: unknown }[]) {
  const requests: Recorded[] = []
  const fetch = async (url: string, init: RequestInit) => {
    requests.push({
      url,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(init.body as string),
    })
    const next = answers.shift()
    if (!next) throw new Error('fakeFetch: no more answers')
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200 })
  }
  return { fetch, requests }
}

const toolCall = (id: string, name: string, args: unknown) => ({
  id,
  type: 'function',
  function: { name, arguments: JSON.stringify(args) },
})
const completion = (calls: ReturnType<typeof toolCall>[]) => ({
  id: 'gen-1',
  model: 'openai/gpt-sol',
  choices: [{ message: { content: null, tool_calls: calls }, finish_reason: 'tool_calls' }],
  usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 400 } },
})

function agentWith(fetch: ReturnType<typeof fakeFetch>['fetch'], desktop: FakeDesktop) {
  const send = openRouterSender({ apiKey: 'or-key', model: '~openai/gpt-sol-latest', effort: 'high', fetch })
  return new ComputerAgent({ messages: { create: (params) => send(params, AbortSignal.timeout(5000)) } }, desktop, {
    pacer: new ActionPacer({ minActionGapMs: 0, jitterMs: 0 }, noSleep),
    sleep: noSleep,
    systemPrefix: 'prefix',
  })
}

const task = {
  instruction: 'Click the chat list, then report how many rows it shows.',
  resultSchema: {
    type: 'object',
    properties: { rows: { type: 'integer' } },
    required: ['rows'],
    additionalProperties: false,
  },
  resultParser: z.object({ rows: z.number() }),
  readOnly: false,
}

describe('openRouterSender', () => {
  it('runs the agent loop: computer actions reach the desktop, screenshots reach the model', async () => {
    const { fetch, requests } = fakeFetch([
      { body: completion([toolCall('call_1', 'computer', { action: 'left_click', coordinate: [100, 200] })]) },
      { body: completion([toolCall('call_2', 'computer', { action: 'screenshot' })]) },
      { body: completion([toolCall('call_3', 'finish', { success: true, note: '', result: { rows: 3 } })]) },
    ])
    const desktop = new FakeDesktop()
    const agent = agentWith(fetch, desktop)

    const run = await agent.run(task)
    expect(run.result).toEqual({ rows: 3 })
    expect(desktop.calls.filter((c) => c.op === 'click')).toHaveLength(1)
    expect(run.usage).toMatchObject({ input_tokens: 1800, output_tokens: 150, cache_read_input_tokens: 1200, steps: 3 })

    const [first, , third] = requests
    expect(first!.url).toBe(OPENROUTER_URL)
    expect(first!.headers.authorization).toBe('Bearer or-key')
    expect(first!.body.model).toBe('~openai/gpt-sol-latest')
    expect(first!.body.reasoning).toEqual({ effort: 'high' })
    expect(first!.body.tools.map((t) => t.function.name)).toEqual(['computer', 'finish'])
    expect(first!.body.tools[1]!.function.strict).toBe(true)
    expect(first!.body.messages.map((m) => m.role)).toEqual(['system', 'user'])
    expect(first!.body.messages[0]!.content).toStartWith('prefix\n\n')
    expect(first!.body.messages[1]!.content).toEqual([
      expect.objectContaining({ type: 'text' }),
      { type: 'image_url', image_url: { url: expect.stringMatching(/^data:image\/png;base64,/) } },
    ])

    // The click went back as the function call it came from, its result as a tool message, and the
    // screenshot's image in a user message after it.
    expect(third!.body.messages.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'assistant',
      'tool',
      'user',
    ])
    expect(third!.body.messages[2]!.tool_calls).toEqual([
      toolCall('call_1', 'computer', { action: 'left_click', coordinate: [100, 200] }),
    ])
    expect(third!.body.messages[3]).toEqual({ role: 'tool', tool_call_id: 'call_1', content: 'OK' })
    expect(third!.body.messages[5]).toEqual({
      role: 'tool',
      tool_call_id: 'call_2',
      content: 'The image follows in the next message.',
    })
    expect(third!.body.messages[6]!.content).toEqual([
      { type: 'text', text: 'Image returned by tool call call_2:' },
      { type: 'image_url', image_url: { url: expect.stringMatching(/^data:image\/png;base64,/) } },
    ])
  })

  it('reports a refused action back as an error tool message', async () => {
    const { fetch, requests } = fakeFetch([
      { body: completion([toolCall('call_1', 'computer', { action: 'key', text: 'Return' })]) },
      { body: completion([toolCall('call_2', 'finish', { success: true, note: '', result: { rows: 0 } })]) },
    ])
    const desktop = new FakeDesktop()
    await agentWith(fetch, desktop).run({ ...task, readOnly: true })
    expect(desktop.calls.some((c) => c.op === 'key')).toBe(false)
    const tool = requests[1]!.body.messages.find((m) => m.role === 'tool')
    expect(tool?.content).toStartWith('Error: Refused in a read-only task')
  })

  it('fails with model_error when OpenRouter answers an error', async () => {
    const { fetch } = fakeFetch([{ status: 502, body: { error: { message: 'bad gateway' } } }])
    await expect(agentWith(fetch, new FakeDesktop()).run(task)).rejects.toMatchObject({ code: 'model_error' })
  })
})
