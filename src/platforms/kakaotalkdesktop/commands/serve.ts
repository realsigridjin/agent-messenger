import { timingSafeEqual } from 'node:crypto'

import { Command } from 'commander'
import { z } from 'zod'

import { handleError } from '@/shared/utils/error-handler'

import { checkAttachment, MAX_ATTACHMENT_BYTES } from '../attachment'
import { parseChannelRequest } from '../channel'
import { GOAL_READ_CAP, SELF_CHAT, type KakaoTalkDesktopClient } from '../client'
import { InboxStore } from '../inbox'
import { sameChat } from '../names'
import { KakaoDesktopError, type KakaoDesktopErrorCode } from '../types'
import {
  createClient,
  modelStatus,
  parseGoal,
  parsePositiveInt,
  type CommonOptions,
  type ModelStatus,
  type TaskPurpose,
} from './shared'

/** `purpose` picks the model of the task: a watch task may run on the watch model. */
type ClientFactory = (
  purpose?: TaskPurpose,
) => Pick<
  KakaoTalkDesktopClient,
  | 'explore'
  | 'channel'
  | 'listChats'
  | 'unreadChats'
  | 'readChat'
  | 'chatPhotos'
  | 'sendMessage'
  | 'sendFile'
  | 'editMessage'
  | 'createGroupChat'
  | 'usage'
>

export interface ReadApiOptions {
  token: string
  createClient: ClientFactory
  maxLimit?: number
  /** Enables POST /send, POST /send-file and creating a group with POST /group. Off by default. The client's send caps and ledger still apply. */
  allowSend?: boolean
  /** Longest message accepted by POST /send and POST /group, and caption by POST /send-file. */
  maxTextLength?: number
  /** Ledger of chat rows and messages read (default: the config dir's inbox.json). */
  inbox?: InboxStore
  /** Anthropic's limit state, the fallback and the watch model, shown by GET /health (default: none known). */
  modelStatus?: () => ModelStatus
  now?: () => number
}

const ENDPOINTS = [
  'GET /health',
  'POST /explore',
  'POST /channel (inspect, open, or add when enabled, optional searchId with identity)',
  'POST /chats',
  'POST /messages',
  'POST /photos',
  'POST /ledger',
  'POST /reply',
  'POST /ack',
  'POST /send (when enabled)',
  'POST /send-file (when enabled)',
  'POST /edit (when enabled)',
  'POST /group (a dry run always; creating when sending is enabled)',
]
const PATHS = [
  '/channel',
  '/explore',
  '/chats',
  '/messages',
  '/photos',
  '/ledger',
  '/reply',
  '/ack',
  '/send',
  '/send-file',
  '/edit',
  '/group',
]
/** Most photos one POST /photos returns. */
const MAX_PHOTOS = 20
/** Longest base64 text that can decode to MAX_ATTACHMENT_BYTES. */
const MAX_BASE64_LENGTH = Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4
const replyRequest = z
  .strictObject({
    chat: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine((name) => !/[\r\n]/.test(name) && !name.includes('\0')),
    receipt: z.string().uuid().optional(),
    refresh: z.boolean().optional(),
  })
  .refine((body) => !body.refresh || body.receipt !== undefined)
const SEND_DISABLED = { error: 'sending is disabled on this server', code: 'send_disabled' }

/** Task errors that are the caller's to act on; every other one is a 502. */
const ERROR_STATUS: Partial<Record<KakaoDesktopErrorCode, number>> = {
  invalid_option: 400,
  not_found: 404,
  ambiguous: 422,
  rate_limited: 429,
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  })

function authorized(header: string | null, token: string): boolean {
  const given = Buffer.from(header?.startsWith('Bearer ') ? header.slice(7).trim() : '')
  const want = Buffer.from(token)
  return given.length === want.length && timingSafeEqual(given, want)
}

