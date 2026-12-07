import Anthropic from '@anthropic-ai/sdk'

import { KakaoTalkDesktopClient } from '../client'
import { ComputerAgent, DEFAULT_MODEL } from '../computer-agent'
import { X11Controller } from '../controller'
import { createModelClient, ProviderLimit } from '../model-client'
import { DEFAULT_FALLBACK_EFFORT, DEFAULT_FALLBACK_MODEL, openRouterSender } from '../openrouter-messages'
import { KakaoDesktopError } from '../types'

export interface CommonOptions {
  display?: string
  model?: string
  maxSteps?: string
  pretty?: boolean
  verbose?: boolean
}

export function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback
  if (!/^\d+$/.test(raw.trim()) || Number(raw) <= 0) {
    throw new KakaoDesktopError(`${name} must be a positive integer.`, 'invalid_option')
  }
  return Number.parseInt(raw.trim(), 10)
}

export function parseNonNegativeInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback
  if (!/^\d+$/.test(raw.trim())) {
    throw new KakaoDesktopError(`${name} must be a non-negative integer.`, 'invalid_option')
  }
  return Number.parseInt(raw.trim(), 10)
}

/**
 * Model-driven commands send screenshots of the whole X display to Anthropic, so
 * they never fall back to `$DISPLAY`, which is usually a desktop session with other
 * apps and notifications on it. The display is `--display`, else
 * `$KAKAOTALK_DESKTOP_DISPLAY`, else `:99` (the dedicated Xvfb of the Docker image).
 */
export function resolveDisplay(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  return flag || env.KAKAOTALK_DESKTOP_DISPLAY || ':99'
}

export function createDesktop(options: CommonOptions): X11Controller {
  return new X11Controller(resolveDisplay(options.display))
}

/** Identity line a Claude Code subscription OAuth token must be used with. */
export const CLAUDE_CODE_SYSTEM_PREFIX = "You are Claude Code, Anthropic's official CLI for Claude."
export const OAUTH_BETA = 'oauth-2025-04-20'

export interface AnthropicAuth {
  /** Constructor options for `new Anthropic()`; `undefined` = the SDK's own resolution. */
  clientOptions?: ConstructorParameters<typeof Anthropic>[0]
  systemPrefix?: string
  source: 'api_key' | 'claude_code_oauth' | 'sdk_default'
}

/**
 * ANTHROPIC_API_KEY wins. Otherwise CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`)
 * is sent as a Bearer token with the OAuth beta header and the Claude Code identity
 * line. Otherwise the SDK resolves ANTHROPIC_AUTH_TOKEN or an `ant auth login` profile.
 */
export function resolveAnthropicAuth(env: NodeJS.ProcessEnv = process.env): AnthropicAuth {
  if (env.ANTHROPIC_API_KEY) return { source: 'api_key' }
  const oauth = env.CLAUDE_CODE_OAUTH_TOKEN?.trim()
  if (oauth) {
    return {
      source: 'claude_code_oauth',
      clientOptions: { apiKey: null, authToken: oauth, defaultHeaders: { 'anthropic-beta': OAUTH_BETA } },
      systemPrefix: CLAUDE_CODE_SYSTEM_PREFIX,
    }
  }
  return { source: 'sdk_default' }
}

/** An empty `--model` or `$KAKAOTALK_DESKTOP_MODEL` counts as unset. */
export function resolveModel(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  return flag || env.KAKAOTALK_DESKTOP_MODEL || DEFAULT_MODEL
}

export interface FallbackConfig {
  apiKey: string
  model: string
  effort: string
}

/**
 * The model used while Anthropic is rate limited: OpenRouter when OPENROUTER_API_KEY is set, with
 * KAKAOTALK_DESKTOP_FALLBACK_MODEL and KAKAOTALK_DESKTOP_FALLBACK_EFFORT; null (no fallback) otherwise.
 */
export function resolveFallback(env: NodeJS.ProcessEnv = process.env): FallbackConfig | null {
  const apiKey = env.OPENROUTER_API_KEY?.trim()
  if (!apiKey) return null
  return {
    apiKey,
    model: env.KAKAOTALK_DESKTOP_FALLBACK_MODEL?.trim() || DEFAULT_FALLBACK_MODEL,
    effort: env.KAKAOTALK_DESKTOP_FALLBACK_EFFORT?.trim() || DEFAULT_FALLBACK_EFFORT,
  }
}

const fallbackName = (fallback: FallbackConfig) => `openrouter:${fallback.model}`

/** Every client of this process shares what Anthropic said about the subscription limit. */
const providerLimit = new ProviderLimit()

export interface ModelStatus {
  /** When Anthropic serves model calls again, while it refuses them. */
  rateLimitedUntil: string | null
  fallback: string | null
}

export function modelStatus(env: NodeJS.ProcessEnv = process.env, now = Date.now()): ModelStatus {
  const fallback = resolveFallback(env)
  return {
    rateLimitedUntil: providerLimit.until(now)?.toISOString() ?? null,
    fallback: fallback ? fallbackName(fallback) : null,
  }
}

export function createClient(options: CommonOptions): KakaoTalkDesktopClient {
  const desktop = createDesktop(options)
  const auth = resolveAnthropicAuth()
  // Retries are the model client's: the SDK's own would sleep through a long retry-after.
  const anthropic = new Anthropic({ ...auth.clientOptions, timeout: 60_000, maxRetries: 0 })
  const fallback = resolveFallback()
  const messages = createModelClient({
    primary: (params, signal) => anthropic.messages.create(params, { signal }),
    fallback: fallback ? { name: fallbackName(fallback), send: openRouterSender(fallback) } : undefined,
    limit: providerLimit,
  })
  const agent = new ComputerAgent(messages, desktop, {
    systemPrefix: auth.systemPrefix,
    model: resolveModel(options.model),
    maxSteps: parsePositiveInt(options.maxSteps, 20, '--max-steps'),
    onAction: options.verbose
      ? (name, input) => process.stderr.write(`[action] ${name} ${JSON.stringify(input)}\n`)
      : undefined,
  })
  return new KakaoTalkDesktopClient(agent, desktop)
}

export function reportUsage(client: KakaoTalkDesktopClient, verbose?: boolean): void {
  if (verbose) process.stderr.write(`[usage] ${JSON.stringify(client.usage)}\n`)
}

export function withUsage<T>(client: KakaoTalkDesktopClient, data: T, verbose?: boolean): T {
  reportUsage(client, verbose)
  return data
}
