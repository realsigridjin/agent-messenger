import { describe, expect, it, mock, spyOn } from 'bun:test'

import type Anthropic from '@anthropic-ai/sdk'

import { DEFAULT_MODEL } from '../computer-agent'
import type { SendMessage } from '../model-client'
import { reply } from '../test-helpers'
import {
  CLAUDE_CODE_SYSTEM_PREFIX,
  createMessagesClient,
  modelStatus,
  OAUTH_BETA,
  resolveAnthropicAuth,
  resolveDisplay,
  resolveEffort,
  resolveFallback,
  resolveModel,
  resolveWatchModel,
} from './shared'

describe('resolveAnthropicAuth', () => {
  it('prefers ANTHROPIC_API_KEY and leaves resolution to the SDK', () => {
    expect(resolveAnthropicAuth({ ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: 't' })).toEqual({
      source: 'api_key',
    })
  })

  it('sends a Claude Code OAuth token as Bearer with the beta header and identity line', () => {
    const auth = resolveAnthropicAuth({ CLAUDE_CODE_OAUTH_TOKEN: ' tok \n' })
    expect(auth.source).toBe('claude_code_oauth')
    expect(auth.clientOptions).toEqual({
      apiKey: null,
      authToken: 'tok',
      defaultHeaders: { 'anthropic-beta': OAUTH_BETA },
    })
    expect(auth.systemPrefix).toBe(CLAUDE_CODE_SYSTEM_PREFIX)
  })

  it('falls back to the SDK default resolution', () => {
    expect(resolveAnthropicAuth({})).toEqual({ source: 'sdk_default' })
  })
})

describe('resolveFallback', () => {
  it('has no fallback without an OpenRouter key', () => {
    expect(resolveFallback({ KAKAOTALK_DESKTOP_FALLBACK_MODEL: 'x' })).toBeNull()
    expect(modelStatus({}, 0)).toEqual({
      model: DEFAULT_MODEL,
      effort: 'low',
      rateLimitedUntil: null,
      fallback: null,
      fallbackEffort: null,
      watchModel: null,
      watchEffort: null,
    })
  })

  it('defaults to gpt-sol with high effort, and takes both from the environment', () => {
    expect(resolveFallback({ OPENROUTER_API_KEY: ' k ' })).toEqual({
      apiKey: 'k',
      model: '~openai/gpt-sol-latest',
      effort: 'high',
    })
    expect(
      resolveFallback({
        OPENROUTER_API_KEY: 'k',
        KAKAOTALK_DESKTOP_FALLBACK_MODEL: 'vendor/model',
        KAKAOTALK_DESKTOP_FALLBACK_EFFORT: 'low',
      }),
    ).toEqual({ apiKey: 'k', model: 'vendor/model', effort: 'low' })
    expect(modelStatus({ OPENROUTER_API_KEY: 'k' }, 0).fallback).toBe('openrouter:~openai/gpt-sol-latest')
  })
})

const WATCH_ENV = { OPENROUTER_API_KEY: 'or-key', KAKAOTALK_DESKTOP_WATCH_MODEL: 'openrouter:openai/gpt-6.1-terra' }

describe('resolveWatchModel', () => {
  it('is off when unset or empty', () => {
    expect(resolveWatchModel({ OPENROUTER_API_KEY: 'k' })).toBeNull()
    expect(resolveWatchModel({ OPENROUTER_API_KEY: 'k', KAKAOTALK_DESKTOP_WATCH_MODEL: ' ' })).toBeNull()
  })

  it('takes an OpenRouter model with low effort by default, and shows it in the status', () => {
    expect(resolveWatchModel(WATCH_ENV)).toEqual({ apiKey: 'or-key', model: 'openai/gpt-6.1-terra', effort: 'low' })
    expect(resolveWatchModel({ ...WATCH_ENV, KAKAOTALK_DESKTOP_WATCH_EFFORT: 'medium' })?.effort).toBe('medium')
    expect(modelStatus(WATCH_ENV, 0).watchModel).toBe('openrouter:openai/gpt-6.1-terra')
  })

  it('rejects a value without the openrouter: prefix or without an OpenRouter key', () => {
    for (const value of ['openai/gpt-6.1-terra', 'openrouter:', 'anthropic:claude-x']) {
      expect(() => resolveWatchModel({ ...WATCH_ENV, KAKAOTALK_DESKTOP_WATCH_MODEL: value })).toThrow(
        'KAKAOTALK_DESKTOP_WATCH_MODEL must be openrouter:<model id>.',
      )
    }
    expect(() => resolveWatchModel({ KAKAOTALK_DESKTOP_WATCH_MODEL: 'openrouter:openai/gpt-6.1-terra' })).toThrow(
      'needs OPENROUTER_API_KEY',
    )
  })
})