/**
 * HTTP API over the desktop app, for another agent (e.g. a planner bot in the same cluster).
 * Reading is always on; sending only with `allowSend`, and then under the same per-hour,
 * per-day and gap caps (shared ledger) as the CLI. The display is a single shared resource,
 * so requests that use it run one at a time, in order, and each task also holds the client's
 * desktop lock file, which CLI commands using the same config dir take too.
 *
 * Statuses: 400 for a bad body or option, 401 without the token, 404 when no chat or friend has
 * the name (`not_found`), 422 when a name could mean several (`ambiguous`, with `candidates`), 409 when `/send` pressed
 * Enter but saw no new bubble (`data.sent` is false; also `/group`; the message may be posted, so look at the
 * chat before retrying; `/send-file` also when its caption was not sent), 429 at a send cap, 502 when a task fails.
 * A 429 also answers when Anthropic refuses model calls and no fallback could do the task: it has
 * `resetAt`, `retryAfterSeconds` and a Retry-After header, and nothing was sent (Enter was not pressed).
 * GET /health shows that limit as `rateLimitedUntil`, the fallback model as `fallback`, and the model
 * of `purpose: "watch"` chat lists as `watchModel` (null when they use the primary like every task).
 *
 * Every read also goes into the inbox ledger (see InboxStore): chat rows get `changed` (new
 * activity since the previous look), messages get `seen_at`, and a per-chat cursor tracks
 * what was already reported to the owner, so the caller can say what is new since then.
 *
 *   GET  /health                            no auth
 *   POST /explore  {goal,menu?}              optionally inspect one verified toolbar menu on an enabled server
 *   POST /chats    {limit?, unread? | query?, purpose?: "watch"} chat rows with kind and changed (nothing is marked read)
 *   POST /messages {chat|channel|self, limit?, goal?} last messages, the chat they came from, new/unreported/gap (marks it read);
 *                                            with a goal (one line) the model decides how far up to read, up to limit (default and
 *                                            at most 200), and the answer adds stopped_because and bubbles_read
 *   POST /photos   {chat|channel|self, limit?} last photos as the app's own files (base64, ext) with sender and time (marks it read)
 *   POST /ledger   {query, limit?}           partial name lookup among observed keys, no bodies or live client
 *   POST /reply    {chat, receipt?, refresh?} exact confirmed send, no messages. Only a pinned refresh opens the chat.
 *   POST /ledger   {chat, limit?}            stored messages and cursor of one chat (no screen)
 *   POST /ack      {chat}                    everything stored for the chat counts as reported
 *   POST /send     {chat|channel|self, text} one message (only with allowSend); self: true = 나와의 채팅
 *   POST /send-file {chat|channel|self, filename, data_base64, caption?}  one image or PDF, then the caption (allowSend)
 *   POST /edit     {chat|self, find, replace, message?} replaces find in the one own message holding it (allowSend)
 *   POST /group    {members, text?, dryRun?} a new group chat and its first message (allowSend), or a dry run
 */
