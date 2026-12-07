import type Anthropic from '@anthropic-ai/sdk'
import { APIConnectionError, APIError } from '@anthropic-ai/sdk'

import type { MessagesClient } from './computer-agent'
import { OpenRouterHttpError } from './openrouter-messages'
import { realSleep, type Sleep } from './pacing'
import { KakaoDesktopError } from './types'

/** One request to a model provider; `signal` ends it, retries included. */
export type SendMessage = (
  params: Anthropic.MessageCreateParamsNonStreaming,
  signal: AbortSignal,
) => Promise<Anthropic.Message>

/** The most one model call may take, retries and their waits included, so a stuck call cannot hold the desktop. */
export const MODEL_CALL_BUDGET_MS = 120_000
const MAX_RETRIES = 2
/** The longest wait before a retry; a 429 that asks for longer is a rate limit, not a hiccup. */
const MAX_RETRY_WAIT_MS = 10_000
const DEFAULT_LIMIT_WAIT_MS = 60_000

/**
 * The last rate limit Anthropic answered with, kept for the whole process: serve makes a client per
 * request, and while the limit lasts no call is spent on finding it again.
 */
export class ProviderLimit {
  private error: KakaoDesktopError | null = null
  private announced = 0

  record(error: KakaoDesktopError): void {
    this.error = error
  }

  /** The `rate_limited` error while its reset time is ahead, else null. */
  active(now: number): KakaoDesktopError | null {
    return this.error?.resetAt && this.error.resetAt.getTime() > now ? this.error : null
  }

  until(now: number): Date | null {
    return this.active(now)?.resetAt ?? null
  }

  /** True the first time it is asked for the current limit, so the switch to the fallback is logged once. */
  announce(): boolean {
    const t = this.error?.resetAt?.getTime() ?? 0
    if (t === this.announced) return false
    this.announced = t
    return true
  }
}

export interface ModelClientOptions {
  primary: SendMessage
  /** Used only while the primary is rate limited. */
  fallback?: { name: string; send: SendMessage }
  limit: ProviderLimit
  now?: () => number
  sleep?: Sleep
  log?: (line: string) => void
}

/**
 * The Messages client the agent uses. Transient failures (connection errors, 408, 409, 5xx, 529
 * overloaded, a 429 asking to wait at most 10 s) are retried twice after a short wait that never
 * outlasts the budget. A 429 that rejects the subscription window, or asks to wait longer, is not
 * retried: it becomes `rate_limited` with the reset time, is remembered for the process, and the
 * call goes to the fallback when there is one. While that reset time is ahead, calls go straight
 * to the fallback, or fail at once without one. A failed fallback reports the original limit.
 */
