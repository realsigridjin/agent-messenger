import { describe, expect, it } from 'bun:test'

import type Anthropic from '@anthropic-ai/sdk'
import { APIError } from '@anthropic-ai/sdk'

import { createModelClient, ProviderLimit, type SendMessage } from './model-client'
import { reply } from './test-helpers'
import { KakaoDesktopError } from './types'

const params = {
  model: 'claude-haiku-5-5',
  max_tokens: 100,
  messages: [{ role: 'user', content: 'hi' }],
} as Anthropic.MessageCreateParamsNonStreaming
const T0 = Date.parse('2026-12-07T06:00:00.000Z')
const RESET = Date.parse('2026-12-07T09:00:00.000Z')

/** What Anthropic answers once the subscription's 5-hour window is used up. */
const windowRejected = () =>
  APIError.generate(
    429,
    { type: 'error', error: { type: 'rate_limit_error', message: 'rate limited' } },
    undefined,
    new Headers({
      'anthropic-ratelimit-unified-status': 'rejected',
      'anthropic-ratelimit-unified-5h-status': 'rejected',
      'anthropic-ratelimit-unified-7d-status': 'allowed',
      'anthropic-ratelimit-unified-reset': String(RESET / 1000),
      'retry-after': '10800',
    }),
  )
const overloaded = () =>
  APIError.generate(
    529,
    { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
    undefined,
    new Headers({ 'retry-after': '600' }),
  )

/** A model client over a scripted primary, a clock that only moves when it sleeps, and a recorded log. */
function harness(script: (Error | Anthropic.Message)[], fallback?: SendMessage) {
  let t = T0
  const sleeps: number[] = []
  const logs: string[] = []
  const calls = { primary: 0, fallback: 0 }
  const primary: SendMessage = async () => {
    calls.primary++
    const next = script.shift()
    if (next === undefined) throw new Error('script ran out')
    if (next instanceof Error) throw next
    return next
  }
  const client = createModelClient({
    primary,
    fallback: fallback
      ? {
          name: 'openrouter:test-model',
          send: (p, signal) => {
            calls.fallback++
            return fallback(p, signal)
          },
        }
      : undefined,
    limit: new ProviderLimit(),
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms)
      t += ms
    },
    log: (line) => logs.push(line),
  })
  return { client, script, sleeps, logs, calls, elapsed: () => t - T0, advanceTo: (to: number) => (t = to) }
}

describe('createModelClient', () => {
  it('turns a rejected subscription window into rate_limited at once, without retrying or waiting', async () => {
    const h = harness([windowRejected()])
    const error = await h.client.messages.create(params).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(KakaoDesktopError)
    expect(error).toMatchObject({ code: 'rate_limited', resetAt: new Date(RESET) })
    expect((error as Error).message).toBe(
      'The Anthropic subscription limit is reached (5-hour window): model calls are refused until 2026-12-07T09:00:00.000Z.',
    )
    expect(h.calls.primary).toBe(1)
    expect(h.sleeps).toEqual([])
    expect(h.elapsed()).toBe(0)
    expect(h.logs).toEqual([expect.stringContaining('kakaotalk-desktop: model call failed after 0 ms (')])
  })

  it('retries an overloaded answer after a short wait, never the long retry-after', async () => {
    const answer = reply([])
    const h = harness([overloaded(), answer])
    expect(await h.client.messages.create(params)).toBe(answer)
    expect(h.calls.primary).toBe(2)
    expect(h.sleeps).toEqual([10_000])
  })

  it('gives up on a transient error after two retries', async () => {
    const h = harness([overloaded(), overloaded(), overloaded()])
    await expect(h.client.messages.create(params)).rejects.toMatchObject({ status: 529 })
    expect(h.calls.primary).toBe(3)
    expect(h.sleeps).toEqual([10_000, 10_000])
  })

  it('without a fallback, fails at once and spends no call until the reset', async () => {
    const answer = reply([])
    const h = harness([windowRejected(), answer])
    await expect(h.client.messages.create(params)).rejects.toMatchObject({ code: 'rate_limited' })
    await expect(h.client.messages.create(params)).rejects.toMatchObject({ code: 'rate_limited' })
    expect(h.calls.primary).toBe(1)
    h.advanceTo(RESET)
    expect(await h.client.messages.create(params)).toBe(answer)
    expect(h.calls.primary).toBe(2)
  })

  it('uses the fallback while the limit lasts, logging the switch once', async () => {
    const fromFallback = reply([])
    const h = harness([windowRejected()], async () => fromFallback)
    expect(await h.client.messages.create(params)).toBe(fromFallback)
    expect(await h.client.messages.create(params)).toBe(fromFallback)
    expect(h.calls).toEqual({ primary: 1, fallback: 2 })
    expect(h.logs.filter((l) => l.includes('using'))).toEqual([
      'kakaotalk-desktop: anthropic rate limited until 2026-12-07T09:00:00.000Z; using openrouter:test-model',
    ])
  })

  it('reports the Anthropic limit when the fallback fails too', async () => {
    const h = harness([windowRejected()], async () => {
      throw new KakaoDesktopError('OpenRouter answered 502: bad gateway', 'model_error')
    })
    await expect(h.client.messages.create(params)).rejects.toMatchObject({
      code: 'rate_limited',
      resetAt: new Date(RESET),
    })
    expect(h.logs.at(-1)).toContain('fallback openrouter:test-model failed (KakaoDesktopError: OpenRouter answered 502')
  })

  it('does not use the fallback for errors other than a rate limit', async () => {
    const h = harness([APIError.generate(400, undefined, 'bad request', new Headers())], async () => reply([]))
    await expect(h.client.messages.create(params)).rejects.toMatchObject({ status: 400 })
    expect(h.calls).toEqual({ primary: 1, fallback: 0 })
  })
})