export function createReadApi(opts: ReadApiOptions): (req: Request) => Promise<Response> {
  const maxLimit = opts.maxLimit ?? 50
  const maxTextLength = opts.maxTextLength ?? 1000
  const inbox = opts.inbox ?? new InboxStore()
  const now = opts.now ?? Date.now
  let queue: Promise<unknown> = Promise.resolve()
  let pending = 0
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    pending++
    const next = queue.then(fn, fn).finally(() => pending--)
    queue = next.catch(() => undefined)
    return next
  }
  const messageText = (raw: unknown) => {
    const text = typeof raw === 'string' ? raw : ''
    if (!text.trim()) throw new KakaoDesktopError('text (string) is required.', 'invalid_option')
    if (text.length > maxTextLength) {
      throw new KakaoDesktopError(`text is longer than ${maxTextLength} characters.`, 'invalid_option')
    }
    return text
  }
  // The message is out: a ledger failure must not read as a failed send, which a caller would retry.
  // It is stored under the chat the name resolved to, which is where later reads store theirs.
  const recordSent = (chat: string, text: string, channel = false) => {
    try {
      return inbox.recordSent(chat, text, channel)
    } catch (error) {
      process.stderr.write(`agent-kakaotalk-desktop: inbox not updated: ${(error as Error).message}\n`)
      return undefined
    }
  }
  const attachmentData = (raw: unknown) => {
    if (typeof raw !== 'string' || raw === '') {
      throw new KakaoDesktopError('data_base64 (string) is required.', 'invalid_option')
    }
    if (raw.length > MAX_BASE64_LENGTH) {
      throw new KakaoDesktopError(
        `The file is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB.`,
        'invalid_option',
      )
    }
    if (raw.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(raw)) {
      throw new KakaoDesktopError('data_base64 is not valid base64.', 'invalid_option')
    }
    return Buffer.from(raw, 'base64')
  }
  const limitOf = (raw: unknown, fallback: number, cap = maxLimit) => {
    if (raw === undefined) return Math.min(fallback, cap)
    if (!Number.isInteger(raw) || (raw as number) <= 0) {
      throw new KakaoDesktopError('limit must be a positive integer.', 'invalid_option')
    }
    return Math.min(raw as number, cap)
  }

  return async (req) => {
    const path = new URL(req.url).pathname
    if (req.method === 'GET' && path === '/health') {
      return json(200, {
        ok: true,
        busy: pending > 0,
        pending,
        send: opts.allowSend === true,
        ...(opts.modelStatus?.() ?? { rateLimitedUntil: null, fallback: null, watchModel: null }),
      })
    }
    if (!authorized(req.headers.get('authorization'), opts.token)) return json(401, { error: 'unauthorized' })
    if (req.method !== 'POST' || !PATHS.includes(path)) {
      return json(404, { error: 'not found', endpoints: ENDPOINTS })
    }
    if ((path === '/send' || path === '/send-file' || path === '/edit') && opts.allowSend !== true) {
      return json(403, SEND_DISABLED)
    }

    try {
      const body = parseBody(await req.text())
      if (path === '/channel') {
        const { action, name, identity, searchId } = parseChannelRequest(body)
        if ((action === 'add' || searchId !== undefined) && opts.allowSend !== true) return json(403, SEND_DISABLED)
        const result = await serial(async () => {
          const client = opts.createClient()
          return { data: await client.channel(action, name, identity, searchId), usage: client.usage }
        })
        return json(result.data.state === 'unconfirmed' ? 409 : 200, result)
      }
      const channel = typeof body.channel === 'string' ? body.channel.trim() : ''
      if (
        body.channel !== undefined &&
        (!['/messages', '/photos', '/send', '/send-file'].includes(path) ||
          body.chat !== undefined ||
          body.self !== undefined ||
          !channel ||
          channel.length > 50 ||
          channel.includes('\n') ||
          channel.includes('\r'))
      ) {
        throw new KakaoDesktopError('Use one exact channel name without chat or self.', 'invalid_option')
      }
      if (path === '/explore') {
        const goal = parseGoal(body.goal)
        if (
          !goal ||
          (body.menu !== undefined && typeof body.menu !== 'boolean') ||
          Object.keys(body).some((key) => key !== 'goal' && key !== 'menu')
        ) {
          throw new KakaoDesktopError('Exploration accepts a goal and optional menu flag.', 'invalid_option')
        }
        if (body.menu === true && opts.allowSend !== true) return json(403, SEND_DISABLED)
        return json(
          200,
          await serial(async () => {
            const client = opts.createClient()
            return { data: await client.explore(goal, body.menu === true), usage: client.usage }
          }),
        )
      }
      if (path === '/reply') {
        const parsed = replyRequest.safeParse(body)
        if (!parsed.success)
          throw new KakaoDesktopError('Use an exact chat and pin the receipt for refresh.', 'invalid_option')
        const { chat, receipt, refresh } = parsed.data
        const anchor = inbox.receipt(chat, receipt)
        if (!anchor) throw new KakaoDesktopError('No matching confirmed send.', 'not_found')
        if (!refresh || anchor.repliedAt) return json(200, { data: anchor })
        // Background reads must never join an interactive queue or fall back to a similar name.
        if (pending) return json(409, { code: 'busy' })
        return serial(async () => {
          const client = opts.createClient('watch')
          const target = anchor.channel ? { channel: anchor.chat } : anchor.chat
          const read = await client.readChat(target, { limit: Math.min(maxLimit, 12), exact: true })
          if (!read.complete || !sameChat(anchor.chat, read.chat)) {
            throw new KakaoDesktopError('Unverified reply observation.', 'task_failed')
          }
          inbox.mergeMessages(read.chat, read.messages, { channel: anchor.channel })
          return json(200, { data: inbox.receipt(chat, anchor.id) })
        }).catch((error: unknown) => {
          if (error instanceof KakaoDesktopError) return json(ERROR_STATUS[error.code] ?? 502, { code: error.code })
          return json(500, { code: 'observation_failed' })
        })
      }
      if (path === '/ledger' && body.query !== undefined) {
        const query = body.query
        if (
          Object.keys(body).some((field) => field !== 'query' && field !== 'limit') ||
          typeof query !== 'string' ||
          !query.trim() ||
          query.length > 50 ||
          /[\r\n]/.test(query)
        ) {
          throw new KakaoDesktopError(
            'Give only a single-line query (1–50 characters) and optional limit.',
            'invalid_option',
          )
        }
        return json(200, { data: inbox.lookup(query, limitOf(body.limit, 10)) })
      }
      if (path === '/chats') {
        const limit = limitOf(body.limit, 20)
        const query = typeof body.query === 'string' ? body.query.trim() : undefined
        if (
          query !== undefined &&
          (query === '' || query.length > 50 || query.includes('\r') || query.includes('\n'))
        ) {
          throw new KakaoDesktopError('query must be 1-50 characters on one line.', 'invalid_option')
        }
        if (query !== undefined && body.unread === true) {
          throw new KakaoDesktopError('query and unread cannot be combined.', 'invalid_option')
        }
        const purpose = body.purpose === 'watch' ? 'watch' : undefined
        if (body.purpose !== undefined && purpose === undefined) {
          throw new KakaoDesktopError('purpose must be "watch" when given.', 'invalid_option')
        }
        return json(
          200,
          await serial(async () => {
            const client = opts.createClient(purpose)
            const rows =
              query !== undefined
                ? await client.listChats(limit, query)
                : body.unread === true
                  ? await client.unreadChats(limit)
                  : await client.listChats(limit)
            return { data: inbox.updateRows(rows), usage: client.usage }
          }),
        )
      }
      if (path === '/group') {
        const { members } = body
        if (!Array.isArray(members) || !members.every((m): m is string => typeof m === 'string' && m.length <= 50)) {
          throw new KakaoDesktopError('members must be an array of friend names (strings).', 'invalid_option')
        }
        // A dry run types nothing, so it needs no allowSend; it still drives the display, behind the lock.
        const dryRun = body.dryRun === true
        if (!dryRun && opts.allowSend !== true) return json(403, SEND_DISABLED)
        const text = dryRun ? '' : messageText(body.text)
        const result = await serial(async () => {
          const client = opts.createClient()
          const data = await client.createGroupChat(members, text, { dryRun })
          const receipt = data.sent ? recordSent(data.chat, text) : undefined
          return { data, receipt, usage: client.usage }
        })
        return json(result.data.sent || result.data.dry_run ? 200 : 409, result)
      }
      const chat = typeof body.chat === 'string' ? body.chat.trim() : ''
      // `self: true` (POST /messages, /photos, /send, /send-file and /edit) is your own chat; `chat` is always a chat name.
      const self = body.self === true && ['/messages', '/photos', '/send', '/send-file', '/edit'].includes(path)
      if (!channel && !chat === !self)
        throw new KakaoDesktopError('Give either chat (string) or self: true.', 'invalid_option')
      const target = channel ? { channel } : self ? SELF_CHAT : chat
      if (path === '/ledger') return json(200, { data: inbox.ledger(chat, limitOf(body.limit, 100)) })
      if (path === '/ack') return json(200, { data: inbox.ack(chat) })
      if (path === '/photos') {
        const limit = Math.min(limitOf(body.limit, 10), MAX_PHOTOS)
        return json(
          200,
          await serial(async () => {
            const client = opts.createClient()
            const { photos, ...read } = await client.chatPhotos(target, limit)
            const data = photos.map(({ data: bytes, ...photo }) => ({
              ...photo,
              data_base64: bytes.toString('base64'),
            }))
            return { data, ...read, usage: client.usage }
          }),
        )
      }
      if (path === '/send') {
        const text = messageText(body.text)
        const result = await serial(async () => {
          const client = opts.createClient()
          const data = await client.sendMessage(target, text)
          const receipt = data.sent && !self ? recordSent(data.chat, text, !!channel) : undefined
          return { data, receipt, usage: client.usage }
        })
        // Not 5xx: HTTP clients retry those on their own, and this message may already be posted.
        return json(result.data.sent ? 200 : 409, result)
      }
      if (path === '/edit') {
        const find = messageText(body.find)
        const replace = body.replace === '' ? '' : messageText(body.replace)
        const message = body.message === undefined ? undefined : messageText(body.message)
        const result = await serial(async () => {
          const client = opts.createClient()
          const data = await client.editMessage(self ? SELF_CHAT : chat, { find, replace, message })
          if (data.edited && !self) {
            try {
              inbox.recordEdit(data.chat, data.before, data.text)
            } catch (error) {
              process.stderr.write(`agent-kakaotalk-desktop: inbox not updated: ${(error as Error).message}\n`)
            }
          }
          return { data, usage: client.usage }
        })
        return json(result.data.edited ? 200 : 409, result)
      }
      if (path === '/send-file') {
        const file = {
          name: typeof body.filename === 'string' ? body.filename : '',
          data: attachmentData(body.data_base64),
        }
        checkAttachment(file)
        const caption = body.caption === undefined ? undefined : messageText(body.caption)
        const result = await serial(async () => {
          const client = opts.createClient()
          const data = await client.sendFile(target, file, { caption })
          const receipt =
            data.sent && caption !== undefined && data.caption?.sent && !self
              ? recordSent(data.chat, caption, !!channel)
              : undefined
          return { data, receipt, usage: client.usage }
        })
        // 409 as for /send: the file, or its caption, may be posted, so the caller must look before retrying.
        return json(result.data.sent && (result.data.caption?.sent ?? true) ? 200 : 409, result)
      }
      // A read with a goal is capped by GOAL_READ_CAP instead of maxLimit: the model decides how far up it needs.
      const goal = parseGoal(body.goal)
      const limit = goal === undefined ? limitOf(body.limit, 20) : limitOf(body.limit, GOAL_READ_CAP, GOAL_READ_CAP)
      return json(
        200,
        await serial(async () => {
          const client = opts.createClient()
          const { messages: data, ...read } = await client.readChat(target, { limit, goal })
          // The self chat holds only this account's messages, so it has no ledger.
          return self
            ? { data, ...read, usage: client.usage }
            : {
                data,
                ...read,
                ...inbox.mergeMessages(
                  read.chat,
                  data,
                  read.complete && goal === undefined ? { channel: !!channel } : undefined,
                ),
                usage: client.usage,
              }
        }),
      )
    } catch (error) {
      if (error instanceof KakaoDesktopError && error.resetAt) {
        const retryAfterSeconds = Math.max(0, Math.ceil((error.resetAt.getTime() - now()) / 1000))
        return json(429, { ...error.toJSON(), retryAfterSeconds }, { 'retry-after': String(retryAfterSeconds) })
      }
      if (error instanceof KakaoDesktopError) {
        return json(ERROR_STATUS[error.code] ?? 502, error.toJSON())
      }
      return json(500, { error: (error as Error).message })
    }
  }
}