export function createModelClient(opts: ModelClientOptions): MessagesClient {
  const now = opts.now ?? Date.now
  const sleep = opts.sleep ?? realSleep
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`))

  const callPrimary = async (params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message> => {
    const started = now()
    const signal = AbortSignal.timeout(MODEL_CALL_BUDGET_MS)
    for (let attempt = 0; ; attempt++) {
      try {
        return await opts.primary(params, signal)
      } catch (err) {
        const limited = rateLimitOf(err, now())
        const wait = limited ? null : retryWait(err, attempt, now())
        if (wait === null || now() - started + wait >= MODEL_CALL_BUDGET_MS) {
          // "Request was aborted." alone does not say which limit fired or how long the model took.
          log(`kakaotalk-desktop: model call failed after ${now() - started} ms (${describe(err)})`)
          throw limited ?? err
        }
        await sleep(wait)
      }
    }
  }

  return {
    messages: {
      create: async (params) => {
        let limited = opts.limit.active(now())
        if (!limited) {
          try {
            return await callPrimary(params)
          } catch (err) {
            if (!(err instanceof KakaoDesktopError) || err.code !== 'rate_limited') throw err
            opts.limit.record(err)
            limited = err
          }
        }
        const { fallback } = opts
        if (!fallback) throw limited
        if (opts.limit.announce()) {
          log(
            `kakaotalk-desktop: anthropic rate limited until ${limited.resetAt?.toISOString()}; using ${fallback.name}`,
          )
        }
        try {
          return await fallback.send(params, AbortSignal.timeout(MODEL_CALL_BUDGET_MS))
        } catch (err) {
          log(`kakaotalk-desktop: fallback ${fallback.name} failed (${describe(err)})`)
          throw limited
        }
      },
    },
  }
}

/**
 * A client that sends every call to `preferred` first, and to `then` (the normal chain, with its own
 * retries and fallback) when the preferred provider is rate limited (429), failing (5xx), unreachable
 * or out of time. Any other failure, such as a 4xx or an answer it cannot translate, is thrown as is.
 */
export function preferProvider(
  preferred: { name: string; send: SendMessage },
  then: MessagesClient,
  log: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): MessagesClient {
  return {
    messages: {
      create: async (params) => {
        try {
          return await preferred.send(params, AbortSignal.timeout(MODEL_CALL_BUDGET_MS))
        } catch (err) {
          if (!providerUnavailable(err)) throw err
          log(`kakaotalk-desktop: ${preferred.name} failed (${describe(err)}); using the primary model`)
          return then.messages.create(params)
        }
      },
    },
  }
}

function providerUnavailable(err: unknown): boolean {
  if (err instanceof OpenRouterHttpError) return err.status === 429 || err.status >= 500
  // fetch rejects with a TypeError when the host cannot be reached, and with a TimeoutError at the budget.
  return err instanceof TypeError || (err instanceof Error && err.name === 'TimeoutError')
}

/**
 * `rate_limited` for a 429 that will not clear within a retry: the subscription's unified limit
 * says `rejected` (its reset is `anthropic-ratelimit-unified-reset`, in epoch seconds), or the
 * response asks to wait longer than a retry may. Null for anything else.
 */
export function rateLimitOf(err: unknown, now: number): KakaoDesktopError | null {
  if (!(err instanceof APIError) || err.status !== 429) return null
  const headers = err.headers
  const rejected = headers?.get('anthropic-ratelimit-unified-status') === 'rejected'
  const after = retryAfterMs(headers, now)
  if (!rejected && (after === undefined || after <= MAX_RETRY_WAIT_MS)) return null
  const resetS = Number(headers?.get('anthropic-ratelimit-unified-reset'))
  const resetAt = new Date(rejected && resetS > 0 ? resetS * 1000 : now + (after ?? DEFAULT_LIMIT_WAIT_MS))
  const windows = [
    ['5h', '5-hour'],
    ['7d', '7-day'],
  ]
    .filter(([key]) => headers?.get(`anthropic-ratelimit-unified-${key}-status`) === 'rejected')
    .map(([, name]) => name)
  const what = rejected
    ? `The Anthropic subscription limit is reached${windows.length > 0 ? ` (${windows.join(' and ')} window)` : ''}`
    : 'The Anthropic API rate limit is reached'
  return new KakaoDesktopError(`${what}: model calls are refused until ${resetAt.toISOString()}.`, 'rate_limited', {
    resetAt,
  })
}

/** Milliseconds to wait before retry `attempt + 1`, or null when the error is not worth retrying. */
function retryWait(err: unknown, attempt: number, now: number): number | null {
  if (attempt >= MAX_RETRIES) return null
  // Timeouts included; an abort by the budget's signal is an APIUserAbortError, which is not retried.
  if (err instanceof APIConnectionError) return backoff(attempt)
  if (!(err instanceof APIError) || err.status === undefined) return null
  if (err.headers?.get('x-should-retry') === 'false') return null
  const status = err.status
  if (!(status === 408 || status === 409 || status === 429 || status >= 500)) return null
  return Math.min(retryAfterMs(err.headers, now) ?? backoff(attempt), MAX_RETRY_WAIT_MS)
}

const backoff = (attempt: number) => 1000 * 2 ** attempt

/** `retry-after-ms`, else `retry-after` in seconds or as an HTTP date. */
function retryAfterMs(headers: Headers | undefined, now: number): number | undefined {
  const ms = Number(headers?.get('retry-after-ms') ?? Number.NaN)
  if (Number.isFinite(ms) && ms >= 0) return ms
  const raw = headers?.get('retry-after')
  if (!raw) return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const date = Date.parse(raw)
  return Number.isNaN(date) ? undefined : Math.max(0, date - now)
}

function describe(err: unknown): string {
  const e = err as { name?: string; status?: number; message?: string }
  return `${e.name ?? 'Error'}${e.status ? ` ${e.status}` : ''}: ${e.message ?? ''}`
}