describe('createMessagesClient', () => {
  const params = {
    model: 'claude-haiku-5-5',
    max_tokens: 100,
    messages: [{ role: 'user', content: 'list the chats' }],
  } as Anthropic.MessageCreateParamsNonStreaming
  const completion = {
    id: 'gen-1',
    model: 'openai/gpt-6.1-terra',
    choices: [{ message: { content: 'done' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 400 } },
  }

  /** A scripted primary (Anthropic) and OpenRouter answers, recording every call to each. */
  function harness(openRouter: { status: number; body: unknown }[]) {
    const calls = { primary: 0, openRouter: [] as { model: string; reasoning: unknown }[] }
    const fromPrimary = reply([], 'end_turn')
    const primary: SendMessage = async () => {
      calls.primary++
      return fromPrimary
    }
    const fetch = async (_url: string, init: RequestInit) => {
      calls.openRouter.push(JSON.parse(init.body as string))
      const next = openRouter.shift()
      if (!next) throw new Error('fakeFetch: no more answers')
      return new Response(JSON.stringify(next.body), { status: next.status })
    }
    return { calls, fromPrimary, primary, fetch }
  }

  it('sends a watch task to the watch model only, and keeps its usage', async () => {
    const h = harness([{ status: 200, body: completion }])
    const answer = await createMessagesClient(h.primary, 'watch', WATCH_ENV, h.fetch).messages.create(params)
    expect(h.calls.primary).toBe(0)
    expect(h.calls.openRouter).toMatchObject([{ model: 'openai/gpt-6.1-terra', reasoning: { effort: 'low' } }])
    expect(answer.content).toMatchObject([{ type: 'text', text: 'done' }])
    expect(answer.usage).toMatchObject({ input_tokens: 600, output_tokens: 50, cache_read_input_tokens: 400 })
  })

  it('keeps every other task, and watch tasks without a watch model, on the primary', async () => {
    const other = harness([])
    expect(await createMessagesClient(other.primary, undefined, WATCH_ENV, other.fetch).messages.create(params)).toBe(
      other.fromPrimary,
    )
    const unset = harness([])
    const env = { OPENROUTER_API_KEY: 'or-key' }
    expect(await createMessagesClient(unset.primary, 'watch', env, unset.fetch).messages.create(params)).toBe(
      unset.fromPrimary,
    )
    expect([other.calls, unset.calls]).toEqual([
      { primary: 1, openRouter: [] },
      { primary: 1, openRouter: [] },
    ])
  })

  it('falls back to the primary when the watch model is rate limited or failing, not on a bad request', async () => {
    const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      for (const status of [429, 503]) {
        const h = harness([{ status, body: { error: { message: 'busy' } } }])
        expect(await createMessagesClient(h.primary, 'watch', WATCH_ENV, h.fetch).messages.create(params)).toBe(
          h.fromPrimary,
        )
        expect([h.calls.openRouter.length, h.calls.primary]).toEqual([1, 1])
      }
      const logged = String(stderr.mock.calls[0]?.[0])
      expect(logged).toContain('kakaotalk-desktop: openrouter:openai/gpt-6.1-terra failed (')
      expect(logged).toContain('OpenRouter answered 429')
      expect(logged).toContain('; using the primary model')

      const bad = harness([{ status: 400, body: { error: { message: 'bad request' } } }])
      await expect(
        createMessagesClient(bad.primary, 'watch', WATCH_ENV, bad.fetch).messages.create(params),
      ).rejects.toMatchObject({ code: 'model_error', status: 400 })
      expect(bad.calls.primary).toBe(0)
    } finally {
      mock.restore()
    }
  })
})

describe('resolveDisplay', () => {
  it('never falls back to the desktop session in $DISPLAY', () => {
    expect(resolveDisplay(undefined, { DISPLAY: ':0' })).toBe(':99')
    expect(resolveDisplay(undefined, { DISPLAY: ':0', KAKAOTALK_DESKTOP_DISPLAY: ':5' })).toBe(':5')
    expect(resolveDisplay(':7', { KAKAOTALK_DESKTOP_DISPLAY: ':5' })).toBe(':7')
  })
})

describe('resolveModel', () => {
  it('reports the model and reasoning effort of all three configured routes without credentials', () => {
    const env = {
      ...WATCH_ENV,
      KAKAOTALK_DESKTOP_MODEL: 'primary',
      KAKAOTALK_DESKTOP_EFFORT: ' high ',
      KAKAOTALK_DESKTOP_FALLBACK_EFFORT: 'medium',
      KAKAOTALK_DESKTOP_WATCH_EFFORT: 'high',
    }
    expect(modelStatus(env)).toMatchObject({
      model: 'primary',
      effort: 'high',
      fallbackEffort: 'medium',
      watchEffort: 'high',
    })
    expect(modelStatus(env, 0, 'override').model).toBe('override')
    expect(() => resolveEffort({ KAKAOTALK_DESKTOP_EFFORT: 'typo' })).toThrow('KAKAOTALK_DESKTOP_EFFORT')
  })

  it('treats an empty $KAKAOTALK_DESKTOP_MODEL as unset', () => {
    expect(resolveModel(undefined, { KAKAOTALK_DESKTOP_MODEL: '' })).toBe(DEFAULT_MODEL)
    expect(resolveModel(undefined, { KAKAOTALK_DESKTOP_MODEL: 'claude-x' })).toBe('claude-x')
    expect(resolveModel('claude-y', { KAKAOTALK_DESKTOP_MODEL: 'claude-x' })).toBe('claude-y')
  })
})