/** An empty body is `{}`; anything else must be a JSON object. */
function parseBody(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new KakaoDesktopError('The request body is not valid JSON.', 'invalid_option')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new KakaoDesktopError('The request body must be a JSON object.', 'invalid_option')
  }
  return parsed as Record<string, unknown>
}

export function sendEnabled(flag: boolean | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    flag === true || ['1', 'true', 'yes'].includes(env.KAKAOTALK_DESKTOP_SERVE_ALLOW_SEND?.trim().toLowerCase() ?? '')
  )
}

async function serveAction(
  options: CommonOptions & { port?: string; host?: string; allowSend?: boolean },
): Promise<void> {
  try {
    const token = process.env.KAKAOTALK_DESKTOP_SERVE_TOKEN?.trim()
    if (!token || token.length < 32) {
      throw new KakaoDesktopError(
        'Set KAKAOTALK_DESKTOP_SERVE_TOKEN (at least 32 characters) before serving.',
        'invalid_option',
      )
    }
    const port = parsePositiveInt(options.port, 8787, '--port')
    // Checked here so a bad value fails at startup, not on every request.
    parsePositiveInt(options.maxSteps, 20, '--max-steps')
    const status = () => modelStatus(process.env, Date.now(), options.model)
    status()
    const allowSend = sendEnabled(options.allowSend)
    const handler = createReadApi({
      token,
      allowSend,
      createClient: (purpose) => createClient(options, purpose),
      modelStatus: status,
    })
    Bun.serve({ port, hostname: options.host ?? '0.0.0.0', idleTimeout: 0, fetch: handler })
    process.stderr.write(
      `agent-kakaotalk-desktop: API on ${options.host ?? '0.0.0.0'}:${port} (send ${allowSend ? 'on' : 'off'})\n`,
    )
  } catch (error) {
    handleError(error as Error)
  }
}

export const serveCommand = new Command('serve')
  .description(
    'Serve an HTTP API (chat list, read chat, chat photos; send messages and files with --allow-send) for another agent; needs KAKAOTALK_DESKTOP_SERVE_TOKEN',
  )
  .option('--port <port>', 'port', '8787')
  .option('--host <host>', 'bind address', '0.0.0.0')
  .option(
    '--allow-send',
    'enable POST /send, /send-file, /edit and /group (or KAKAOTALK_DESKTOP_SERVE_ALLOW_SEND=true); send caps still apply',
  )
  .option('--display <display>', 'X display (default $KAKAOTALK_DESKTOP_DISPLAY or :99, never $DISPLAY)')
  .option('--model <model>', 'Claude model (default claude-haiku-5-5)')
  .option('--max-steps <n>', 'max model steps per task', '20')
  .option('--verbose', 'log actions and token usage to stderr')
  .action(serveAction)
