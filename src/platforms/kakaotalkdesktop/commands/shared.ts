import Anthropic from '@anthropic-ai/sdk'

import { KakaoTalkDesktopClient } from '../client'
import { ComputerAgent, DEFAULT_MODEL, type MessagesClient } from '../computer-agent'
import { X11Controller } from '../controller'
import { createModelClient, preferProvider, ProviderLimit, type SendMessage } from '../model-client'
import {
  DEFAULT_FALLBACK_EFFORT,
  DEFAULT_FALLBACK_MODEL,
  openRouterSender,
  type OpenRouterOptions,
} from '../openrouter-messages'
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

const MAX_GOAL_CHARS = 300

/** The goal of a read: one line of 1-300 characters, or undefined when none is given. */
export function parseGoal(raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  const goal = typeof raw === 'string' ? raw.trim() : ''
  if (goal === '' || goal.length > MAX_GOAL_CHARS || goal.includes('\r') || goal.includes('\n')) {
    throw new KakaoDesktopError(`goal must be 1-${MAX_GOAL_CHARS} characters on one line.`, 'invalid_option')
  }
  return goal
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

export function resolveEffort(env: NodeJS.ProcessEnv = process.env): 'low' | 'medium' | 'high' {
  const effort = env.KAKAOTALK_DESKTOP_EFFORT?.trim() || 'low'
  if (effort === 'low' || effort === 'medium' || effort === 'high') return effort
  throw new KakaoDesktopError('KAKAOTALK_DESKTOP_EFFORT must be low, medium or high.', 'invalid_option')
}

export interface OpenRouterConfig {
  apiKey: string
  model: string
  effort: string
}

/**
 * The model used while Anthropic is rate limited: OpenRouter when OPENROUTER_API_KEY is set, with
 * KAKAOTALK_DESKTOP_FALLBACK_MODEL and KAKAOTALK_DESKTOP_FALLBACK_EFFORT; null (no fallback) otherwise.
 */
export function resolveFallback(env: NodeJS.ProcessEnv = process.env): OpenRouterConfig | null {
  const apiKey = env.OPENROUTER_API_KEY?.trim()
  if (!apiKey) return null
  return {
    apiKey,
    model: env.KAKAOTALK_DESKTOP_FALLBACK_MODEL?.trim() || DEFAULT_FALLBACK_MODEL,
    effort: env.KAKAOTALK_DESKTOP_FALLBACK_EFFORT?.trim() || DEFAULT_FALLBACK_EFFORT,
  }
}

const openRouterName = (config: OpenRouterConfig) => `openrouter:${config.model}`

/** What a task is for. A watch task (the background chat-list check) may run on its own model. */
export type TaskPurpose = 'watch'

export const DEFAULT_WATCH_EFFORT = 'low'
const OPENROUTER_PREFIX = 'openrouter:'

/**
 * The model watch tasks run on: KAKAOTALK_DESKTOP_WATCH_MODEL as `openrouter:<model id>`, with
 * KAKAOTALK_DESKTOP_WATCH_EFFORT and the OPENROUTER_API_KEY of the fallback. Null when unset, so
 * watch tasks use the primary like every other task. A value that cannot be used is an error.
 */
export function resolveWatchModel(env: NodeJS.ProcessEnv = process.env): OpenRouterConfig | null {
  const raw = env.KAKAOTALK_DESKTOP_WATCH_MODEL?.trim()
  if (!raw) return null
  const model = raw.startsWith(OPENROUTER_PREFIX) ? raw.slice(OPENROUTER_PREFIX.length).trim() : ''
  if (!model) {
    throw new KakaoDesktopError('KAKAOTALK_DESKTOP_WATCH_MODEL must be openrouter:<model id>.', 'invalid_option')
  }
  const apiKey = env.OPENROUTER_API_KEY?.trim()
  if (!apiKey) throw new KakaoDesktopError('KAKAOTALK_DESKTOP_WATCH_MODEL needs OPENROUTER_API_KEY.', 'invalid_option')
  return { apiKey, model, effort: env.KAKAOTALK_DESKTOP_WATCH_EFFORT?.trim() || DEFAULT_WATCH_EFFORT }
}

/** Every client of this process shares what Anthropic said about the subscription limit. */
const providerLimit = new ProviderLimit()

export interface ModelStatus {
  model: string
  effort: ReturnType<typeof resolveEffort>
  fallbackEffort: string | null
  watchEffort: string | null
  /** When Anthropic serves model calls again, while it refuses them. */
  rateLimitedUntil: string | null
  fallback: string | null
  /** The model watch tasks run on first, when it is not the primary. */
  watchModel: string | null
}

export function modelStatus(env: NodeJS.ProcessEnv = process.env, now = Date.now(), model?: string): ModelStatus {
  const fallback = resolveFallback(env)
  const watch = resolveWatchModel(env)
  return {
    model: resolveModel(model, env),
    effort: resolveEffort(env),
    fallbackEffort: fallback?.effort ?? null,
    watchEffort: watch?.effort ?? null,
    rateLimitedUntil: providerLimit.until(now)?.toISOString() ?? null,
    fallback: fallback ? openRouterName(fallback) : null,
    watchModel: watch ? openRouterName(watch) : null,
  }
}

/**
 * The Messages client of one task: the primary (Anthropic) with its OpenRouter fallback while it is
 * rate limited. A watch task with a watch model goes to that model first, and to this chain only
 * when OpenRouter is rate limited or failing.
 */
export function createMessagesClient(
  primary: SendMessage,
  purpose?: TaskPurpose,
  env: NodeJS.ProcessEnv = process.env,
  fetch?: OpenRouterOptions['fetch'],
): MessagesClient {
  const fallback = resolveFallback(env)
  const messages = createModelClient({
    primary,
    fallback: fallback ? { name: openRouterName(fallback), send: openRouterSender({ ...fallback, fetch }) } : undefined,
    limit: providerLimit,
  })
  const watch = purpose === 'watch' ? resolveWatchModel(env) : null
  if (!watch) return messages
  return preferProvider({ name: openRouterName(watch), send: openRouterSender({ ...watch, fetch }) }, messages)
}

export function createClient(options: CommonOptions, purpose?: TaskPurpose): KakaoTalkDesktopClient {
  const desktop = createDesktop(options)
  const auth = resolveAnthropicAuth()
  // Retries are the model client's: the SDK's own would sleep through a long retry-after.
  const anthropic = new Anthropic({ ...auth.clientOptions, timeout: 60_000, maxRetries: 0 })
  const messages = createMessagesClient((params, signal) => anthropic.messages.create(params, { signal }), purpose)
  const agent = new ComputerAgent(messages, desktop, {
    systemPrefix: auth.systemPrefix,
    model: resolveModel(options.model),
    effort: resolveEffort(),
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
